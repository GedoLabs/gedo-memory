// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * PCP Context Builder
 *
 * Assembles a context block from the five-layer memory stack for injection
 * into LLM system prompts. Uses Intent Gate to decide retrieval depth
 * and TSS to rank episodic memories.
 *
 * Per-turn retrieval flow (from PCP Architecture §4.1):
 *   1. User message → intent classification
 *   2. Intent gate → decide retrieval scope
 *   3. PCP cold-load (L1+L2, cached per session)
 *   4. Semantic retrieval (conditional) → L4 vector + TSS
 *   5. Context assembly → base_instructions + PCP_summary + retrieved_chunks
 *   6. Post-response → extract memory deltas
 */

import { TOKEN_BUDGET, LIFE_DIMENSIONS, LOW_CONFIDENCE_THRESHOLD, tierOfEpisode } from './types.mjs';
import { coldReadableFor, COLD_MAX_IN_CONTEXT, coreBlockEnabled, injectQuoteEnabled, quoteForInjection } from './tiering.mjs';
import { getMemoryStore } from './store/index.mjs';
const { getProfile, getWorkingMemory, searchEpisodes, searchEpisodesByVector, incrementEpisodeUsage, listEpisodes } = getMemoryStore();
import { classifyIntent } from './intent-classifier.mjs';
import { rankByTSS, coneSearch } from './tss.mjs';
import { parseTimeIntent, timeFit } from './time-intent.mjs';
import { keywordBoostConfig, extractQueryAnchors, liftByAnchors } from './keyword-boost.mjs';
import { accountTimezone } from '../lib/timezone.mjs';
import { numericDualWriteEnabled, recordLinesFor } from './record-link.mjs';
import { reciprocalRankFusion } from './retrieval/rrf.mjs';
import { detectEntityMentions, renderEntityContext } from './entity-registry.mjs';
import { buildCards } from '../services/card.service.mjs';
import { cardMentioned, anyTriggerWordIn } from '../records/card-triggers.mjs';
import { renderCardContext } from '../records/card-context.mjs';
import { normalizeLang } from '../lib/language.mjs';
import { buildRawContext, rawContextEnabled, rawContextBudget, referencePastChatsOn } from './raw-context.mjs';
import { renderLookupIndex, LOOKUP_INDEX_MAX_TOKENS } from './lookup-index.mjs';
import { matchProceduresSemantic, renderProcedureContext } from './procedures.mjs';
import { relevanceConfig, relevanceCutoff, relevanceOn } from './relevance-cutoff.mjs';
import { hiddenPeople, withoutHiddenPeople } from './hidden-people.mjs';

/** 卡块最小可用篇幅：装不下这么多就整块不进（半截的数字比没有更糟）。 */
const CARD_BLOCK_MIN_TOKENS = 40;
import { Store } from '../lib/store.mjs';

const store = Store();

/** 图鉴（实体名单）：专名加权的名字从这里来。读不到就当没有。 */
function safeListEntities(userId) {
  try { return store.listEntities(userId) || []; } catch { return []; }
}
/** 同上，加上没了卡、名字还留着的「对 AI 隐藏」的人。 */
function cardsAndKept(userId) {
  try { return store.listCardsAndKept(userId) || []; } catch { return []; }
}
/** 给模型的画像：重要的人、关系网络里不带标了「不让 AI 提起」的。 */
const profileFor = (userId) => withoutHiddenPeople(getProfile(userId), hiddenPeople(cardsAndKept(userId)));

/**
 * 在追的事：目标表里进行中的顶层目标，最近动过的在前。意图分类与按目标收窄的
 * 检索都读它，形状照旧（{ id, title, phase, progress }）——工作记忆里模型自己维护的 active_goals 退役。
 * ai_excluded 的不进（不进任何 AI 读取路径）。
 */
export function trackedGoalsOf(userId) {
  try {
    return (store.listGoals(userId) || [])
      .filter(g => g && g.status === 'active' && !g.parent_id && (g.level ?? 'objective') === 'objective' && !g.ai_excluded && g.title)
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      .slice(0, 12)
      .map(g => ({ id: g.id, title: g.title, phase: 'in_progress', progress: null }));
  } catch {
    return [];
  }
}

/** 按目标收窄检索时挑哪一个：这句话提到的那个；都没提到就最近动过的。 */
export function pickConeGoal(goals, query) {
  const q = String(query || '').toLowerCase();
  const hit = (goals || []).find(g => {
    const t = String(g.title || '').toLowerCase();
    return t && q && (q.includes(t.slice(0, 8)) || t.includes(q.slice(0, 8)));
  });
  return hit || (goals || [])[0] || null;
}

/** User-toggled kill switch: when on, no stored memory is injected into AI context. */
export function isMemoryPaused(userId) {
  try {
    return store.getSettings(userId)?.privacy_settings?.pause_memory === true;
  } catch {
    return false;
  }
}

const EMPTY_CONTEXT = (paused) => ({
  contextText: '',
  tokensUsed: 0,
  layers: {},
  // 形状与正常返回一致（C23）：调用方读 diagnostics 不必先判空，
  // 暂停记忆这条路也就不会因为少个字段变成 undefined 上的属性访问。
  diagnostics: { budget_total: TOKEN_BUDGET.total_context, tokens_used: 0, truncated: [], warnings: [] },
  intent: { type: 'casual', confidence: 0, retrieval: {}, paused },
  // A2：暂停也是「这轮为什么没记忆」的一种，且是唯一一种**用户自己关掉**的。
  // 与 casual 不召回、与召回了零命中在界面上是三句不同的话，所以这里不能缺。
  retrieval_trace: { path: 'none', intent: 'casual', candidates: {}, paused },
});

// ── Token estimation ───────────────────────────────────────────────

function estimateTokens(text) {
  if (!text) return 0;
  let count = 0;
  for (const ch of text) {
    count += ch.charCodeAt(0) > 127 ? 1.5 : 0.25;
  }
  return Math.ceil(count);
}

function truncateToTokens(text, maxTokens) {
  if (!text) return '';
  let tokens = 0;
  let i = 0;
  for (; i < text.length; i++) {
    tokens += text.charCodeAt(i) > 127 ? 1.5 : 0.25;
    if (tokens > maxTokens) break;
  }
  return text.slice(0, i);
}

// ── 预算诊断──────────────────────
//
// 此前每一处 truncateToTokens 都是**静默**的：某一层写多了，它就在句子中间被切断，
// 后面几层的预算被吃掉，而调用方、/metrics、探针集全都看不见。线上"模型忽然不知道
// 用户的数字了"这类现象，多半就发生在这里，且没有任何一条日志能指认。
//
// 改法不是提高预算（那只会把问题推后），是**让超限说话**：截断照旧发生，但每次都
// 记一条 { layer, budget, wanted, kept, dropped }，随返回体交出去。luneth90/lifeos
// 的 Layer 0 用 omittedSlotKeys / oversizedItems / warnings 表达同一件事（§7.3.3），
// 这里按 Gedo 的分层形态重写：Gedo 是"层"不是"槽位"，所以维度是层名。
//
// 只观测、不改行为：本次改动**不动任何一层的预算数**，也不改截断算法——否则就分不清
// 后续指标变化是诊断带来的还是调参带来的。

/** 情节层的兜底下限：预算被前面几层吃光时，至少留这么多给记忆本身。 */
const EPISODIC_MIN_TOKENS = 200;
/** 当前状态块上限（原为就地写死的 400，提出来只为让诊断能报出层名对应的预算）。 */
const STATE_MAX_TOKENS = 400;
/** 成长叙事块上限（原为就地写死的 300，同上）。 */
const NARRATIVE_MAX_TOKENS = 300;

function createDiagnostics(budget) {
  return {
    budget_total: budget.total_context,
    tokens_used: 0,
    /** 每层一条：这一层想写多少、实际给了多少、丢了多少 */
    truncated: [],
    /** 需要人看一眼的情况（预算被吃光、总量超标…） */
    warnings: [],
  };
}

/**
 * 按预算裁一段文本，超限时记一条诊断。
 * @param {string} text
 * @param {number} maxTokens
 * @param {string} layer     层名（诊断里的维度）
 * @param {object} diag      createDiagnostics() 的产物
 * @returns {string}
 */
/** 常驻块（MEMORY_CORE_TIER_BLOCK）：最多几条、多少 token。它在总预算之外单列，不挤情节层。 */
const CORE_BLOCK_MAX = 8;
const CORE_BLOCK_TOKENS = 300;

function fitToBudget(text, maxTokens, layer, diag) {
  if (!text) return '';
  const wanted = estimateTokens(text);
  if (wanted <= maxTokens) return text;
  const kept = truncateToTokens(text, maxTokens);
  const keptTokens = estimateTokens(kept);
  diag.truncated.push({
    layer, budget: maxTokens, wanted, kept: keptTokens, dropped: wanted - keptTokens,
  });
  return kept;
}

// ══════════════════════════════════════════════════════════════════
//  Layer Renderers
// ══════════════════════════════════════════════════════════════════

/**
 * 常驻开场那一行（MEMORY_LIFE_REDESIGN_2026-11 §3.1「加一行：年龄、现居的城、现在的阶段」）。
 * 只读基础事实与你确认过 / 自己写的时期（`semantic_memory.life.periods`；从碎片现算的草稿不算）：
 *   · 年龄：出生到月的算整岁，只到年的说「今年满 N 岁」；
 *   · 现居：还开着的住处时期里开始得最晚的那段（地点名，没有就用它的名字）；没有住处时期时退回旧问卷的常驻城市 `location`；
 *   · 阶段：还开着的「阶段」时期的名字。
 * 三样都没有就不出这一行。暂停记忆、无痕对话在上游整块不读画像，这一行跟着不出。
 */
export function renderLifeNowLine(profile, now = new Date()) {
  const ci = profile?.core_identity || {};
  const periods = Array.isArray(profile?.semantic_memory?.life?.periods) ? profile.semantic_memory.life.periods : [];
  const short = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const bits = [];
  const m = typeof ci.basics?.birth?.value === 'string' ? /^(\d{4})(?:-(\d{2}))?/.exec(ci.basics.birth.value) : null;
  if (m) {
    const year = now.getUTCFullYear();
    const age = year - Number(m[1]) - (m[2] && now.getUTCMonth() + 1 < Number(m[2]) ? 1 : 0);
    if (age >= 0 && age < 130) bits.push(m[2] ? `${age} 岁` : `今年满 ${age} 岁`);
  }
  const openOf = (kind) => periods
    .filter((p) => p && p.kind === kind && !p.end && typeof p.start?.value === 'string')
    .sort((a, b) => b.start.value.localeCompare(a.start.value))[0] || null;
  const home = openOf('residence');
  const city = short(home ? (home.place?.name || home.label) : (typeof ci.location === 'string' ? ci.location : ''));
  if (city) bits.push(`住在${city}`);
  const stage = short(openOf('stage')?.label);
  if (stage) bits.push(`阶段：${stage}`);
  return bits.length ? `现在：${bits.join(' · ')}` : '';
}

function renderCoreIdentity(ci, lifeNow = '') {
  const parts = [];

  if (ci.name) parts.push(`姓名：${ci.name}`);
  if (ci.profession) parts.push(`职业：${ci.profession}`);
  if (lifeNow) parts.push(lifeNow);

  // Big5 personality
  if (ci.personality?.big5) {
    const b5 = ci.personality.big5;
    const labels = { O: '开放性', C: '尽责性', E: '外向性', A: '宜人性', N: '神经质' };
    const items = Object.entries(b5)
      .filter(([, v]) => v != null)
      .map(([k, v]) => `${labels[k] || k}:${(v * 100).toFixed(0)}%`);
    if (items.length) parts.push(`人格特质(Big5)：${items.join(' ')}`);
  }
  if (ci.personality?.mbti_proxy) parts.push(`MBTI倾向：${ci.personality.mbti_proxy}`);

  // 决策指纹（personality.decision_fingerprint，平行人生认领时写入）**不渲染**：
  // 退场世界里推演出来的「你」不该再左右主对话。
  // 数据照存，到平行人生认领退场（T1 + 90 天）再处理；巩固提示词同样不带（consolidation.service）。

  // Self-insight report summary (自我认知报告 — written back by the insight engine)
  if (ci.self_insight?.summary) parts.push(`自我认知报告：${ci.self_insight.summary}`);

  // Cognition
  if (ci.cognition?.learning_style || ci.cognition?.reasoning_mode) {
    const cogParts = [];
    const lsLabels = { visual: '视觉型', verbal: '语言型', kinesthetic: '动觉型' };
    const rmLabels = { systematic: '系统思维', intuitive: '直觉思维', mixed: '混合型' };
    if (ci.cognition.learning_style) cogParts.push(`学习风格：${lsLabels[ci.cognition.learning_style] || ci.cognition.learning_style}`);
    if (ci.cognition.reasoning_mode) cogParts.push(`推理模式：${rmLabels[ci.cognition.reasoning_mode] || ci.cognition.reasoning_mode}`);
    if (ci.cognition.decision_speed != null) cogParts.push(`决策速度：${ci.cognition.decision_speed > 0.6 ? '快速' : ci.cognition.decision_speed < 0.4 ? '审慎' : '中等'}`);
    parts.push(cogParts.join('；'));
  }

  // Legacy traits
  if (ci.traits?.length) parts.push(`性格特质：${ci.traits.join('、')}`);

  // Values
  if (ci.values?.top_priorities?.length) {
    parts.push(`核心价值观：${ci.values.top_priorities.join('、')}`);
  }
  // 底线原则。此前只被采集、展示、经 GMP 导出，却**没有进过主对话上下文**——
  // 也就是说智伴在日常对话里根本不知道用户的底线，不只是规划时不知道。
  // 这一行是整条注入链路里性价比最高的一处：chat 主链路（含 plan_goal 工具）
  // 一并受益。
  if (ci.values?.non_negotiables?.length) {
    parts.push(`底线（绝对不接受）：${ci.values.non_negotiables.slice(0, 5).join('、')}`);
  }

  // Communication preferences
  if (ci.communication?.preferred_tone) {
    const toneLabels = { direct: '直接', nurturing: '温和', analytical: '分析' };
    let commLine = `沟通偏好：${toneLabels[ci.communication.preferred_tone] || ci.communication.preferred_tone}`;
    if (ci.communication.verbosity != null) {
      commLine += `，详细程度${ci.communication.verbosity > 0.6 ? '偏高' : ci.communication.verbosity < 0.4 ? '偏低' : '适中'}`;
    }
    parts.push(commLine);
  }

  // Expertise
  if (ci.expertise?.domains?.length) {
    const domainStr = ci.expertise.domains
      .sort((a, b) => (b.level || 0) - (a.level || 0))
      .slice(0, 5)
      .map(d => `${d.domain}(${Math.round((d.level || 0) * 100)}%)`)
      .join('、');
    parts.push(`专长领域：${domainStr}`);
  }

  // Relationships
  if (ci.key_relationships?.length) {
    const rels = ci.key_relationships.map(r => `${r.name}(${r.relation})`).join('、');
    parts.push(`重要关系：${rels}`);
  }

  // Legacy preferences fallback
  if (ci.preferences && !ci.communication?.preferred_tone) {
    const prefs = [];
    if (ci.preferences.communication_style) prefs.push(`沟通风格偏好${ci.preferences.communication_style}`);
    if (ci.preferences.motivation_type) prefs.push(`动力来源${ci.preferences.motivation_type}`);
    if (prefs.length) parts.push(prefs.join('；'));
  }

  if (parts.length === 0) return '';
  return `## 用户画像\n${parts.join('\n')}`;
}

function renderWorkingMemory(wm) {
  const parts = [];

  // 「当前目标」不再从这里出：工作记忆里那份 active_goals 是整理时模型自己
  // 维护的清单，id 是编的、与目标表对不上，还和系统提示里「### 进行中的目标」（目标表，带真 goal_id 与一行现状，
  // conversation.service _activeGoalsBlock）并排出现、各说各的。在追的事只认目标表。

  // Focus domain
  if (wm.current_context?.focus_domain) {
    parts.push(`当前关注：${wm.current_context.focus_domain}`);
  }

  // Emotional state
  if (wm.current_context?.emotional_state && wm.current_context.emotional_state !== 'neutral') {
    const labels = {
      very_positive: '状态很好', positive: '状态不错',
      slightly_stressed: '略感压力', stressed: '压力较大', anxious: '比较焦虑',
    };
    parts.push(`情绪状态：${labels[wm.current_context.emotional_state] || wm.current_context.emotional_state}`);
  }

  // Pending items
  if (wm.pending_items?.length) {
    parts.push(`待办事项：${wm.pending_items.join('、')}`);
  }

  // Recent decisions
  if (wm.recent_decisions?.length) {
    const recent = wm.recent_decisions.slice(-3);
    const decisionLines = recent.map(d => {
      const date = (d.ts || d.date || '').split('T')[0];
      return `- ${date}：${d.decision}${d.rationale ? ` (${d.rationale})` : ''}`;
    });
    parts.push(`近期决策：\n${decisionLines.join('\n')}`);
  }

  // Conversation continuity
  if (wm.conversation_continuity?.last_topic) {
    parts.push(`上次话题：${wm.conversation_continuity.last_topic}`);
    if (wm.conversation_continuity.unresolved) {
      parts.push(`未解决：${wm.conversation_continuity.unresolved}`);
    }
  }

  if (parts.length === 0) return '';
  return `## 近期状态\n${parts.join('\n')}`;
}

function renderSemanticMemory(sm) {
  const sections = [];

  // Dimensions
  if (sm.dimensions) {
    const dimLines = [];
    for (const dim of LIFE_DIMENSIONS) {
      const d = sm.dimensions[dim];
      if (!d) continue;
      const hasContent = d.summary || d.skills?.length || d.patterns?.length;
      if (!hasContent) continue;

      const label = dimensionLabel(dim);
      let line = `**${label}**：`;
      if (d.summary) line += d.summary;
      if (d.skills?.length) line += `\n  技能：${d.skills.join('、')}`;
      if (d.patterns?.length) line += `\n  行为模式：${d.patterns.join('；')}`;
      if (d.recent_insight) line += `\n  近期洞察：${d.recent_insight}`;
      dimLines.push(line);
    }
    if (dimLines.length) {
      sections.push(`## 用户知识图谱\n${dimLines.join('\n\n')}`);
    }
  }

  // Cross-dimension patterns
  if (sm.cross_dimension_patterns?.length) {
    sections.push(`## 跨维度模式\n${sm.cross_dimension_patterns.map(p => `- ${p}`).join('\n')}`);
  }

  // Milestones
  if (sm.milestone_events?.length) {
    const milestones = sm.milestone_events
      .sort((a, b) => (b.impact || 0) - (a.impact || 0))
      .slice(0, 5)
      .map(m => {
        const ts = m.ts ? ` [${m.ts.split('T')[0]}]` : '';
        return `- ${m.event}${ts}`;
      });
    sections.push(`## 关键里程碑\n${milestones.join('\n')}`);
  }

  // Failure learnings
  if (sm.failure_learnings?.length) {
    const lessons = sm.failure_learnings
      .filter(f => !f.applied)
      .slice(0, 3)
      .map(f => `- ${f.lesson}${f.context ? ` (${f.context})` : ''}`);
    if (lessons.length) {
      sections.push(`## 待应用的教训\n${lessons.join('\n')}`);
    }
  }

  // Relationship map
  if (sm.relationship_map?.length) {
    const rels = sm.relationship_map
      .sort((a, b) => (b.trust || 0) - (a.trust || 0))
      .slice(0, 5)
      .map(r => `${r.name}(${r.role}, 信任度:${Math.round((r.trust || 0) * 100)}%)`);
    sections.push(`## 关系网络\n${rels.join('、')}`);
  }

  // Growth trajectory
  if (sm.growth_trajectory?.skill_delta?.length) {
    const deltas = sm.growth_trajectory.skill_delta
      .slice(-5)
      .map(d => `${d.skill}: ${d.delta > 0 ? '+' : ''}${Math.round(d.delta * 100)}% (${d.period})`);
    sections.push(`## 成长轨迹\n${deltas.join('、')}`);
  }

  return sections.join('\n\n');
}

// ── Provenance source labels (EPISODE_SOURCES → 中文) ───────────────

const SOURCE_LABELS = {
  text: '手动记录',
  chat: '对话',
  auto_extract: '自动提取',
  voice: '语音',
  image: '图片',
  reflection: '反思',
  system: '系统',
  consolidation: '归并',
  visitor: '访客',
};

/**
 * Format a single episode's provenance: 日期·来源·置信度, with a low-confidence
 * flag when applicable. Reused by renderEpisodicContext and the search_memory
 * tool result so the model can audit/attribute recalled facts.
 *
 * @param {object} episode - { created_at, source, confidence }
 * @returns {string} e.g. "2026-05-01·自动提取·置信60% ⚠低置信"
 */
export function formatProvenance(episode = {}) {
  const parts = [];

  const dateStr = episode.created_at ? episode.created_at.split('T')[0] : '';
  // 发生时间与记下时间分开说（R2-c）：此前只给记下那天，模型分不清「十年前的事、昨天才说起」
  const et = episode.event_time;
  const happened = et ? (et.label || et.value || '') : '';
  if (happened) {
    parts.push(`发生于${happened}`);
    if (dateStr) parts.push(`记于${dateStr}`);
  } else if (dateStr) {
    parts.push(dateStr);
  }

  // visitor-contributed memories are tagged source:'visitor' or carry a from:relId tag
  let source = episode.source;
  if (!source && Array.isArray(episode.tags) && episode.tags.some(t => String(t).startsWith('from:'))) {
    source = 'visitor';
  }
  if (source) parts.push(SOURCE_LABELS[source] || source);

  const conf = typeof episode.confidence === 'number' ? episode.confidence : null;
  if (conf != null) parts.push(`置信${Math.round(conf * 100)}%`);

  let out = parts.join('·');
  if (conf != null && conf <= LOW_CONFIDENCE_THRESHOLD) {
    out += (out ? ' ' : '') + '⚠低置信';
  }
  return out;
}

/** 权威的模型可读标签（信任面 V1 §5.1）。缺省不写——历史行没标过，别替它编。 */
const AUTHORITY_LABELS = {
  user_authored: '用户亲笔',
  user_confirmed: '用户确认',
  auto_saved: '自动收下',
  provisional: '未经确认',
  external: '外部导入',
};

/**
 * 这条记忆说的事是**多久以前**的。
 *
 * 此前取的是 `last_accessed_at || created_at`，而 `last_accessed_at` 在每次被注入时都会刷新——
 * 一条两年前的记忆只要最近被想起过就标「今天」，同一行的出处却写着两年前的日期，模型读到的是
 * 自相矛盾的两样东西。「最近被想起」是排序的事（TSS 的使用项），不是这件事有多新。
 * 现在按发生时间（能解析成日期的 `event_time.value`）、退到记下时间。导出供单测。
 */
export function memoryAgeAnchor(ep = {}, now = Date.now()) {
  const v = ep?.event_time?.value;
  if (typeof v === 'string' && /^\d{4}(-\d{2}){0,2}/.test(v)) {
    const t = Date.parse(v.length === 4 ? `${v}-01-01` : v);
    if (Number.isFinite(t) && t <= now) return new Date(t).toISOString();
  }
  return ep?.created_at || null;
}

/** 「多久以前」的粗粒度描述：模型判断新鲜度不需要精确到天。导出供单测。 */
export function freshnessLabel(iso, now = Date.now()) {
  if (!iso) return '';
  const days = Math.floor((now - Date.parse(iso)) / 86400000);
  if (!Number.isFinite(days) || days < 0) return '';
  if (days === 0) return '今天';
  if (days < 7) return `${days}天前`;
  if (days < 30) return `${Math.floor(days / 7)}周前`;
  if (days < 365) return `${Math.floor(days / 30)}个月前`;
  return `${Math.floor(days / 365)}年前`;
}

/**
 * 正文里的引用号 `[M1]` / `[M12]`（A2b）。与 `renderEpisodicContext` 里铸出这个号的
 * 那一行是**同一个形**，改一处必须改另一处。
 *
 * web 端 `MarkdownMessage.tsx` 的 `REF_SPLIT` 是同一张表在飞的那份（跨语言无法共享，
 * 与 `TRACE_ARG_FIELDS` 同一条处置）。上限三位：模型偶尔会编出 `[M9999]`，那不是引用。
 */
export const CITATION_RE = /\[M\d{1,3}\]/;

function renderEpisodicContext(episodes, { recordLines = null, injectQuote = false } = {}) {
  if (!episodes.length) return '';
  const lines = episodes.map((ep, i) => {
    const prov = formatProvenance(ep);
    const tssStr = ep.tss ? ` [相关度:${Math.round(ep.tss * 100)}%]` : '';
    // 引用号（信任面 V1 §5.3）：让模型能在回答里指名道姓地引用某一条，前端把
    // [M1] 渲染成可点的 chip，用户一点就跳到那条记忆本身。不做硬校验——中文
    // 词法校验误报太高，只统计引用率。
    const ref = `[M${i + 1}]`;
    const authority = AUTHORITY_LABELS[ep.authority];
    const fresh = freshnessLabel(memoryAgeAnchor(ep));
    const meta = [authority, fresh].filter(Boolean).join('·');
    const metaStr = meta ? ` [${meta}]` : '';
    // 未确认（R1 第二路）必须显式标注：它已经能被检索，但用户还没点过头。
    // 冷藏层（分级存储 §4.4）另标一句：它是「可能相关、分量低」的件，只在查东西时才拿出来。
    const unconfirmed = ep.tier === 'cold' ? ' ⚠未确认·冷藏' : ep.status === 'provisional' ? ' ⚠未经确认' : '';
    // 原话（MEMORY_INJECT_QUOTE）：带数字 / 日期、且整理器照抄的原话与正文不同时附上——改写丢了的细节在这里补回来
    const quote = injectQuote ? quoteForInjection(ep) : '';
    const quoteStr = quote ? ` 「原话：${quote}」` : '';
    // 数值双写（§4.2）：链着记录的碎片带上记录现值——现读现取，改了价只改记录，这一行跟着变
    const rec = recordLines?.get(ep.id);
    const recStr = rec ? ` ⇄ 记录：${rec}` : '';
    return `- ${ref} [${prov}]${metaStr}${tssStr}${unconfirmed} ${ep.content_raw?.slice(0, 150) || ''}${quoteStr}${recStr}`;
  });
  return `## 相关记忆\n以下是**回忆**，不是权威事实本身。若与用户本轮所说或此前的纠正冲突，以当前为准；引用某条时在句末标出它的编号（如 [M1]）。\n${lines.join('\n')}`;
}

// ── Dimension label map ────────────────────────────────────────────

function dimensionLabel(dim) {
  const labels = {
    health: '健康', career: '事业', family: '家庭', finance: '财务',
    growth: '成长', social: '社交', hobby: '兴趣', self_realization: '自我实现',
  };
  return labels[dim] || dim;
}

// ══════════════════════════════════════════════════════════════════
//  Public API
// ══════════════════════════════════════════════════════════════════

/**
 * Build the full memory context with intent-gated retrieval and TSS ranking.
 *
 * @param {string} userId
 * @param {object} options
 * @param {string} [options.query]           – user message for intent classification + retrieval
 * @param {number} [options.maxEpisodes=5]   – max episodic memories to include
 * @param {boolean} [options.includeWorking=true]
 * @param {object}  [options.budgetOverride]
 * @param {Function} [options.vectorSearch]   – async (userId, query, k) => [{episode, similarity}]
 * @returns {{ contextText: string, tokensUsed: number, layers: object, intent: object }}
 *
 * async 自 records 迁 PG 起：聚合卡注入
 * （Step 4.5 的 buildCards）要走库。聊天管线每轮都过这里 —— 调用方漏一个
 * await 不是报错而是把 "[object Promise]" 拼进 prompt，改动它的调用链时
 * 逐处核对。
 */
/** 回忆行「出处」的落点：第一条证据的会话 / 来源 id（不带原话——它要过 SSE、进消息 metadata）。 */
function originOf(ep) {
  const ev = Array.isArray(ep.evidence) ? ep.evidence.find((e) => e && (e.conversation_id || e.source_id)) : null;
  if (ev?.conversation_id) return { conversation_id: ev.conversation_id, turn_id: ev.turn_id || null };
  if (ev?.source_id || ep.source_id) return { source_id: ev?.source_id || ep.source_id, chunk_i: typeof ev?.chunk_i === 'number' ? ev.chunk_i : null };
  return null;
}

export async function buildMemoryContext(userId, options = {}) {
  const {
    query = null,
    maxEpisodes = 5,
    includeWorking = true,
    budgetOverride = {},
    vectorSearch = null,
    queryEmbedding = null,
    stateText = '',
    narrativeText = '',
    // 无痕对话（信任面 V2 §4.7）：这一轮不读任何个人上下文。与账号级
    // pause_memory 走同一个出口，区别只在作用域——那个是开关，这个是对话属性。
    memoryMode = 'standard',
    // 当前这段对话（过往对话原文那一层不再把它找回来：它本来就在上下文里）
    conversationId = null,
  } = options;

  const budget = { ...TOKEN_BUDGET, ...budgetOverride };
  const diagnostics = createDiagnostics(budget);

  // Step 0: Privacy kill switch — if the user paused long-term memory, inject
  // nothing personal (no profile/working/episode reads, no usage side-effects).
  if (memoryMode === 'temporary' || isMemoryPaused(userId)) {
    return EMPTY_CONTEXT(true);
  }

  // Step 1: Intent classification
  const profile = profileFor(userId);
  const working = includeWorking ? getWorkingMemory(userId) : null;

  const trackedGoals = trackedGoalsOf(userId);
  const intentResult = query
    ? classifyIntent(query, {
        activeGoals: trackedGoals,
        lastTopic: working?.conversation_continuity?.last_topic,
      })
    : { intent: 'casual', confidence: 0.5, retrievalConfig: { use_l1: true, use_l2: false, use_l3: false, use_l4_vector: false }, tssWeights: {} };

  const rc = intentResult.retrievalConfig;
  const layers = {};

  // Step 2: L1 Core Identity (always injected for persona)
  const l1Text = renderCoreIdentity(profile.core_identity || {}, renderLifeNowLine(profile));
  const l1Truncated = fitToBudget(l1Text, budget.l1_core_identity, 'core_identity', diagnostics);
  layers.core_identity = { text: l1Truncated, tokens: estimateTokens(l1Truncated) };

  // Step 2.5: Current state — computed by the State Engine (P2) and passed in by
  // the caller; rendered near the top as the most immediate "where am I now".
  const stateTruncated = stateText ? fitToBudget(stateText, STATE_MAX_TOKENS, 'current_state', diagnostics) : '';
  if (stateTruncated) layers.current_state = { text: stateTruncated, tokens: estimateTokens(stateTruncated) };

  // Step 2.6: Growth narrative (trajectory) — computed by the Narrative Engine (P4),
  // passed in by the caller from the stored report (never generated in the hot path).
  const narrativeTruncated = narrativeText ? fitToBudget(narrativeText, NARRATIVE_MAX_TOKENS, 'narrative', diagnostics) : '';
  if (narrativeTruncated) layers.narrative = { text: narrativeTruncated, tokens: estimateTokens(narrativeTruncated) };

  // Step 2.7: 可查索引（O3）：有哪些人物卡 / 资料集 / 生活记录可查——只列名字，让模型知道去查而不是去猜。
  // ≤ 120 token，由服务端从结构化数据算（不经模型写）；「不让 AI 碰」的卡不列。
  let lookupText = '';
  try {
    lookupText = renderLookupIndex(userId, {
      lang: normalizeLang(store.getSettings?.(userId)?.language),
      maxTokens: LOOKUP_INDEX_MAX_TOKENS,
    });
  } catch { lookupText = ''; }
  if (lookupText) layers.lookup_index = { text: lookupText, tokens: estimateTokens(lookupText) };

  // Step 2.8: 做法（O4）：你定下的流程与格式，这句话提到了它的标题、或说的就是它（语义，B2）才注入，最多两条
  let procedureText = '';
  try {
    procedureText = renderProcedureContext(
      await matchProceduresSemantic(userId, query, queryEmbedding),
      normalizeLang(store.getSettings?.(userId)?.language),
    );
  } catch { procedureText = ''; }
  if (procedureText) layers.procedures = { text: procedureText, tokens: estimateTokens(procedureText) };

  // Step 3: L2 Working Memory (conditional)
  let l2Truncated = '';
  if (includeWorking && rc.use_l2 && working) {
    const l2Text = renderWorkingMemory(working);
    l2Truncated = fitToBudget(l2Text, budget.l2_working_memory, 'working_memory', diagnostics);
    layers.working_memory = { text: l2Truncated, tokens: estimateTokens(l2Truncated) };
  }

  // Step 4: L3 Semantic Long-Term (conditional)
  let l3Truncated = '';
  if (rc.use_l3) {
    const l3Text = renderSemanticMemory(profile.semantic_memory);
    l3Truncated = fitToBudget(l3Text, budget.l3_semantic, 'semantic_memory', diagnostics);
    layers.semantic_memory = { text: l3Truncated, tokens: estimateTokens(l3Truncated) };
  }

  // Step 4.5: Entity cards (图鉴) — when the message mentions a known card
  // by name/alias, inject its fact block regardless of intent depth (this is
  // what makes "妈妈最近怎么样" feel personal even in casual chat). Cards the
  // owner flagged ai_excluded never match (filtered in the registry).
  let entityText = '';
  let matchedEntities = [];
  let matchedCards = [];
  if (query) {
    matchedEntities = detectEntityMentions(store, userId, query);

    // 聚合卡两条命中路：
    //   ① 提及即注入 —— 命中的名词身上挂的卡，与图鉴共用同一条通道；
    //   ② 受控词触发 —— 主语是「我」的卡（体征/症状/清单）没有专名可命中，
    //      靠它们分组键的受控词表，与技能既有的触发词亮灯同一机制。
    // **forAI: true** —— 喂模型走的是「剔除 ai_excluded」的那条管道（§9-2 双管道）。
    // 只在真有命中可能时才建卡（buildCards 要扫全量记录），零命中的轮次不付这笔钱。
    // P0-C1（架构文档 H12）：原条件 `|| query.trim()` 恒真，与上一行注释的设计
    // 意图直接相悖——每轮聊天都在建卡。改为受控词预筛。
    let cardsByEntity = null;
    if (matchedEntities.length || anyTriggerWordIn(query)) {
      try {
        const lang = normalizeLang(store.getSettings?.(userId)?.language);
        const { cards } = await buildCards(userId, { forAI: true });
        if (matchedEntities.length) {
          const ids = new Set(matchedEntities.map((e) => e.id));
          cardsByEntity = new Map();
          for (const c of cards) {
            if (!c.entity_id || !ids.has(c.entity_id)) continue;
            if (!cardsByEntity.has(c.entity_id)) cardsByEntity.set(c.entity_id, []);
            cardsByEntity.get(c.entity_id).push(c);
          }
        }
        // 没挂在被提及名词上的卡，走受控词。
        // `already` 是防御性的：今天两条通道**构造上互斥**（受控词只可能命中
        // `field:` 分组的卡型，而那些卡从不带 entity_id），所以它一次都不会生效。
        // 留着是因为将来若出现「既挂人又有受控词」的卡型，少了它就会双份注入 ——
        // 那种重复不报错、只是悄悄吃掉一倍预算。契约测试钉住了互斥这条前提。
        const already = new Set([...(cardsByEntity?.values() || [])].flat().map((c) => c.key));
        matchedCards = cards
          .filter((c) => !already.has(c.key) && cardMentioned(c, query, lang))
          .slice(0, 3);
      } catch (e) {
        // 卡建不出来不该让整轮对话失去上下文 —— 图鉴那半照常注入。
        console.warn('[context-builder] card injection skipped:', e?.message || e);
      }
    }

    if (matchedEntities.length) {
      entityText = renderEntityContext(matchedEntities, { maxTokens: budget.l35_entities, cardsByEntity });
      entityText = fitToBudget(entityText, budget.l35_entities, 'entities', diagnostics);
      layers.entities = {
        text: entityText,
        tokens: estimateTokens(entityText),
        ids: matchedEntities.map((e) => e.id),
        items: matchedEntities.map((e) => ({ id: e.id, name: e.name, entity_type: e.entity_type || null })),
      };
    }

    if (matchedCards.length) {
      // 与名词块**共享**同一份预算：两者都是「这一轮跟他有关的东西」，
      // 各给一份会让长对话里的上下文悄悄膨胀一倍。
      //
      // 剩不下一整块就**整块不进**，不塞残片：早先这里写的是
      // `Math.max(60, budget - spent)`，那个下限等于保证卡块无论如何拿到 60，
      // 共享约定在预算紧时当场失效。而半截的「订阅总览 CNY68 + US…」比没有更糟
      // —— 模型会拿那个被截断的数字去回答。
      const spent = estimateTokens(entityText);
      const left = budget.l35_entities - spent;
      if (left >= CARD_BLOCK_MIN_TOKENS) {
        let cardText = renderCardContext(matchedCards, { maxTokens: left });
        cardText = fitToBudget(cardText, left, 'record_cards', diagnostics);
        layers.record_cards = {
          text: cardText,
          tokens: estimateTokens(cardText),
          keys: matchedCards.map((c) => c.key),
          items: matchedCards.map((c) => ({ key: c.key, title: c.title || null, entity_id: c.entity_id || null })),
        };
      }
    }
  }

  // Step 4.9: 常驻块（分级存储 §4.4，MEMORY_CORE_TIER_BLOCK=on，缺省关）——tier core 的碎片按显著度取前几条，
  // **不受意图门控**：闲聊也该知道他是谁、对他重要的人是谁。这些条下面的情节层不再重复。
  let coreTierText = '';
  const coreTierIds = new Set();
  if (coreBlockEnabled()) {
    try {
      const core = listEpisodes(userId, { limit: 5000, tiers: ['core'], statuses: ['active'] })
        .sort((a, b) => (b.salience ?? 0) - (a.salience ?? 0))
        .slice(0, CORE_BLOCK_MAX);
      if (core.length) {
        for (const ep of core) coreTierIds.add(ep.id);
        const text = `## 关于用户的常驻事实\n${core.map((ep) => `- ${String(ep.content_raw || '').slice(0, 120)}`).join('\n')}`;
        coreTierText = fitToBudget(text, CORE_BLOCK_TOKENS, 'core_tier', diagnostics);
        layers.core_tier = { text: coreTierText, tokens: estimateTokens(coreTierText), count: core.length, ids: [...coreTierIds] };
      }
    } catch (e) {
      console.warn('[context-builder] core tier block failed:', e?.message || e);
    }
  }

  // Step 5: L4 Episodic recall with TSS ranking (conditional)
  let l4Text = '';
  // ── A2：这一轮走了哪条召回路、每路捞了多少
  // 缺省是 'none'：intent 门控没开 L4、或者没有 query。它与「找了但没找到」是两件
  // 完全不同的事，而在界面上此前长得一模一样。
  //
  // ⚠ 没有方案里写的 `recent_fallback`（10-13 起另有 vector_only / entity_only，见下方 R1-c）：方案照架构文档列了 `recent_fallback`
  // （零命中退回最近 15 条），实测**代码里没有这条路** —— episodes 为空就是没有
  // 情节层。宁可少一个值，也不发一个不存在的状态。
  let retrievalPath = 'none';
  let retrievalCandidates = {};
  // 本轮排进「相关记忆」的那几条（过往对话原文那一层按它们的证据找原话）
  let rankedForRaw = [];
  let recallGateOpen = false;
  // ── R2：问句里的「什么时候」────────────────────
  // 认得出就多一条时间路、并让 TSS 的 β 项改量「离问的那段时间多近」；认不出就是 null，一切照旧。
  // 带时间的问句一定是在翻自己的事：哪怕意图被判成闲聊，也照样去找（门控按问句类型关 L4，
  // 「去年三月我在干嘛」被当成寒暄、一条都不翻，是这一层最该先补的洞）。
  const timeWindow = query
    ? parseTimeIntent(query, { tz: accountTimezone(store.getSettings?.(userId)) })
    : null;
  if (query && ((rc.use_l4_vector && rc.l4_top_k > 0) || timeWindow)) {
    recallGateOpen = true;
    // Hybrid candidate pool: semantic (vector) + keyword (+ entity-linked),
    // fused via RRF. queryEmbedding is supplied by the caller (async chat
    // handler) so this stays sync; when absent we fuse what we have.
    // 专名与引号加权（keyword-boost.mjs，MEMORY_KEYWORD_BOOST=on，缺省关）：与 recallEpisodes 同一套
    const kwBoostCfg = keywordBoostConfig();
    const anchors = kwBoostCfg.on ? extractQueryAnchors(query, { entities: safeListEntities(userId) }) : null;
    const keywordEps = searchEpisodes(userId, query, { limit: maxEpisodes * 3, withMatch: true, ...(anchors ? { anchors, boost: kwBoostCfg } : {}) });
    // 命中的字按 id 记一份：同一条被两路捞到时 RRF 留下的是向量那份（带 vector_score），`_kw` 会丢
    const keywordTermsById = new Map(keywordEps.map((ep) => [ep.id, ep._kw?.terms || []]));
    const sources = [{ results: keywordEps, weight: 0.8, source: 'bm25' }];
    if (queryEmbedding) {
      // v2 D-2：pgvector 后端返回 Promise，文件后端同步——await 对两者都成立
      const vectorEps = await searchEpisodesByVector(userId, queryEmbedding, { topK: maxEpisodes * 4 });
      sources.unshift({ results: vectorEps, weight: 1.0, source: 'vector' });
    }
    if (matchedEntities.length) {
      // Fragments linked to the mentioned cards — the graph-ish channel.
      // listEpisodes default excludes ai_excluded rows, matching retrieval.
      const matchedIds = new Set(matchedEntities.map((e) => e.id));
      const entityEps = listEpisodes(userId, { limit: 500 })
        .filter((ep) => Array.isArray(ep.entity_ids) && ep.entity_ids.some((id) => matchedIds.has(id)))
        .slice(0, maxEpisodes * 3);
      if (entityEps.length) sources.push({ results: entityEps, weight: 0.6, source: 'entity' });
    }
    if (timeWindow) {
      // 时间路：事情（没标发生时间的按记下那天）落在问的那段时间里的记忆。它只负责「别漏」——
      // 一条与问句毫不相干、只是恰好发生在那个月的记忆，排序时会被语义项压下去。
      const timeEps = listEpisodes(userId, { limit: 500 })
        .filter((ep) => timeFit(ep, timeWindow) === 1)
        .slice(0, maxEpisodes * 3);
      sources.push({ results: timeEps, weight: 0.7, source: 'time' });
    }
    // ── A2：把每一路召回了多少条记下来 ──────────────────────────────────────
    // 它是回忆行「怎么找到的」那一行的数据源，也是唯一能回答「这轮是没找到，
    // 还是压根没去找」的东西 —— A1′ 之前这两件事在界面上长得一模一样。
    retrievalCandidates = Object.fromEntries(sources.map(s => [s.source, s.results.length]));

    let episodes = sources.length > 1
      ? reciprocalRankFusion(sources, { topK: maxEpisodes * 3 })
      : keywordEps;
    // 分级存储读侧（§4.4）：冷藏层只在「查东西」的意图进候选（MEMORY_COLD_READ）；常驻块里已经有的不再重复。
    // 缺 tier 字段的旧行读作 active，没开分级存储写入、也没开常驻块时这两步不挡任何东西。
    const coldOk = coldReadableFor(intentResult.intent);
    if (!coldOk || coreTierIds.size) {
      episodes = episodes.filter((ep) => (coldOk || tierOfEpisode(ep) !== 'cold') && !coreTierIds.has(ep.id));
    }

    if (episodes.length > 0) {
      let rankedEpisodes;

      // TSS 的语义项在聊天热路径上曾经**恒为 0**（架构文档 §8.1）：这里从来没传
      // `similarities`，于是 `α · sem_sim` 这一项对每条候选都算 0，排序实际只由
      // 时间衰减 + 重要度 + 访问频次决定 —— 向量召回的分数在融合之后就被丢掉了。
      // 分数本来一直在手上：`searchEpisodesByVector` 给每条挂了 `vector_score`
      // （余弦），RRF 的 `...candidate` 展开又把它带过了融合（vector 列表 unshift
      // 在最前，同一条同时被两路召回时留下的就是带分数的那份）。
      // 只被关键词召回的条目没有 `vector_score`，语义项照旧计 0 —— 那是「不知道」，
      // 不是「不相似」，与此前行为一致。
      const similarities = episodes.map(ep => (
        typeof ep.vector_score === 'number' ? ep.vector_score : 0
      ));
      // R2：与 similarities 同序的时间贴合度；没问时间就是 null（TSS 照旧按记下时间算新近）
      const timeFits = timeWindow ? episodes.map((ep) => timeFit(ep, timeWindow)) : null;

      // ── A2：路径名（只命真实存在的分支）────────────────────────────────
      // 命名纪律：**不叫听起来更厉害的名字**。没有多轮就不写 multi-round；
      // 只有一路在工作时不写 hybrid —— EverOS 的用户会当场拆穿。
      // ⟨10-13 R1-c⟩ 数的是**捞到了东西**的路：此前只要算了查询向量就标 hybrid，哪怕向量路零结果、
      // 实际只有关键词一路在干活；也没有「只有向量路 / 只有实体路」的说法，一律写成 keyword_only。
      const liveRoutes = sources.filter((src) => src.results.length > 0).map((src) => src.source);
      retrievalPath = liveRoutes.length > 1 ? 'hybrid'
        : liveRoutes[0] === 'vector' ? 'vector_only'
          : liveRoutes[0] === 'entity' ? 'entity_only'
            : liveRoutes[0] === 'time' ? 'time_only'
              : 'keyword_only';

      // Goal-scoped cone search if active goal present（G5：从目标表挑，见 pickConeGoal）
      const activeGoal = pickConeGoal(trackedGoals, query);
      if (rc.cone_search && activeGoal) {
        const skillDomains = (profile.core_identity.expertise?.domains || []).map(d => d.domain);
        retrievalPath = 'goal_cone';
        rankedEpisodes = coneSearch(episodes, activeGoal, {
          k: maxEpisodes,
          intentType: intentResult.intent,
          skillDomains,
          similarities,
          timeFits,
        });
      } else {
        rankedEpisodes = rankByTSS(episodes, {
          intentType: intentResult.intent,
          // 有专名 / 引号要抬升时先排全量、抬升后再截
          limit: anchors ? episodes.length : maxEpisodes,
          similarities,
          timeFits,
        });
        if (anchors) rankedEpisodes = liftByAnchors(rankedEpisodes, anchors, kwBoostCfg, 'tss').slice(0, maxEpisodes);
      }

      // B1 相关度截断（MEMORY_RELEVANCE_CUTOFF，缺省开）：不沾边的不注入。只被关键词 / 实体 / 时间路捞到的没有余弦，不砍
      if (queryEmbedding && relevanceOn()) rankedEpisodes = relevanceCutoff(rankedEpisodes, { cfg: relevanceConfig() });

      // 冷藏层在注入里最多几条：查东西时它们是「可能相关的未确认件」，不该挤掉活跃层
      if (coldOk) {
        let coldSeen = 0;
        rankedEpisodes = rankedEpisodes.filter((ep) => tierOfEpisode(ep) !== 'cold' || ++coldSeen <= COLD_MAX_IN_CONTEXT);
      }

      // Track usage for accessed episodes
      for (const ep of rankedEpisodes) {
        try { incrementEpisodeUsage(userId, ep.id); } catch { /* non-critical */ }
      }
      rankedForRaw = rankedEpisodes;

      const remainingBudget = budget.total_context
        - (layers.core_identity?.tokens || 0)
        - (layers.working_memory?.tokens || 0)
        - (layers.semantic_memory?.tokens || 0)
        - (layers.entities?.tokens || 0)
        - (layers.record_cards?.tokens || 0)
        - (layers.lookup_index?.tokens || 0)
        - (layers.procedures?.tokens || 0);
      // 前面几层吃光预算时，情节层会掉到兜底下限——这是**记忆本身被挤掉**，
      // 也是最该被看见的一种超限，所以单记一条 warning 而不只是一条 truncated。
      if (remainingBudget < EPISODIC_MIN_TOKENS) {
        diagnostics.warnings.push({
          code: 'episodic_budget_floored',
          detail: `前置层用掉 ${budget.total_context - remainingBudget}/${budget.total_context} tokens，`
            + `情节层只剩 ${Math.max(0, remainingBudget)}，按下限兜到 ${EPISODIC_MIN_TOKENS}`,
        });
      }
      let recordLines = null;
      if (numericDualWriteEnabled()) {
        try { recordLines = await recordLinesFor(userId, rankedEpisodes); } catch { recordLines = null; }
      }
      const raw = renderEpisodicContext(rankedEpisodes, { recordLines, injectQuote: injectQuoteEnabled() });
      l4Text = fitToBudget(raw, Math.max(remainingBudget, EPISODIC_MIN_TOKENS), 'episodic', diagnostics);
      layers.episodic = {
        text: l4Text,
        tokens: estimateTokens(l4Text),
        count: rankedEpisodes.length,
        // 「本轮用了你哪几条记忆」（信任面 V1 §5.1）：出处此前只给模型不给用户
        // ——注入模板里写满了日期来源置信度，界面上一个字都看不到。这份投影就是
        // 补上那半边。**只带 id 与摘录，不带正文全文**：它要过 SSE、要进消息
        // metadata、要被反复拉历史，正文在这四段路上都不该再抄一遍。
        items: rankedEpisodes.map((ep, i) => ({
          id: ep.id,
          ref: `M${i + 1}`,
          excerpt: String(ep.content_raw || '').slice(0, 120),
          authority: ep.authority || null,
          status: ep.status || 'active',
          created_at: ep.created_at || null,
          last_accessed_at: ep.last_accessed_at || null,
          confidence: typeof ep.confidence === 'number' ? ep.confidence : null,
          source: ep.source || null,
          source_id: ep.source_id || null,
          // ── A2：命中解释 —— 把 RRF 已经算出来、却在这里被丢掉的东西交出去 ──
          // 旧写法只留一个字符串，而且**推断是错的一半**：只要条目带 vector_score
          // 就标 'vector'，于是同时被关键词与向量捞到的条目永远显示成向量路。
          // RRF 本来就为每条记了 `[{source, rank, contrib}]`（retrieval/rrf.mjs:44），
          // 此前全仓没有第二个消费方 —— 现在它就是回忆行那一行「怎么找到的」。
          match: {
            routes: Array.isArray(ep._rrf_sources)
              ? ep._rrf_sources.map(r => ({
                  source: r.source,
                  rank: r.rank,
                  contrib: Math.round(r.contrib * 100000) / 100000,
                }))
              // 只有一路在工作时不走 RRF，此时那一路就是关键词路（向量路一旦有结果
              // 必然 ≥2 路）。写死成 keyword 比留一个猜出来的名字诚实。
              : [{ source: 'keyword', rank: null, contrib: null }],
            vector_score: typeof ep.vector_score === 'number'
              ? Math.round(ep.vector_score * 1000) / 1000 : null,
            score: typeof ep.tss === 'number' ? Math.round(ep.tss * 1000) / 1000 : null,
            // ── R1-b：「为什么想起这条」要的具体证据──
            // 此前都在热路径里算过、在这里被丢掉：关键词命中的那几段字、命中的是哪个人 / 哪件事、
            // TSS 未加权的四项。只增不改，老客户端忽略。
            ...(keywordTermsById.get(ep.id)?.length ? { terms: keywordTermsById.get(ep.id) } : {}),
            ...(() => {
              const ids = new Set(Array.isArray(ep.entity_ids) ? ep.entity_ids : []);
              const names = matchedEntities.filter((e) => ids.has(e.id)).map((e) => e.name).filter(Boolean).slice(0, 3);
              return names.length ? { entities: names } : {};
            })(),
            ...(ep.tss_raw ? { signals: ep.tss_raw } : {}),
          },
          // 事情发生在什么时候（不是记下的时间）；没标过的为 null
          event_time: ep.event_time || null,
          // 分级存储（§4.4）：层与整理器照抄的原话（只在有时带；老客户端忽略）
          ...(ep.tier ? { tier: ep.tier } : {}),
          ...(typeof ep.content_struct?.quote === 'string' && ep.content_struct.quote ? { quote: ep.content_struct.quote.slice(0, 120) } : {}),
          // 出处的落点（第一条证据）：回忆行的「出处」直接跳到那句话 / 那份文件。只带 id，不带原话。
          origin: originOf(ep),
        })),
      };
    }
  }

  // Step 5.5: 过往对话原文（raw-context.mjs，MEMPALACE_COMPARISON §4 第 1 条）——「事实做索引、原文做答案」。
  // 与情节层同一道门（这一轮要翻自己的事才找）；设置「参考过往对话」关掉、或 MEMORY_RAW_CONTEXT=off 就没有。
  // 预算是这一层自己的（MEMORY_RAW_CONTEXT_TOKENS），不挤前面各层，也不计入 total_context。
  let rawText = '';
  if (recallGateOpen && rawContextEnabled() && referencePastChatsOn(store.getSettings?.(userId))) {
    try {
      const rawBudget = rawContextBudget();
      const raw = await buildRawContext(userId, {
        query, queryEmbedding, episodes: rankedForRaw, excludeConversationId: conversationId, maxTokens: rawBudget,
      });
      if (raw?.text) {
        rawText = raw.text;
        layers.raw_context = { text: raw.text, tokens: raw.tokens, count: raw.count, items: raw.items };
        if (raw.wanted > raw.tokens) {
          diagnostics.truncated.push({ layer: 'raw_context', budget: rawBudget, wanted: raw.wanted, kept: raw.tokens, dropped: raw.wanted - raw.tokens });
        }
      }
    } catch (e) {
      console.warn('[context-builder] raw context failed:', e?.message || e);
    }
  }

  // Step 6: Assemble context
  // 加了 layer 却没加进 sections = 那一层永远不进提示（看不出错，只是模型
  // 忽然不知道用户的数字了）。加层时**一定**同时改这一行。
  const sections = [
    l1Truncated, coreTierText, stateTruncated, narrativeTruncated, procedureText, l2Truncated, l3Truncated,
    entityText, layers.record_cards?.text || '', l4Text, rawText, lookupText,
  ].filter(Boolean);
  const contextText = sections.join('\n\n');
  const tokensUsed = estimateTokens(contextText);
  diagnostics.tokens_used = tokensUsed;
  // 各层都在自己的预算内，加起来仍可能超总额（分预算之和 > total_context）。
  // 这一条不截断任何东西——它只是把「本轮注入其实比总预算大」摆出来。原文层有自己的预算，不算在内。
  const budgetedTokens = tokensUsed - (layers.raw_context?.tokens || 0);
  if (budgetedTokens > budget.total_context) {
    diagnostics.warnings.push({
      code: 'total_budget_exceeded',
      detail: `注入 ${budgetedTokens} tokens > 总预算 ${budget.total_context}`,
    });
  }

  return {
    contextText,
    tokensUsed,
    layers,
    diagnostics,
    intent: {
      type: intentResult.intent,
      confidence: intentResult.confidence,
      retrieval: rc,
    },
    // A2：回合级的「这轮怎么找的」。path 四值见上方声明处的注释。
    retrieval_trace: {
      path: retrievalPath,
      intent: intentResult.intent,
      candidates: retrievalCandidates,
      paused: false,
      // R2：认出了问句里的时间就带上（只有日期与粒度，不带原词）
      ...(timeWindow ? { time_window: { from: timeWindow.from, to: timeWindow.to, precision: timeWindow.precision } } : {}),
    },
  };
}

/**
 * Build a minimal context with only L1 + L3 summary (for lightweight LLM calls).
 */
export function buildProfileContext(userId) {
  const profile = profileFor(userId);
  const l1 = renderCoreIdentity(profile.core_identity || {}, renderLifeNowLine(profile));
  const l3 = renderSemanticMemory(profile.semantic_memory);
  const text = [l1, l3].filter(Boolean).join('\n\n');
  return { contextText: text, tokensUsed: estimateTokens(text) };
}

/**
 * Build context for a specific intent type (bypass classification).
 */
export async function buildContextForIntent(userId, intentType, query) {
  return buildMemoryContext(userId, {
    query,
    maxEpisodes: intentType === 'casual' ? 0 : 5,
    includeWorking: intentType !== 'casual',
  });
}

export default {
  buildMemoryContext,
  buildProfileContext,
  buildContextForIntent,
  estimateTokens,
  formatProvenance,
};
