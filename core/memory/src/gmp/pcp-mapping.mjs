// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Bidirectional translation between the on-disk PCP profile shape
 *  and the open .gmp v0.1
 * format. PCP is GEDO-specific; .gmp is the portable interchange format.
 *
 * Both directions are intentionally lossy in well-defined ways:
 *  - PCP → .gmp: drops L3 working memory (transient by design) and
 *    fields without a counterpart in the v0.1 schema (e.g. legacy
 *    `preferences.communication_style` which is captured in
 *    `communication.preferred_tone` instead). Life preferences (G18)
 *    ride in `identity.extra.life_preferences`.
 *  - .gmp → PCP: drops fields PCP doesn't yet model (e.g. north_star
 *    is preserved in core_identity.values.top_priorities[0] when missing).
 *    Life preferences are NOT mapped back into the profile: the importer
 *    turns them into inbox suggestions (they are confirmation-only).
 */

import { LIFE_DIMENSIONS, normalizeEventTime } from '../memory/types.mjs';
import { pickLifePreferences } from '../memory/life-preferences.mjs';
import { BASICS_FIELDS } from '../memory/memory-file.service.mjs';
import { GMP_SCHEMA_VERSION, SCHEMAS } from './schemas.mjs';

// 枚举一律从**权威 schema** 派生，而不是从 PCP 的 EPISODE_TYPES/EPISODE_SOURCES
// 复制一份。两套枚举本来就是两个东西：PCP 侧可以随产品加值（来源中心上线时加了
// 'import'），.gmp 侧要加值得先 bump 版本。按 PCP 的表放行 = 把 schema 不认的值
// 写进包里，然后被 exporter 的逐条校验整条丢掉——生产上一个账号 54 条 episode
// 丢掉 36 条，而且只留一行 warning，用户那边完全无感。
const EP = SCHEMAS.episode.properties;
const VALID_TYPES = new Set(EP.type.enum);
const VALID_SOURCES = new Set(EP.source.enum);
const VALID_SYSTEM_TAGS = new Set(EP.system_tags.items.enum);
const VALID_DECAY_CLASSES = new Set(EP.decay_class.enum);

// ════════════════════════════════════════════════════════════════════
//  PCP → .gmp
// ════════════════════════════════════════════════════════════════════

/**
 * Convert a PCP profile to a .gmp identity.json document (L1).
 */
export function pcpProfileToGmpIdentity(profile) {
  const ci = profile?.core_identity || {};
  const out = { version: `${GMP_SCHEMA_VERSION}.0` };

  const name = text(ci.name, 128);
  if (name) out.name = name;
  const profession = text(ci.profession, 128);
  if (profession) out.profession = profession;

  // Values
  const values = {};
  const topPriorities = textList(ci.values?.top_priorities, 64, 12);
  if (topPriorities) values.top_priorities = topPriorities;
  const nonNegotiables = textList(ci.values?.non_negotiables, 128, 12);
  if (nonNegotiables) values.non_negotiables = nonNegotiables;
  if (Object.keys(values).length) out.values = values;

  // North star — synthesised: prefer explicit, fall back to first priority.
  const northStar = text(ci.north_star, 512) || values.top_priorities?.[0] || null;
  if (northStar) out.north_star = northStar;

  // Personality
  const personality = {};
  if (ci.personality?.big5) personality.big5 = sanitizeBig5(ci.personality.big5);
  const mbti = mbtiProxy(ci.personality?.mbti_proxy);
  if (mbti) personality.mbti_proxy = mbti;
  if (Object.keys(personality).length) out.personality = personality;

  // Cognition
  const cognition = {};
  const learningStyle = oneOf(ci.cognition?.learning_style, LEARNING_STYLES);
  if (learningStyle) cognition.learning_style = learningStyle;
  const reasoningMode = oneOf(ci.cognition?.reasoning_mode, REASONING_MODES);
  if (reasoningMode) cognition.reasoning_mode = reasoningMode;
  const decisionSpeed = num01(ci.cognition?.decision_speed);
  if (decisionSpeed !== null) cognition.decision_speed = decisionSpeed;
  if (Object.keys(cognition).length) out.cognition = cognition;

  // Communication
  const communication = {};
  // 旧字段 preferences.communication_style 是自由文本（"简洁直接" 之类），只有
  // 恰好落在枚举里才当 tone 用——原样透传会被 schema 拒掉，连累整份导出。
  const tone = oneOf(ci.communication?.preferred_tone, TONES)
    || oneOf(ci.preferences?.communication_style, TONES);
  if (tone) communication.preferred_tone = tone;
  const verbosity = num01(ci.communication?.verbosity);
  if (verbosity !== null) communication.verbosity = verbosity;
  const languages = langTags(ci.communication?.languages);
  if (languages) communication.languages = languages;
  if (Object.keys(communication).length) out.communication = communication;

  // Expertise
  if (Array.isArray(ci.expertise?.domains) && ci.expertise.domains.length) {
    const domains = [];
    for (const d of ci.expertise.domains) {
      const domain = text(d?.domain ?? d?.name, 64);
      if (!domain) continue;
      const level = expertiseLevel(d?.level);
      domains.push(level ? { domain, level } : { domain });
      if (domains.length >= 32) break;
    }
    if (domains.length) out.expertise = { domains };
  }

  // Key relationships
  // `relation` 是整合期提示词实际写出的键名（types.mjs 那份注释写的是 role）；
  // 只读 role 会把每一条关系的角色都吞成兜底值 'relationship'。
  if (Array.isArray(ci.key_relationships) && ci.key_relationships.length) {
    out.key_relationships = ci.key_relationships.slice(0, 32).map(r => ({
      name: text(r?.name, 128),
      role: text(r?.role ?? r?.relation, 64) || 'relationship',
      ...(num01(r?.trust) !== null ? { trust: num01(r.trust) } : {}),
    })).filter(r => r.name);
  }

  // Traits
  const traits = textList(ci.traits, 64, 32);
  if (traits) out.traits = traits;

  // 生活偏好（G18）。v0.2 identity 没有这个键，走 schema 明说的扩展位 `extra`（下游 MUST
  // 忽略未知键）—— 与 episode 信任面字段同一个办法，等 Q7 那次 bump 到 v0.3 再提到顶层。
  // 这一份也是 MCP `profile_get` 与护照预览给出去的那一份（src/mcp/memory-reads.mjs）。
  const lifePreferences = gmpLifePreferences(ci.preferences);
  if (lifePreferences) out.extra = { life_preferences: lifePreferences };

  // life_stage isn't tracked in PCP yet; leave undefined.

  return out;
}

/**
 * Convert PCP semantic_memory to a .gmp semantic.json document (L2).
 */
export function pcpProfileToGmpSemantic(profile) {
  const sm = profile?.semantic_memory || {};
  const dimensions = {};
  for (const dim of LIFE_DIMENSIONS) {
    const src = sm.dimensions?.[dim] || {};
    const out = {};
    const summary = text(src.summary, 1024);
    if (summary) out.summary = summary;
    const skills = textList(src.skills, 64, 32);
    if (skills) out.skills = skills;
    const patterns = textList(src.patterns, 256, 16);
    if (patterns) out.patterns = patterns;
    const keyTraits = textList(src.key_traits, 64, 16);
    if (keyTraits) out.key_traits = keyTraits;
    const recentInsight = text(src.recent_insight, 512);
    if (recentInsight) out.recent_insight = recentInsight;
    dimensions[dim] = out;
  }

  const result = {
    version: `${GMP_SCHEMA_VERSION}.0`,
    dimensions,
  };

  if (Array.isArray(sm.cross_dimension_patterns) && sm.cross_dimension_patterns.length) {
    result.cross_dimension_patterns = sm.cross_dimension_patterns.slice(0, 64).map(p => {
      const out = { pattern: String(p.pattern || p).slice(0, 512) };
      // schema 上 dimensions 是 minItems:1 —— 过滤后为空必须整个不落，
      // 落一个 [] 就把整份导出否掉了。
      const dims = Array.isArray(p.dimensions) ? p.dimensions.filter(d => LIFE_DIMENSIONS.includes(d)) : [];
      if (dims.length) out.dimensions = dims.slice(0, 8);
      return out;
    }).filter(p => p.pattern);
  }
  if (Array.isArray(sm.milestone_events) && sm.milestone_events.length) {
    result.milestone_events = sm.milestone_events.slice(0, 64).map(m => ({
      event: text(m.event, 256),
      ...(oneOf(m.impact, IMPACTS) ? { impact: oneOf(m.impact, IMPACTS) } : {}),
      ...(isoDateTime(m.ts) ? { ts: isoDateTime(m.ts) } : {}),
      ...(textList(m.tags, 32, 8) ? { tags: textList(m.tags, 32, 8) } : {}),
      ...(Array.isArray(m.dimensions) ? { dimensions: m.dimensions.filter(d => LIFE_DIMENSIONS.includes(d)) } : {}),
    })).filter(m => m.event);
  }
  if (Array.isArray(sm.failure_learnings) && sm.failure_learnings.length) {
    result.failure_learnings = sm.failure_learnings.slice(0, 64).map(f => ({
      lesson: text(f.lesson, 512),
      ...(text(f.context, 512) ? { context: text(f.context, 512) } : {}),
      ...(typeof f.applied === 'boolean' ? { applied: f.applied } : {}),
    })).filter(f => f.lesson);
  }
  if (Array.isArray(sm.relationship_map) && sm.relationship_map.length) {
    result.relationship_map = sm.relationship_map.slice(0, 64).map(r => ({
      name: text(r.name, 128),
      role: text(r.role ?? r.relation, 64) || 'relationship',
      ...(num01(r.trust) !== null ? { trust: num01(r.trust) } : {}),
      ...(isoDateTime(r.last_interaction) ? { last_interaction: isoDateTime(r.last_interaction) } : {}),
    })).filter(r => r.name);
  }
  if (Array.isArray(sm.long_term_summaries) && sm.long_term_summaries.length) {
    result.long_term_summaries = sm.long_term_summaries.slice(0, 32).map(s => ({
      period: text(s.period, 32),
      summary: text(s.summary, 4096),
      ...(textList(s.tags, 64, 32) ? { tags: textList(s.tags, 64, 32) } : {}),
    })).filter(s => s.period && s.summary);
  }
  if (sm.growth_trajectory?.skill_delta?.length) {
    result.growth_trajectory = {
      skill_delta: sm.growth_trajectory.skill_delta.map(d => ({
        skill: text(d.skill, 64),
        ...(typeof d.delta === 'number' && Number.isFinite(d.delta) ? { delta: d.delta } : {}),
        ...(text(d.period, 32) ? { period: text(d.period, 32) } : {}),
      })).filter(d => d.skill),
    };
  }

  return result;
}

/**
 * life.json：基础事实（画像 core_identity.basics 的那几项 + 每项的来源等级）、确认过的时期（semantic_memory.life.periods）
 * 与你自己分的几章（semantic_memory.life.chapters，聊聊里 Q-M-01 答的，有才带这个键）。
 * 内部账（dismissed_drafts、回填批次、确认时间戳）不导。三样都空就不出这个文件。
 */
export function pcpProfileToGmpLife(profile) {
  const bs = profile?.core_identity?.basics;
  const basics = {};
  if (bs && typeof bs === 'object') {
    for (const k of BASICS_FIELDS) {
      const v = bs[k];
      if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) continue;
      basics[k] = v;
    }
    if (Object.keys(basics).length && bs.source && typeof bs.source === 'object') {
      const source = Object.fromEntries(Object.entries(bs.source).filter(([k]) => k in basics));
      if (Object.keys(source).length) basics.source = source;
    }
  }
  const raw = profile?.semantic_memory?.life?.periods;
  const periods = (Array.isArray(raw) ? raw : []).filter((p) => p && p.kind && p.start).map((p) => ({
    id: p.id, kind: p.kind, label: p.label, start: p.start, end: p.end ?? null,
    ...(p.place ? { place: p.place } : {}),
    ...(p.org ? { org: p.org } : {}),
    ...(Array.isArray(p.entity_ids) && p.entity_ids.length ? { entity_ids: p.entity_ids } : {}),
    ...(p.employment_form ? { employment_form: p.employment_form } : {}),
    ...(p.authority ? { authority: p.authority } : {}),
  }));
  const rawCh = profile?.semantic_memory?.life?.chapters;
  const chapters = (Array.isArray(rawCh) ? rawCh : []).map((c) => ({
    name: text(c?.name, 24),
    ...(/^\d{4}$/.test(String(c?.from ?? '')) ? { from: String(c.from) } : {}),
    ...(/^\d{4}$/.test(String(c?.to ?? '')) ? { to: String(c.to) } : {}),
  })).filter((c) => c.name).slice(0, 8);
  if (!Object.keys(basics).length && !periods.length && !chapters.length) return null;
  return { version: '0.1.0', basics, periods, ...(chapters.length ? { chapters } : {}) };
}

/**
 * Convert PCP raw episode (createEpisode shape) to a .gmp episode line.
 * Episodes are NDJSON in the file; this returns the per-line object.
 */
export function pcpEpisodeToGmpEpisode(ep, opts = {}) {
  const extra = {};
  const out = {
    id: ep.id,
    type: VALID_TYPES.has(ep.type) ? ep.type : 'important_info',
    content_raw: String(ep.content_raw || ''),
    created_at: ep.created_at || new Date().toISOString(),
  };
  if (ep.content_struct && typeof ep.content_struct === 'object') {
    const cs = {};
    for (const k of ['people', 'dates', 'skills', 'traits', 'emotions', 'conclusions', 'locations']) {
      const v = ep.content_struct[k];
      if (Array.isArray(v) && v.length) cs[k] = v.map(x => String(x));
    }
    if (Object.keys(cs).length) out.content_struct = cs;
  }
  const tags = textList(ep.tags, 64, 32);
  if (tags) out.tags = tags;
  if (Array.isArray(ep.system_tags)) {
    const sysTags = ep.system_tags.filter(t => VALID_SYSTEM_TAGS.has(t)).slice(0, 8);
    if (sysTags.length) out.system_tags = sysTags;
  }
  // source 认不出就落 extra（schema 明说 extra 是扩展位、下游 MUST 忽略未知键），
  // 既不伪造一个枚举值，也不让这条 episode 因为一个字段整条出不去。
  if (VALID_SOURCES.has(ep.source)) out.source = ep.source;
  else if (ep.source) extra.pcp_source = String(ep.source).slice(0, 64);
  // 从别的包导进来的那条，导入时把包里的 id 记在 content_struct.gmp_source_id；再导出时带上它，
  // 包转了一圈（A 导出 → B 导入 → B 导出 → 回到 A）导回来时还认得出是同一条，不出双份。
  if (ep.content_struct?.gmp_source_id) extra.origin_id = String(ep.content_struct.gmp_source_id).slice(0, 128);
  // schema 是 format:date（YYYY-MM-DD），完整时间戳会验不过。
  const reminderDate = calendarDate(ep.reminder_date);
  if (reminderDate) out.reminder_date = reminderDate;
  const et = normalizeEventTime(ep.event_time);
  if (et) {
    // v0.2 schema 的 event_time 不收别的键、精度只认六档：终点和「整理时推的」那个记号不导出；季节 / 学期的 value 本来就是那一段开始的月，按月导出、标约
    const { end: _end, guessed: _guessed, ...rest } = et;
    out.event_time = rest.precision === 'season' || rest.precision === 'term' ? { ...rest, precision: 'month', approximate: true } : rest;
  }
  if (typeof ep.confidence === 'number') out.confidence = clamp01(ep.confidence);
  if (typeof ep.impact_score === 'number') out.impact_score = clamp01(ep.impact_score);
  if (typeof ep.usage_count === 'number') out.usage_count = Math.max(0, Math.floor(ep.usage_count));
  if (typeof ep.consolidated === 'boolean') out.consolidated = ep.consolidated;
  if (VALID_DECAY_CLASSES.has(ep.decay_class)) out.decay_class = ep.decay_class;
  // 分级存储（2026-10 §4.3）：层与显著度走 extra 扩展位（schema 明说下游 MUST 忽略未知键），不改 v0.2 schema
  if (ep.tier === 'core' || ep.tier === 'active' || ep.tier === 'cold') extra.tier = ep.tier;
  if (typeof ep.salience === 'number') extra.salience = clamp01(ep.salience);
  if (ep.superseded_by) out.superseded_by = ep.superseded_by;
  if (Array.isArray(ep.relations) && ep.relations.length) out.relations = ep.relations.slice(0, 16);
  // v0.2 的 R1/R2 字段（归集方案 §12）。只在有值时写：v0.2 schema 允许缺省，
  // 而「一律写 null」会让每条 episode 白白多背四个键。
  if (ep.valid_at) out.valid_at = ep.valid_at;
  if (ep.invalid_at) out.invalid_at = ep.invalid_at;
  if (ep.expired_at) out.expired_at = ep.expired_at;
  // provenance 缺省是 {kind:'extracted', source:null}，与「没标过」等价 ——
  // 只有非缺省才值得占一个键。
  if (ep.provenance && (ep.provenance.kind !== 'extracted' || ep.provenance.source)) {
    out.provenance = { kind: ep.provenance.kind, source: ep.provenance.source ?? null };
  }
  // ── 信任面字段（V4 §3.3）─────────────────────────────────────────────
  // 导出包必须带上这几个，否则「谁说的、凭什么、取代了什么」在换一个系统之后
  // 全部消失——用户导出的就成了一堆无差别的句子，而那恰恰是我们批评竞品的地方。
  // 走 extra：v0.2 schema 还没有这几个键，而 extra 是 schema 明说的扩展位
  // （下游 MUST 忽略未知键）。等 schema bump 到 v0.3（Q7 与 KNOWLEDGE_MODULE
  // D12 同一次）再提到顶层。
  if (ep.authority) extra.authority = ep.authority;
  if (ep.status && ep.status !== 'active') extra.status = ep.status;
  if (Array.isArray(ep.evidence) && ep.evidence.length) {
    extra.evidence = ep.evidence.slice(0, 12).map((e) => ({
      kind: e.kind, excerpt: String(e.excerpt || '').slice(0, 300), ...(e.ref ? { ref: e.ref } : {}),
    }));
  }
  if (Array.isArray(ep.supersedes) && ep.supersedes.length) extra.supersedes = ep.supersedes.slice(0, 3);
  if (ep.fingerprint) extra.fingerprint = ep.fingerprint;
  // 只给 .gmp 导出（opts.life）：连接器的 memory_search 也走这个函数，它给外部 AI 的形状不跟着变——
  // 主语是别人的名字、地点、卡片 id 这几样要不要给外部 AI，是另一个决定（共享范围那一层），不在这里顺手放出去。
  if (opts && opts.life === true) Object.assign(extra, lifeExtraOf(ep, et));
  if (Object.keys(extra).length) out.extra = extra;
  return out;
}

/**
 * 「一生」那几样（MEMORY_LIFE_REDESIGN_2026-11 §6.3：导出要带上）：v0.2 schema 没有这几个键，照信任面字段的做法走
 * `extra`（schema 明说下游 MUST 忽略未知键），不 bump 版本。此前全丢：换一套系统，人生节点、终点、地点、主角是谁都没了。
 *   life_event：种类、轻重、发生了没有、转折、地点、细种类、谁判的（导入时「user」不认，见 importer）
 *   event_end：起止的终点（顶层 event_time 只收六档精度、不收 end）
 *   nature / place / subject：抽取 v2 的性质、在哪、主角不是本人时是谁
 *   plan_outcome：计划后来做了没有
 *   entity_ids：指着 entities.json 里哪几张卡
 */
function lifeExtraOf(ep, et) {
  const out = {};
  const le = ep.life_event;
  if (le && typeof le === 'object' && le.kind) {
    out.life_event = {
      kind: le.kind,
      ...(le.level ? { level: le.level } : {}),
      ...(le.status ? { status: le.status } : {}),
      ...(le.subkind ? { subkind: le.subkind } : {}),
      ...(le.transition && (le.transition.from || le.transition.to) ? { transition: { from: le.transition.from ?? null, to: le.transition.to ?? null } } : {}),
      ...(le.place && (le.place.name || le.place.city) ? { place: { name: le.place.name ?? null, city: le.place.city ?? null, country: le.place.country ?? null } } : {}),
      ...(typeof le.confidence === 'number' ? { confidence: clamp01(le.confidence) } : {}),
      ...(le.provenance ? { provenance: le.provenance } : {}),
    };
  }
  if (et?.end?.value) out.event_end = { value: et.end.value, ...(et.end.precision ? { precision: et.end.precision } : {}) };
  if (ep.nature) out.nature = ep.nature;
  if (ep.place && (ep.place.name || ep.place.city)) out.place = { name: ep.place.name ?? null, city: ep.place.city ?? null, country: ep.place.country ?? null };
  if (ep.subject && ep.subject.name) out.subject = { name: String(ep.subject.name).slice(0, 80), ...(ep.subject.role ? { role: ep.subject.role } : {}) };
  if (ep.plan_outcome === 'done' || ep.plan_outcome === 'missed') out.plan_outcome = ep.plan_outcome;
  if (Array.isArray(ep.entity_ids) && ep.entity_ids.length) out.entity_ids = ep.entity_ids.slice(0, 16).map(String);
  return out;
}

// ════════════════════════════════════════════════════════════════════
//  .gmp → PCP
// ════════════════════════════════════════════════════════════════════

/**
 * Translate .gmp identity + semantic into a PCP profile shape suitable
 * for memory-file.service.replaceProfile().
 */
export function gmpToPcpProfile(identity, semantic, opts = {}) {
  const conflictLog = opts.conflictLog || [];
  const profile = {
    version: '2.0.0',
    core_identity: {
      personality: {
        big5: identity?.personality?.big5 ? sanitizeBig5(identity.personality.big5) : null,
        mbti_proxy: identity?.personality?.mbti_proxy || null,
      },
      cognition: {
        learning_style: identity?.cognition?.learning_style || null,
        reasoning_mode: identity?.cognition?.reasoning_mode || null,
        decision_speed: typeof identity?.cognition?.decision_speed === 'number' ? identity.cognition.decision_speed : null,
      },
      values: {
        top_priorities: identity?.values?.top_priorities || [],
        non_negotiables: identity?.values?.non_negotiables || [],
      },
      communication: {
        preferred_tone: identity?.communication?.preferred_tone || null,
        verbosity: typeof identity?.communication?.verbosity === 'number' ? identity.communication.verbosity : null,
        languages: Array.isArray(identity?.communication?.languages) ? identity.communication.languages : [],
      },
      expertise: {
        // level 要**换回** PCP 的 0–1 浮点。原样收下字符串枚举，下游就开始出事：
        // context-builder 拿它算 `Math.round(level*100)` → 系统提示里写成
        // 「专长领域：AI产品设计(NaN%)」；identity-engine 的 `level >= 0.6` 恒
        // false → 这些专长在「优势」里整块消失。两处都不会报错。
        domains: (Array.isArray(identity?.expertise?.domains) ? identity.expertise.domains : [])
          .map(d => ({ ...d, ...(pcpExpertiseLevel(d?.level) !== null ? { level: pcpExpertiseLevel(d.level) } : {}) })),
        skill_graph: [],
      },
      name: identity?.name || null,
      profession: identity?.profession || null,
      north_star: identity?.north_star || null,
      traits: Array.isArray(identity?.traits) ? identity.traits : [],
      key_relationships: Array.isArray(identity?.key_relationships) ? identity.key_relationships : [],
      preferences: { communication_style: null, motivation_type: null },
    },
    semantic_memory: {
      dimensions: {},
      cross_dimension_patterns: semantic?.cross_dimension_patterns || [],
      long_term_summaries: semantic?.long_term_summaries || [],
      milestone_events: semantic?.milestone_events || [],
      failure_learnings: semantic?.failure_learnings || [],
      relationship_map: semantic?.relationship_map || [],
      growth_trajectory: semantic?.growth_trajectory || { skill_delta: [] },
    },
    last_consolidated: null,
    conflict_log: conflictLog,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  // Hydrate dimensions; .gmp keys mirror PCP LIFE_DIMENSIONS.
  for (const dim of LIFE_DIMENSIONS) {
    const src = semantic?.dimensions?.[dim] || {};
    profile.semantic_memory.dimensions[dim] = {
      summary: src.summary || '',
      skills: Array.isArray(src.skills) ? src.skills : [],
      patterns: Array.isArray(src.patterns) ? src.patterns : [],
      key_traits: Array.isArray(src.key_traits) ? src.key_traits : [],
      recent_insight: src.recent_insight || null,
    };
  }

  return profile;
}

// ════════════════════════════════════════════════════════════════════
//  helpers
// ════════════════════════════════════════════════════════════════════

// ── PCP → .gmp 的取值归一 ────────────────────────────────────────────────
// 各层 schema 都是 additionalProperties:false，外加枚举 / format / 长度约束；
// 而 PCP 侧那些值是整合期的 LLM 按提示词写进去的，**没有任何强制校验**——
// 提示词说 level 是 0.0-1.0，schema 要的却是 novice|intermediate|advanced|expert。
//
// 映射层原样透传的代价不是「少一个字段」：exporter 的 assertOrWarn 对
// identity/semantic 是**抛**，一个越界值就让整份 .gmp 导出 500，用户一份数据
// 都拿不走——正好和 P1-A「可携带是信任底线」相反。生产上 expertise.level 就是
// 这么把导出打死的（凡是攒出过专长领域的账号全中，只有空档案能导出）。
//
// 所以这一层必须是**全函数**：认得出就归一，认不出就丢掉那个字段，绝不把
// schema 会拒的值往外送。新增映射字段时照此办理。
const LEARNING_STYLES = ['visual', 'verbal', 'kinesthetic'];
const REASONING_MODES = ['systematic', 'intuitive', 'mixed'];
const TONES = ['direct', 'nurturing', 'analytical'];
const IMPACTS = ['minor', 'moderate', 'major', 'life_changing'];
const EXPERTISE_LEVELS = ['novice', 'intermediate', 'advanced', 'expert'];
const BCP47 = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/;

/** 非空字符串 + 截断；拿不到就 null（调用方据此决定落不落这个字段）。 */
function text(v, max) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

/** 字符串数组：逐项归一 + 去空 + 限条数；全空返回 null。 */
function textList(v, maxLen, maxItems) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const item of v) {
    const s = text(item, maxLen);
    if (s) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out.length ? out : null;
}

/** 枚举白名单（大小写与空白无关）；不在表内一律 null。 */
function oneOf(v, allowed) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return allowed.includes(s) ? s : null;
}

/** 有限数 → [0,1]。与 clamp01 的区别：非数字返回 null 而不是 0——
 *  「没测出来」和「测出来是 0」在画像里不是一回事。 */
function num01(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : null;
}

/** schema 标了 format:date 的字段：只留 YYYY-MM-DD，解析不出就丢。 */
function calendarDate(v) {
  if (!v) return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/** schema 标了 format:date-time 的字段：解析得出才落，否则丢。 */
function isoDateTime(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** MBTI 代理码：schema 只认 ^[IE][SN][TF][JP]$（'INTJ-A' / 'intj' 都要归一）。 */
function mbtiProxy(v) {
  const s = typeof v === 'string' ? v.trim().toUpperCase().slice(0, 4) : '';
  return /^[IE][SN][TF][JP]$/.test(s) ? s : null;
}

/** BCP-47 语言标签；主标签压小写，仍不合式的丢掉（'Chinese' 这种）。 */
function langTags(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const item of v) {
    const raw = typeof item === 'string' ? item.trim() : '';
    const tag = raw.replace(/^[A-Za-z]{2,3}/, (m) => m.toLowerCase());
    if (BCP47.test(tag)) out.push(tag);
    if (out.length >= 6) break;
  }
  return out.length ? out : null;
}

/**
 * 熟练度：PCP 存 0–1 浮点（consolidation 提示词写死 `"level": 0.0-1.0`），
 * .gmp 存四档枚举。等分四档落桶；已经是枚举串的旧数据原样保留。
 */
function expertiseLevel(v) {
  const n = num01(v);
  if (n !== null) return EXPERTISE_LEVELS[Math.min(3, Math.floor(n * 4))];
  return oneOf(v, EXPERTISE_LEVELS);
}

/**
 * 反向：四档枚举 → PCP 的 0–1 浮点，取各档中点，所以
 * float → 枚举 → float → 枚举 是稳定的（0.875 → expert → 0.875 → expert）。
 * 已经是数字的（本仓自己导出后又回灌的旧包）原样 clamp。
 */
function pcpExpertiseLevel(v) {
  const n = num01(v);
  if (n !== null) return n;
  const i = EXPERTISE_LEVELS.indexOf(oneOf(v, EXPERTISE_LEVELS));
  return i < 0 ? null : (i * 2 + 1) / 8;
}

/**
 * 生活偏好 → `extra.life_preferences`：只出词表认得的那几项（pickLifePreferences），
 * 每条只留受控值、原话、时间、来源记录 id（有才写）—— 画像上那一份的形状，不多带键。
 * 一项都没有就返回 null。
 */
function gmpLifePreferences(preferences) {
  const entryOut = (e, value) => {
    const quote = text(e.quote, 120);
    const at = isoDateTime(e.at);
    const sourceRecordId = text(e.source_record_id, 100);
    return {
      value,
      ...(quote ? { quote } : {}),
      ...(at ? { at } : {}),
      ...(sourceRecordId ? { source_record_id: sourceRecordId } : {}),
    };
  };
  const out = {};
  for (const [k, v] of Object.entries(pickLifePreferences(preferences))) {
    out[k] = k === 'never' ? v.map(e => entryOut(e, text(e.value, 60))) : entryOut(v, v.value);
  }
  return Object.keys(out).length ? out : null;
}

function sanitizeBig5(big5) {
  const out = {};
  for (const k of ['O', 'C', 'E', 'A', 'N']) {
    const v = big5?.[k];
    if (typeof v === 'number' && v >= 0 && v <= 1) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

function clamp01(v) {
  // Number.isFinite 而非 typeof：NaN/±Infinity 也是 'number'，透出去会被 schema
  // 拒掉，episode 层的表现就是「这条静默丢了」。
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export default {
  pcpProfileToGmpIdentity,
  pcpProfileToGmpSemantic,
  pcpEpisodeToGmpEpisode,
  gmpToPcpProfile,
};
