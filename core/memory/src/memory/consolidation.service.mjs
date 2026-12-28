// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * PCP Consolidation Service
 *
 * Multi-level consolidation pipeline (from PCP Architecture §3.2):
 *
 *   Session End  → Append raw turns to L4. Extract deltas to L2 Working Memory.
 *   Nightly Job  → Summarize L4 entries from past 24h → L3. Prune stale L2.
 *   Weekly Job   → Detect significant L2 shifts → propagate to L1. Conflict detection.
 *   Quarterly    → Re-summarize all L3 entries for the period. Archive previous version.
 *
 * Also includes conflict detection: when extracted memories contradict
 * existing L1/L2 fields, the system creates conflict nodes for resolution.
 */

import { getLLMRouter } from '../llm/router.mjs';
import { getMemoryStore } from './store/index.mjs';
const {
  getProfile,
  updateProfile,
  getWorkingMemory,
  updateWorkingMemory,
  getUnconsolidatedEpisodes,
  listEpisodes,
  markEpisodesConsolidated,
  appendConsolidationLog,
  addConflict,
} = getMemoryStore();
import { LIFE_DIMENSIONS, sanitizeProfilePatch } from './types.mjs';
import { ENTITY_TYPES, ENTITY_SUGGEST_MAX_EVIDENCE, isNonPersonRelationship, keepPeopleRelationships } from './entity-registry.mjs';
import { mentionsName } from './entity-usage.mjs';
import { classifyDimensions } from './dimension-classifier.mjs';
import { Store } from '../lib/store.mjs';
import { guardedProfileWrite } from './profile-guard.mjs';
import { isClosedOutside } from './closed-outside.mjs';
import { hiddenPeople, keepHiddenPeople, withoutHiddenPeople } from './hidden-people.mjs';
// 建议文案随账号语言（i18n 默认英文原则）；与回合后的被动记录抽取共用一处
import { recordSuggestContent } from '../records/suggest-copy.mjs';

const libStore = Store();

const CONSOLIDATION_BATCH_SIZE = 30;

/**
 * 对外面的 AI 关上的那几条不写进画像：画像是给外面看的那份的来源，写进去就成了转述，再也认不出来（closed-outside.mjs）。
 * 智伴不受影响：它从记忆里照样找得到，工作记忆、建卡和记录的建议也照旧用全部。
 */
function splitClosed(episodes) {
  return { open: episodes.filter((ep) => !isClosedOutside(ep)), keptOut: episodes.filter(isClosedOutside).map((ep) => ep.id) };
}

// ── System Prompts ────────────────────────────────────────────────

const SEMANTIC_CONSOLIDATION_PROMPT = `你是一个 PCP（持续认知画像）分析师。分析用户近期记忆条目，更新画像。

当前画像（JSON）：
\`\`\`json
{CURRENT_PROFILE}
\`\`\`

近期记忆条目：
{EPISODES}

请输出完整的更新后画像 JSON，包含以下结构：

{
  "core_identity": {
    "name": "用户姓名",
    "profession": "职业",
    "personality": {
      "big5": { "O": 0.0-1.0, "C": 0.0-1.0, "E": 0.0-1.0, "A": 0.0-1.0, "N": 0.0-1.0 },
      "mbti_proxy": "XXXX"
    },
    "cognition": {
      "learning_style": "visual|verbal|kinesthetic",
      "reasoning_mode": "systematic|intuitive|mixed",
      "decision_speed": 0.0-1.0
    },
    "values": { "top_priorities": ["..."] },
    "communication": { "preferred_tone": "direct|nurturing|analytical", "verbosity": 0.0-1.0 },
    "expertise": {
      "domains": [{ "domain": "...", "level": 0.0-1.0 }],
      "skill_graph": [{ "from": "...", "to": "...", "strength": 0.0-1.0 }]
    },
    "traits": ["..."],
    "key_relationships": [{ "name": "...", "relation": "..." }],
    "preferences": { "communication_style": "...", "motivation_type": "..." }
  },
  "semantic_memory": {
    "dimensions": {
      "health": { "summary": "...", "skills": [], "patterns": [], "recent_insight": null },
      ...（8个维度）
    },
    "cross_dimension_patterns": ["..."],
    "milestone_events": [{ "event": "...", "impact": 0.0-1.0, "ts": "ISO", "tags": [] }],
    "failure_learnings": [{ "context": "...", "lesson": "...", "applied": false }],
    "relationship_map": [{ "name": "...", "role": "...", "trust": 0.0-1.0, "last_interaction": "ISO" }],
    "long_term_summaries": [{ "period": "YYYY-QN", "summary": "...", "tags": [] }],
    "growth_trajectory": { "skill_delta": [{ "skill": "...", "delta": -1.0-1.0, "period": "..." }] }
  },
  "conflicts": [
    { "field": "path.to.field", "old_value": "...", "new_value": "...", "evidence": "..." }
  ],
  "changes_summary": "本次更新说明",
  "core_identity_changed": true/false
}

规则：
1. 保留已有信息，除非新记忆明确否定旧信息
2. 发现矛盾时，不要覆写旧值，而是在 conflicts 数组中记录冲突；evidence 必须是支撑该字段变更的记忆原句（可摘录），禁止塞整批记忆或无关字段的句子；没有对口原句就不要报这条 conflict
3. 仅当 impact > 0.7 的事件才加入 milestone_events
4. 新增从记忆中推断出的技能、特质、模式
5. 各维度 summary 简洁有力（一两句话）
6. key_relationships 与 relationship_map 只放人（家人、伴侣、朋友、同事、老师……）；公司、学校、机构、品牌、产品不放
7. 只输出 JSON`;

const WORKING_MEMORY_UPDATE_PROMPT = `分析以下近期记忆条目，更新用户工作记忆状态。

近期记忆条目：
{EPISODES}

当前工作记忆：
{CURRENT_WORKING}

输出 JSON（只含需要更新的字段）：
{
  "current_context": {
    "focus_domain": "...",
    "emotional_state": "very_positive|positive|neutral|slightly_stressed|stressed|anxious"
  },
  "recent_decisions": [{ "decision": "...", "rationale": "...", "ts": "ISO" }],
  "pending_items": ["..."],
  "conversation_continuity": { "last_topic": "...", "unresolved": "..." }
}

规则：
1. 只输出 JSON`;
// 目标不在这里维护：此前这份提示让模型自己攒一份 active_goals，id 是编的、
// 与目标表对不上，还和对话里「进行中的目标」各说各的。在追的事只认目标表（goal-emerge / goal-summary 在写它）。

const QUARTERLY_SUMMARY_PROMPT = `将以下时间段的记忆摘要压缩为一段高信号段落（150-300字）。

时间段：{PERIOD}

各维度摘要：
{DIMENSION_SUMMARIES}

里程碑事件：
{MILESTONES}

请输出JSON：
{
  "summary": "综合摘要段落",
  "key_themes": ["主题1", "主题2"],
  "tags": ["标签"]
}

只输出 JSON。`;

// ══════════════════════════════════════════════════════════════════
//  Main Entry Points (multi-level)
// ══════════════════════════════════════════════════════════════════

/**
 * Session-end consolidation (Step 1)
 * Extract deltas from recent conversation and update L2.
 */
export async function consolidateSessionEnd(userId, options = {}) {
  const { batchSize = 10 } = options;
  const episodes = getUnconsolidatedEpisodes(userId, { limit: batchSize });

  if (episodes.length === 0) {
    return { success: true, level: 'session', episodesProcessed: 0, profileUpdated: false, summary: 'No new episodes' };
  }

  const router = getLLMRouter();
  let profileUpdated = false;

  // Update working memory from session
  if (router.isAvailable()) {
    try {
      await consolidateWorkingMemory(userId, episodes, router);
    } catch (error) {
      console.error('[Consolidation:session] Working memory update failed:', error.message);
    }
  }

  appendConsolidationLog(userId, {
    level: 'session',
    episodesProcessed: episodes.length,
    profileUpdated,
    summary: `Session end: ${episodes.length} episodes processed`,
  });

  return { success: true, level: 'session', episodesProcessed: episodes.length, profileUpdated, summary: `Session: ${episodes.length} episodes` };
}

/**
 * Nightly consolidation (Step 2)
 * Summarize L4 entries from past 24h into L3. Prune stale L2.
 */
export async function consolidateNightly(userId, options = {}) {
  const { batchSize = CONSOLIDATION_BATCH_SIZE } = options;
  const episodes = getUnconsolidatedEpisodes(userId, { limit: batchSize });

  if (episodes.length === 0) {
    return { success: true, level: 'nightly', episodesProcessed: 0, profileUpdated: false, summary: 'No episodes to consolidate' };
  }

  const router = getLLMRouter();
  const { open, keptOut } = splitClosed(episodes);
  let profileUpdated = false;
  let changesSummary = '';
  let conflictsDetected = 0;

  if (open.length && router.isAvailable()) {
    try {
      const result = await consolidateSemanticMemory(userId, open, router);
      profileUpdated = result.updated;
      changesSummary = result.summary;
      conflictsDetected = result.conflictsDetected || 0;
    } catch (error) {
      console.error('[Consolidation:nightly] Semantic consolidation failed:', error.message);
      changesSummary = `Error: ${error.message}`;
    }
  }

  // Mark episodes
  markEpisodesConsolidated(userId, episodes.map(ep => ep.id), { keptOut });

  if (profileUpdated) {
    updateProfile(userId, { last_consolidated: new Date().toISOString() });
  }

  // 图鉴自动建卡建议（确认制，永不抛错）。
  try { await suggestEntities(userId, episodes); } catch { /* best-effort */ }
  // 生活记录抽取漏斗。
  try { await suggestRecords(userId, episodes); } catch { /* best-effort */ }

  appendConsolidationLog(userId, {
    level: 'nightly',
    episodesProcessed: episodes.length,
    profileUpdated,
    conflictsDetected,
    summary: changesSummary || `Nightly: ${episodes.length} episodes`,
  });

  return {
    success: true,
    level: 'nightly',
    episodesProcessed: episodes.length,
    profileUpdated,
    conflictsDetected,
    summary: changesSummary,
  };
}

/**
 * Weekly consolidation (Step 3)
 * Detect significant shifts in L2 → propagate to L1.
 */
export async function consolidateWeekly(userId) {
  const router = getLLMRouter();
  if (!router.isAvailable()) {
    return { success: false, level: 'weekly', summary: 'LLM not available' };
  }

  // Get all episodes from past week for trend analysis
  const since = new Date();
  since.setDate(since.getDate() - 7);
  const weekEpisodes = listEpisodes(userId, { since: since.toISOString(), limit: 200 });

  if (weekEpisodes.length < 3) {
    return { success: true, level: 'weekly', summary: 'Insufficient data for weekly analysis' };
  }

  // Run nightly consolidation first to ensure L3 is up to date
  await consolidateNightly(userId, { batchSize: 100 });

  appendConsolidationLog(userId, {
    level: 'weekly',
    episodesProcessed: weekEpisodes.length,
    profileUpdated: true,
    summary: `Weekly consolidation: ${weekEpisodes.length} episodes analyzed`,
  });

  return { success: true, level: 'weekly', episodesProcessed: weekEpisodes.length };
}

/**
 * Quarterly consolidation (Step 4)
 * Re-summarize all L3 entries for the quarter into a high-signal paragraph.
 */
export async function consolidateQuarterly(userId) {
  const router = getLLMRouter();
  if (!router.isAvailable()) {
    return { success: false, level: 'quarterly', summary: 'LLM not available' };
  }

  const profile = getProfile(userId);
  const sm = profile.semantic_memory;

  // Build period string
  const now = new Date();
  const quarter = Math.ceil((now.getMonth() + 1) / 3);
  const period = `${now.getFullYear()}-Q${quarter}`;

  // Gather dimension summaries
  const dimSummaries = LIFE_DIMENSIONS
    .map(dim => {
      const d = sm.dimensions[dim];
      if (!d?.summary) return null;
      return `${dim}: ${d.summary}`;
    })
    .filter(Boolean)
    .join('\n');

  // Gather milestones
  const milestones = (sm.milestone_events || [])
    .slice(-10)
    .map(m => `- ${m.event} (impact: ${m.impact})`)
    .join('\n');

  if (!dimSummaries && !milestones) {
    return { success: true, level: 'quarterly', summary: 'Insufficient data for quarterly summary' };
  }

  const prompt = QUARTERLY_SUMMARY_PROMPT
    .replace('{PERIOD}', period)
    .replace('{DIMENSION_SUMMARIES}', dimSummaries || '(无)')
    .replace('{MILESTONES}', milestones || '(无)');

  try {
    const response = await router.runTask('memory.consolidate.quarterly', [
      { role: 'user', content: prompt },
    ]);
    const parsed = response.json;

    // Append to long_term_summaries
    const summaries = sm.long_term_summaries || [];
    const existingIdx = summaries.findIndex(s => s.period === period);
    const entry = { period, summary: parsed.summary, tags: parsed.tags || [] };

    if (existingIdx >= 0) {
      summaries[existingIdx] = entry;
    } else {
      summaries.push(entry);
    }

    updateProfile(userId, {
      semantic_memory: { long_term_summaries: summaries },
      last_consolidated: new Date().toISOString(),
    });

    appendConsolidationLog(userId, {
      level: 'quarterly',
      episodesProcessed: 0,
      profileUpdated: true,
      summary: `Quarterly summary for ${period}: ${parsed.summary.slice(0, 100)}...`,
    });

    return { success: true, level: 'quarterly', period, summary: parsed.summary };
  } catch (error) {
    console.error('[Consolidation:quarterly] Error:', error.message);
    return { success: false, level: 'quarterly', summary: error.message };
  }
}

/**
 * Full reorganize — 大模型全量整理历史记忆（智能分流）。
 *
 * 与 nightly 不同：处理「全部」episodes（不止过去 24h / 未整合的）。
 * 智能分流由 consolidateSemanticMemory 天然完成：
 *   - 非矛盾的高置信更新 → 直接写入画像（autoApplied）
 *   - 矛盾 / 需确认项 → 进 conflicts.json，等用户在「变更确认」里逐条处理
 * 无 LLM 时降级为规则整理。
 */
export async function consolidateFull(userId, options = {}) {
  const { limit = 120 } = options;
  const episodes = listEpisodes(userId, { limit });

  if (episodes.length === 0) {
    return { success: true, level: 'full', episodesProcessed: 0, autoApplied: false, conflictsDetected: 0, summary: '还没有记忆可整理' };
  }

  const router = getLLMRouter();
  if (!router.isAvailable()) {
    const r = consolidateRuleBased(userId);
    return {
      success: true, level: 'full', episodesProcessed: r.episodesProcessed,
      autoApplied: r.profileUpdated, conflictsDetected: 0, summary: r.summary, llm_unavailable: true,
    };
  }

  const { open, keptOut } = splitClosed(episodes);
  let result = { updated: false, summary: 'Profile unchanged', conflictsDetected: 0 };
  try {
    if (open.length) result = await consolidateSemanticMemory(userId, open, router);
  } catch (error) {
    console.error('[Consolidation:full] Semantic consolidation failed:', error.message);
    return { success: false, level: 'full', summary: error.message };
  }

  // 顺带刷新工作记忆（近期 episodes）
  try { await consolidateWorkingMemory(userId, episodes.slice(0, 20), router); } catch { /* best-effort */ }

  markEpisodesConsolidated(userId, episodes.map(ep => ep.id), { keptOut });
  if (result.updated) updateProfile(userId, { last_consolidated: new Date().toISOString() });

  // 图鉴自动建卡建议（确认制，永不抛错）。
  try { await suggestEntities(userId, episodes); } catch { /* best-effort */ }
  // 生活记录抽取漏斗。
  try { await suggestRecords(userId, episodes); } catch { /* best-effort */ }

  appendConsolidationLog(userId, {
    level: 'full',
    episodesProcessed: episodes.length,
    profileUpdated: result.updated,
    conflictsDetected: result.conflictsDetected || 0,
    summary: result.summary || `Full reorganize: ${episodes.length} episodes`,
  });

  return {
    success: true,
    level: 'full',
    episodesProcessed: episodes.length,
    autoApplied: result.updated,
    conflictsDetected: result.conflictsDetected || 0,
    summary: result.summary,
  };
}

// ══════════════════════════════════════════════════════════════════
//  Entity card suggestions (图鉴自动建卡建议，确认制)
// ══════════════════════════════════════════════════════════════════

/** 一个名字至少落在几条碎片里，才问一句要不要建卡。 */
const ENTITY_SUGGEST_MIN_MENTIONS = 2;
/** 数提及时回看的近期碎片条数（与 getUnconsolidatedEpisodes 读的是同一个窗口）。 */
const ENTITY_EVIDENCE_WINDOW = 500;
/** 你拒过（或收下又撤销）的建卡建议，多久之内不再提。 */
const ENTITY_SUGGEST_DECLINE_COOLDOWN_DAYS = 180;

/**
 * 这个名字的建卡建议你最近拒过吗。
 *
 * 去重闸（findDuplicateCapture）对已裁决的候选只看 7 天——对一句话的复述够了，对建卡建议不够：
 * 提及数是从全部近期碎片里数的，拒掉之后它照样 ≥ 2，没有这道闸，每过一周就会原样再问一次。
 */
function entitySuggestionDeclined(userId, name) {
  const key = String(name || '').trim().toLowerCase();
  const cutoff = Date.now() - ENTITY_SUGGEST_DECLINE_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
  return libStore.listCaptures(userId, { kind: 'entity_suggest', limit: 500 }).some((c) =>
    (c.status === 'rejected' || c.status === 'undone')
    && String(c.payload?.name || c.payload?.entity_name || '').trim().toLowerCase() === key
    && new Date(c.decided_at || c.created_at || 0).getTime() >= cutoff);
}

/**
 * Scan episodes for entities that don't have a codex card yet and emit
 * `entity_suggest` pendingCaptures (user confirms → card is created and
 * evidence episodes get back-linked, see the captures decide route). Never throws.
 *
 * 分工（10-24 用户反馈：猫咪「妹妹」在 18 条记忆里出现过，图鉴里始终没有它）：
 *   · 模型只认「谁」——这批碎片里提到了哪些具体的人 / 宠物 / 物…，以及是什么类型；
 *   · 「提了几次」由这里去近期全部碎片里按名字数，不再用模型在这一批里数的次数。
 * 此前次数只在这一批（夜间一晚最多 30 条）里数、且要 ≥ 2：每天提一次的猫永远凑不够数；
 * 一次导入进来几十条，也要等夜里那一批轮到它们。
 *
 * 规则兜底（模型不可用也能跑）：画像里的关系人名从没建过卡的，照提。
 *
 * @param {object} [opts]
 * @param {number} [opts.maxLines=30] 给模型看几条（导入收下后的补跑会给多一些）
 * @returns {number} suggestions created
 */
export async function suggestEntities(userId, episodes = [], { maxLines = CONSOLIDATION_BATCH_SIZE } = {}) {
  const suggestions = new Map(); // lowercased name → { name, entity_type, declared }
  const addSuggestion = (name, entityType, { declared = false } = {}) => {
    const clean = String(name || '').trim();
    if (clean.length < 2) return;
    const key = clean.toLowerCase();
    const cur = suggestions.get(key) || { name: clean, entity_type: 'person', declared: false };
    if (ENTITY_TYPES.includes(entityType)) cur.entity_type = entityType;
    cur.declared = cur.declared || declared;
    suggestions.set(key, cur);
  };

  const router = getLLMRouter();
  if (router.isAvailable() && episodes.length > 0) {
    try {
      const lines = episodes.slice(0, maxLines)
        .map(ep => `- ${(ep.content_raw || '').slice(0, 120)}`)
        .join('\n');
      const resp = await router.runTask('memory.entities.suggest', [
        {
          role: 'system',
          content: `从用户的记忆碎片中找出用户身边具体的实体（人/宠物/物品/地点/事件/组织），供系统判断要不要为它建"图鉴卡片"。
有名字或明确所指的就列出来，在这批碎片里只出现一次也列——它一共被提过几次，系统会到全部记忆里去数。
有名字的用名字（家里的猫叫"团子"，就写"团子"、类型 pet，不要写"猫咪"）；同一个实体只列一次。
不列：泛称（"朋友""公司""猫咪"这类没有指名的说法）、用户自己、一次性提到的路人。
返回 JSON：{"entities":[{"name":"...","entity_type":"person|pet|object|place|event|org|other"}]}
没有则返回 {"entities":[]}`,
        },
        { role: 'user', content: lines },
      ]);
      const parsed = resp.json;
      for (const s of (parsed.entities || [])) addSuggestion(s?.name, s?.entity_type);
    } catch (error) {
      console.error('[Consolidation:suggestEntities] LLM pass failed:', error.message);
    }
  }

  // Rule fallback / supplement: profile relationship names never carded.
  // (These normally arrive via seedRelationshipsFromPcp; the matchEntityByName
  // check below makes the two paths idempotent against each other.)
  // 画像里写着的关系人是你自己说过的，不看提及数。
  try {
    const profile = getProfile(userId);
    const names = [
      ...(profile.semantic_memory?.relationship_map || []),
      ...(profile.core_identity?.key_relationships || []).map(k => (typeof k === 'string' ? { name: k } : k)),
    ];
    // 机构、学校、产品不当人提（G11）：此前画像里写着的公司会被建成一张「人物」卡
    for (const n of names) if (!isNonPersonRelationship(n, { cardOf: (name) => libStore.matchEntityByName(userId, name) })) addSuggestion(n?.name, 'person', { declared: true });
  } catch { /* non-fatal */ }

  if (suggestions.size === 0) return 0;

  // 提及数：近期全部碎片里，正文含这个名字的有几条（排除了你对 AI 隐藏的与已被推翻的）。
  let recent = [];
  try { recent = listEpisodes(userId, { limit: ENTITY_EVIDENCE_WINDOW }); } catch { /* 数不了就只剩画像那一路 */ }
  const haystacks = recent.map((ep) => ({ id: String(ep.id), text: String(ep.content_raw || '').toLowerCase() }));

  let created = 0;
  for (const [key, sug] of suggestions) {
    try {
      if (libStore.matchEntityByName(userId, sug.name)) continue; // already carded
      const says = mentionsName(key);
      const episodeIds = haystacks.filter((h) => says(h.text)).map((h) => h.id);
      const count = sug.declared ? Math.max(episodeIds.length, ENTITY_SUGGEST_MIN_MENTIONS) : episodeIds.length;
      if (count < ENTITY_SUGGEST_MIN_MENTIONS) continue;
      if (entitySuggestionDeclined(userId, sug.name)) continue;
      const payload = {
        name: sug.name,
        entity_type: sug.entity_type,
        evidence_count: count,
        episode_ids: episodeIds.slice(0, ENTITY_SUGGEST_MAX_EVIDENCE),
        content: `建议为「${sug.name}」建一张图鉴卡（近期提到 ${count} 次）`,
      };
      if (libStore.findDuplicateCapture(userId, { kind: 'entity_suggest', payload })) continue;
      libStore.createCapture(userId, {
        kind: 'entity_suggest',
        status: 'pending',
        payload,
        confidence: 0.7,
        importance: 'normal',
        source: 'consolidation',
      });
      created += 1;
    } catch (error) {
      console.error('[Consolidation:suggestEntities] capture error:', error.message);
    }
  }
  return created;
}

/** 导入收下后的补跑：一次给模型看多少条（夜间那一批是 30）。 */
const ENTITY_SUGGEST_AFTER_IMPORT_LINES = 60;

/**
 * 对刚收下的这几条碎片跑一次建卡建议（inbox.service 在导入候选收下后调度）。
 * 不碰画像、不标「已整理」——那是夜间整理的事；这里只让图鉴别等到第二天。
 */
export async function suggestEntitiesForEpisodeIds(userId, episodeIds = []) {
  const want = new Set((episodeIds || []).map(String));
  if (want.size === 0) return 0;
  const episodes = listEpisodes(userId, { limit: ENTITY_EVIDENCE_WINDOW }).filter((ep) => want.has(String(ep.id)));
  if (episodes.length === 0) return 0;
  return suggestEntities(userId, episodes, { maxLines: ENTITY_SUGGEST_AFTER_IMPORT_LINES });
}

// ══════════════════════════════════════════════════════════════════
//  Record suggestions
// ══════════════════════════════════════════════════════════════════

/** 漏斗只认这几个 kind：字段清楚、误判代价低。体征/清单这类高频流水不进漏斗
 *  （它们该走对话里的 record_confirm 即时确认，攒到夜里再问就太迟了）。
 *
 *  `favor` 是 S9 补的：关系数据**只能靠回收**，
 *  指望用户像维护客户一样维护朋友是 Personal CRM 整个品类的死法。用户本来就在说
 *  「今天跟老王吃饭，他帮我介绍了个客户」——不接住，这类沉淀就永远是零。 */
const SUGGESTABLE_RECORD_KINDS = ['subscription', 'bill', 'policy', 'anniversary', 'course', 'favor'];

/** 名词是**人**的 kind：判重要按人分开（见 `filterRecordSuggestions` 里的原因）。 */
const PERSON_SCOPED_KINDS = new Set(['favor', 'anniversary', 'gift_idea']);

/** 每轮上限（从严）：漏斗是提醒不是倾倒，一晚上弹十条建议等于没有建议。 */
const RECORD_SUGGEST_MAX_PER_SWEEP = 3;

/**
 * 纯过滤（可测）：LLM 解析结果 → 值得建议的清单。
 * 判据：kind 在白名单、title 非空、**与既有活跃记录不重复**
 * （同 kind 且标题互含 —— 「Netflix」对「Netflix 高级会员」要判重）。
 *
 * **判重对「名词是人」的 kind 要改用全等**（`PERSON_SCOPED_KINDS`）。互含规则在这类
 * 记录上会静默吃掉真记录：两个朋友各自的婚礼随礼，标题都含「婚礼」，第二条会被当成
 * 重复丢掉且不报错 —— 而人情账丢一条的代价，正是这本账存在的理由。
 * （`anniversary` 早就在白名单里，这个洞一直是活的，本次一并修掉。）
 */
export function filterRecordSuggestions(parsed, existingRecords = []) {
  const out = [];
  const norm = (v) => String(v || '').trim().toLowerCase();
  for (const s of (parsed?.records || [])) {
    const kind = String(s?.kind || '');
    const title = String(s?.title || '').trim();
    if (!SUGGESTABLE_RECORD_KINDS.includes(kind)) continue;
    if (title.length < 2) continue;
    // `favor` 的 direction 判错会把整条记录说反（favor-log 技能包的原话）。
    // 漏斗是夜里跑的，没法回头问用户 —— 拿不准就干脆不出这条建议。
    if (kind === 'favor' && !['given', 'received'].includes(String(s?.fields?.direction || ''))) continue;
    const exact = PERSON_SCOPED_KINDS.has(kind);
    const dup = existingRecords.some(r => {
      if (r.kind !== kind || (r.status || 'active') !== 'active') return false;
      const a = norm(r.title); const b = norm(title);
      if (!a || !b) return false;
      return exact ? a === b : (a.includes(b) || b.includes(a));
    });
    if (dup) continue;
    out.push({
      kind,
      title: title.slice(0, 120),
      fields: (s.fields && typeof s.fields === 'object') ? s.fields : {},
      episode_ids: Array.isArray(s.episode_ids) ? s.episode_ids.map(String).slice(0, 10) : [],
    });
    if (out.length >= RECORD_SUGGEST_MAX_PER_SWEEP) break;
  }
  return out;
}


/**
 * 扫描整合批里的记录线索并发 `record_suggest` pendingCaptures（确认制，
 * 用户在收件箱点收下才真正落 records —— 出卡 ≠ 落库的同一条纪律）。
 * LLM-only：代理挂了就是 0 条建议，不做规则兜底（规则猜出来的订阅只会是噪音）。
 * 永不抛错。
 * @returns {number} suggestions created
 */
export async function suggestRecords(userId, episodes = []) {
  const router = getLLMRouter();
  if (!router.isAvailable() || episodes.length === 0) return 0;

  let parsed = null;
  try {
    const lines = episodes.slice(0, 30)
      .map(ep => `[${ep.id}] ${(ep.content_raw || '').slice(0, 140)}`)
      .join('\n');
    const resp = await router.runTask('memory.records.suggest', [
      {
        role: 'system',
        content: `从用户的记忆碎片中识别**明确陈述过、值得持续追踪**的生活记录线索，只认这几类：
subscription（订阅：service/amount/currency/cycle/next_renewal）、bill（账单：payee/amount/next_due）、
policy（保单：insurer/expiry）、anniversary（纪念日：occasion/date=MM-DD）、course（课程：platform/progress）、
favor（人情往来：direction=given|received 必填且必须在原文里说得明明白白、occasion、description、
amount+currency 只在原文真的报了数字时才填 —— **永远不要给一个忙估价**）。
**favor 的 title 必须带上人**（「老王 · 引荐客户」而不是「引荐客户」）：这本账的全部价值
在于它能顺着人被找回来。
只输出字段确凿的；猜测、一次性消费、已经过去的事一律不出。
返回 JSON：{"records":[{"kind":"subscription","title":"Netflix","fields":{...},"episode_ids":["碎片id"]}]}
没有则返回 {"records":[]}`,
      },
      { role: 'user', content: lines },
    ]);
    parsed = resp.json;
  } catch (error) {
    console.error('[Consolidation:suggestRecords] LLM pass failed:', error.message);
    return 0;
  }

  const existing = await libStore.listRecords(userId, { limit: 100000 });
  const suggestions = filterRecordSuggestions(parsed, existing);
  let lang = 'en';
  try { lang = libStore.getSettings(userId)?.language || 'en'; } catch { /* 缺省 en */ }

  let created = 0;
  for (const sug of suggestions) {
    try {
      const payload = {
        record_kind: sug.kind,
        title: sug.title,
        fields: sug.fields,
        episode_ids: sug.episode_ids,
        content: recordSuggestContent(lang, sug.title),
      };
      if (libStore.findDuplicateCapture(userId, { kind: 'record_suggest', payload })) continue;
      libStore.createCapture(userId, {
        kind: 'record_suggest',
        status: 'pending',
        payload,
        confidence: 0.6,
        importance: 'normal',
        source: 'consolidation',
      });
      created += 1;
    } catch (error) {
      console.error('[Consolidation:suggestRecords] capture error:', error.message);
    }
  }
  return created;
}

// ══════════════════════════════════════════════════════════════════
//  Legacy-compatible consolidate() entry point
// ══════════════════════════════════════════════════════════════════

export async function consolidate(userId, options = {}) {
  const { force = false, batchSize = CONSOLIDATION_BATCH_SIZE, level = 'nightly' } = options;

  switch (level) {
    case 'session':
      return consolidateSessionEnd(userId, options);
    case 'weekly':
      return consolidateWeekly(userId);
    case 'quarterly':
      return consolidateQuarterly(userId);
    case 'nightly':
    default:
      if (!force) {
        const episodes = getUnconsolidatedEpisodes(userId, { limit: 1 });
        if (episodes.length === 0) {
          return { success: true, episodesProcessed: 0, profileUpdated: false, summary: 'No new episodes' };
        }
      }
      return consolidateNightly(userId, { batchSize });
  }
}

// ── Semantic memory consolidation (internal) ──────────────────────

/**
 * 给模型看的画像：去掉决策指纹——
 * 退场世界的推演不该被巩固「推断」成特质再流回主对话。只是不给看：写回走 deepMerge，
 * 模型交回的 personality 里没有它，存着的那份原样留着。
 */
function coreIdentityForModel(ci) {
  if (!ci?.personality || !('decision_fingerprint' in ci.personality)) return ci;
  const { decision_fingerprint: _retired, ...personality } = ci.personality;
  return { ...ci, personality };
}

async function consolidateSemanticMemory(userId, episodes, router) {
  // 标了「不让 AI 提起」的人不在给它看的名单里；它交回整张名单，那几位要放回去（下面写之前）
  const hidden = hiddenPeople(libStore.listCardsAndKept(userId));
  const profile = withoutHiddenPeople(getProfile(userId), hidden);

  const currentProfile = {
    core_identity: coreIdentityForModel(profile.core_identity),
    semantic_memory: profile.semantic_memory,
  };

  const episodeTexts = episodes.map((ep, i) => {
    const dateStr = ep.created_at?.split('T')[0] || '';
    const typeLabels = {
      important_info: '重要信息', personal_trait: '个人特质',
      key_event: '关键事件', date_reminder: '日期提醒',
      milestone: '里程碑', failure_learning: '教训',
      decision: '决策', relationship_event: '关系事件',
    };
    return `${i + 1}. [${typeLabels[ep.type] || ep.type}][${dateStr}] ${ep.content_raw}`;
  }).join('\n');

  const prompt = SEMANTIC_CONSOLIDATION_PROMPT
    .replace('{CURRENT_PROFILE}', JSON.stringify(currentProfile, null, 2))
    .replace('{EPISODES}', episodeTexts);

  let parsed;
  try {
    const response = await router.runTask('memory.consolidate.semantic', [
      { role: 'system', content: '你是一个 PCP 画像分析师。请严格按要求输出 JSON。' },
      { role: 'user', content: prompt },
    ]);
    parsed = response.json;
  } catch (error) {
    console.error('[Consolidation] semantic LLM failed:', error.message);
    return { updated: false, summary: 'LLM response parse error', conflictsDetected: 0 };
  }

  // Handle conflicts
  // 原话只挂「这条字段变更」的 evidence，禁止把本批 episode 全文贴到每条 conflict 上
  // （否则无关字段会共用同一段原话，收件箱看起来像两件独立的事有因果）。
  let conflictsDetected = 0;
  if (parsed.conflicts?.length > 0) {
    for (const conflict of parsed.conflicts) {
      const evidence = typeof conflict.evidence === 'string' && conflict.evidence.trim()
        ? conflict.evidence.trim().slice(0, 500)
        : null;
      addConflict(userId, {
        field: conflict.field,
        old_value: conflict.old_value,
        new_value: conflict.new_value,
        old_evidence: null,
        new_evidence: evidence,
      });
      conflictsDetected++;
    }
  }

  // Apply updates (skip conflicting fields)
  const conflictFields = new Set((parsed.conflicts || []).map(c => c.field));
  let patch = {};
  let updated = false;

  if (parsed.core_identity) {
    const cleanCI = { ...parsed.core_identity };
    for (const field of conflictFields) {
      if (field.startsWith('core_identity.')) {
        const subField = field.replace('core_identity.', '');
        delete cleanCI[subField];
      }
    }
    patch.core_identity = cleanCI;
    updated = true;
  }

  if (parsed.semantic_memory) {
    patch.semantic_memory = parsed.semantic_memory;
    updated = true;
  }

  if (updated) {
    patch = keepHiddenPeople(patch, getProfile(userId), hidden);
    // 重要的人要是人（G11）：模型写进「重要关系」的公司、学校、产品去掉（图鉴里同名的卡是机构 / 地点 / 物 / 事的，也去掉）
    const cardOf = (name) => libStore.matchEntityByName(userId, name);
    if (Array.isArray(patch.core_identity?.key_relationships)) patch.core_identity.key_relationships = keepPeopleRelationships(patch.core_identity.key_relationships, { cardOf });
    if (Array.isArray(patch.semantic_memory?.relationship_map)) patch.semantic_memory.relationship_map = keepPeopleRelationships(patch.semantic_memory.relationship_map, { cardOf });
    // 词表外的枚举、不认识的维度这类个别坏值只去掉那一格，不让它把整份更新抛掉（sanitizeProfilePatch）
    const { dropped } = sanitizeProfilePatch(patch);
    if (dropped.length) console.warn(`[Consolidation] semantic: dropped invalid field(s): ${dropped.join(', ')}`);
    // 写前快照 + 误删形状守卫（O3 / C9）：模型交回「瘦身版」时，被删的几处原样留着，改动进待确认
    guardedProfileWrite(userId, patch, { source: 'consolidation.semantic', read: episodes.map((ep) => ep.id) });
  }

  return {
    updated,
    summary: parsed.changes_summary || 'Profile updated',
    coreChanged: parsed.core_identity_changed || false,
    conflictsDetected,
  };
}

// ── Working memory consolidation (internal) ───────────────────────

async function consolidateWorkingMemory(userId, episodes, router) {
  const recentEpisodes = episodes.slice(0, 15);
  const working = getWorkingMemory(userId);

  const episodeTexts = recentEpisodes.map((ep, i) => {
    const dateStr = ep.created_at?.split('T')[0] || '';
    return `${i + 1}. [${dateStr}] ${ep.content_raw?.slice(0, 200) || ''}`;
  }).join('\n');

  // 存量里那份 active_goals 不再交给模型（它已退役，交过去模型会照着改、再写回来）
  const { active_goals: _retired, ...workingForPrompt } = working || {};
  const prompt = WORKING_MEMORY_UPDATE_PROMPT
    .replace('{EPISODES}', episodeTexts)
    .replace('{CURRENT_WORKING}', JSON.stringify(workingForPrompt, null, 2));

  let parsed;
  try {
    const response = await router.runTask('memory.consolidate.working', [
      { role: 'user', content: prompt },
    ]);
    parsed = response.json;
  } catch {
    return;
  }

  const patch = {};
  if (parsed.current_context) patch.current_context = parsed.current_context;
  if (parsed.recent_decisions) patch.recent_decisions = parsed.recent_decisions;
  if (parsed.pending_items) patch.pending_items = parsed.pending_items;
  if (parsed.conversation_continuity) patch.conversation_continuity = parsed.conversation_continuity;

  // Legacy compatibility
  if (parsed.active_focus) patch.current_context = { ...patch.current_context, focus_domain: parsed.active_focus };
  if (parsed.emotional_trend) patch.current_context = { ...patch.current_context, emotional_state: parsed.emotional_trend };

  if (Object.keys(patch).length > 0) {
    updateWorkingMemory(userId, patch);
  }
}

// ── Rule-based fallback ───────────────────────────────────────────

export function consolidateRuleBased(userId) {
  const episodes = getUnconsolidatedEpisodes(userId, { limit: 100 });
  if (episodes.length === 0) {
    return { success: true, episodesProcessed: 0, profileUpdated: false, summary: 'Nothing to consolidate' };
  }

  const profile = getProfile(userId);
  const { open, keptOut } = splitClosed(episodes);
  let profileChanged = false;

  for (const ep of open) {
    // Extract skills from tags
    for (const tag of ep.tags || []) {
      if (tag.startsWith('skill:')) {
        const skillName = tag.replace(/^skill:/, '');
        // Skill slots need a single home dimension; 'growth' stays the
        // fallback HERE (a skill always lives somewhere), unlike fragment
        // tagging where empty is valid.
        const dim = classifyDimensions(ep.content_raw, ep.tags)[0] || 'growth';
        const dimData = profile.semantic_memory.dimensions[dim];
        if (dimData && !dimData.skills.includes(skillName)) {
          dimData.skills.push(skillName);
          profileChanged = true;
        }
      }
    }

    // Map episode type to trait extraction
    if (ep.type === 'personal_trait' && ep.content_raw) {
      const content = ep.content_raw.slice(0, 100);
      if (!profile.core_identity.traits.some(t => content.includes(t))) {
        profile.core_identity.traits.push(content);
        if (profile.core_identity.traits.length > 10) {
          profile.core_identity.traits = profile.core_identity.traits.slice(-10);
        }
        profileChanged = true;
      }
    }

    // 里程碑收口。
    //
    // 判据改成 life_event.level === 'major' —— 那是三道门判出来的结果，而不是
    // 「impact_score > 0.7」这种猜。旧判据在抽取路径上等于恒真：那条链只给
    // 0.9 / 0.75 两个值，0.9 一律过关，于是「关键里程碑」段落里塞的是所有高
    // 重要度碎片。`type === 'milestone'` 留着兜住手动写入与导入的历史行。
    //
    // 时间也跟着改：有 event_time 就用**事件发生时间**，没有才回退 created_at。
    // 「关键里程碑」写的是人生的时间线，不是录入日志的时间线。
    const isMajorLifeEvent = ep.life_event?.level === 'major' && ep.life_event?.status !== 'upcoming';
    if (isMajorLifeEvent || ep.type === 'milestone') {
      const milestones = profile.semantic_memory.milestone_events || [];
      if (!milestones.some(m => m.event === ep.content_raw)) {
        milestones.push({
          event: ep.content_raw?.slice(0, 200),
          impact: ep.impact_score || 0.8,
          ts: ep.event_time?.value || ep.created_at,
          tags: ep.tags || [],
          ...(ep.life_event ? { kind: ep.life_event.kind } : {}),
        });
        profile.semantic_memory.milestone_events = milestones.slice(-20);
        profileChanged = true;
      }
    }

    // Auto-detect failure learnings
    if (ep.type === 'failure_learning') {
      const learnings = profile.semantic_memory.failure_learnings || [];
      learnings.push({
        context: (ep.content_struct?.context || ep.tags?.join(', ') || ''),
        lesson: ep.content_raw?.slice(0, 200),
        applied: false,
      });
      profile.semantic_memory.failure_learnings = learnings.slice(-10);
      profileChanged = true;
    }
  }

  if (profileChanged) {
    guardedProfileWrite(userId, {
      core_identity: profile.core_identity,
      semantic_memory: profile.semantic_memory,
      last_consolidated: new Date().toISOString(),
    }, { source: 'consolidation.rules', read: episodes.map((ep) => ep.id) });
  }

  markEpisodesConsolidated(userId, episodes.map(ep => ep.id), { keptOut });

  appendConsolidationLog(userId, {
    level: 'rule_based',
    episodesProcessed: episodes.length,
    profileUpdated: profileChanged,
    workingPruned: false,
    summary: `Rule-based: ${episodes.length} episodes`,
  });

  return {
    success: true,
    episodesProcessed: episodes.length,
    profileUpdated: profileChanged,
    summary: `Rule-based: ${episodes.length} episodes`,
  };
}

export default {
  consolidate,
  consolidateSessionEnd,
  consolidateNightly,
  consolidateWeekly,
  consolidateQuarterly,
  consolidateFull,
  consolidateRuleBased,
};
