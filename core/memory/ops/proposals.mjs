// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 外来的提议落成待确认（世界开发方案 G13：提议图鉴卡、写回基础事实，都走待确认；按回执号查状态）。
 * 纯函数：候选怎么拼、正文按账号语言写成一句、回执怎么从候选行对出来。真引擎（./added.mjs）与假实现（../contract/fake.mjs）共用。
 * 基础事实的取值归一不在这里（归 src 引擎的 mergeBasics，真引擎调它；假实现只收已经归一好的值）。
 */

/** 谁能提：Gedo 世界的回程口、外部 AI（MCP）、熟人 Gedo（A2A）。来源决定待确认里落哪一组（world / agent）。 */
export const PROPOSAL_ORIGINS = Object.freeze(['world', 'mcp', 'a2a']);
/** 图鉴卡的种类（与 src/memory/entity-registry ENTITY_TYPES 相同）。 */
export const PROPOSAL_ENTITY_TYPES = Object.freeze(['person', 'pet', 'object', 'place', 'event', 'org', 'other']);
/** 外来能提的时期种类：住处、学校、工作、阶段。伴侣和同住两种不收（它们属「关系和婚育」，等 G15 那道闸）。 */
export const PROPOSAL_PERIOD_KINDS = Object.freeze(['residence', 'school', 'work', 'stage']);
/** 回执的状态。 */
export const RECEIPT_STATUSES = Object.freeze(['pending', 'confirmed', 'rejected', 'withdrawn', 'expired', 'undone']);

const L = {
  zh: {
    fix: '更正', year: '年份', month: '时间', place: '地点', was: (v) => `（原来 ${v}）`,
    period: '经历', kinds: { residence: '住在', school: '就读', work: '工作', stage: '阶段' }, form: '用工形式', forms: { regular: '正式员工', fixed_term: '固定期限合同', dispatch: '劳务派遣', self_employed: '自雇' }, to: '至', now: '至今',
    basics: '基础事实', card: (n) => `建议为「${n}」建一张图鉴卡`, sep: '：', list: '、',
    fields: { birth: '出生', birthplace: '出生地', hometown: '长大的地方', call_me: '称呼', family: '家里有谁', gender: '性别', marital: '婚姻状况', siblings: '兄弟姐妹', parents_city: '父母住在' },
    gender: { female: '女', male: '男', nonbinary: '非二元', undisclosed: '不透露' },
    marital: { single: '单身', partnered: '恋爱中', married: '已婚', divorced: '离婚', widowed: '丧偶' },
  },
  en: {
    fix: 'Correction', year: 'Year', month: 'Date', place: 'Place', was: (v) => ` (was ${v})`,
    period: 'Timeline', kinds: { residence: 'Lived in', school: 'Studied at', work: 'Worked at', stage: 'Stage' }, form: 'Employment type', forms: { regular: 'Permanent', fixed_term: 'Fixed-term', dispatch: 'Agency', self_employed: 'Self-employed' }, to: 'to', now: 'now',
    basics: 'Basic facts', card: (n) => `Suggest a card for "${n}"`, sep: ': ', list: ', ',
    fields: { birth: 'Born', birthplace: 'Birthplace', hometown: 'Grew up in', call_me: 'Call me', family: 'Family', gender: 'Gender', marital: 'Marital status', siblings: 'Siblings', parents_city: 'Parents live in' },
    gender: { female: 'Female', male: 'Male', nonbinary: 'Non-binary', undisclosed: 'Prefer not to say' },
    marital: { single: 'Single', partnered: 'In a relationship', married: 'Married', divorced: 'Divorced', widowed: 'Widowed' },
  },
  ja: {
    fix: '訂正', year: '年', month: '時期', place: '場所', was: (v) => `（元は ${v}）`,
    period: '経歴', kinds: { residence: '住んでいた', school: '在学', work: '勤務', stage: '段階' }, form: '雇用形態', forms: { regular: '正社員', fixed_term: '有期契約', dispatch: '派遣', self_employed: '自営' }, to: '〜', now: '現在',
    basics: '基本情報', card: (n) => `「${n}」のカードを作る提案`, sep: '：', list: '、',
    fields: { birth: '生まれ', birthplace: '出生地', hometown: '育った場所', call_me: '呼び方', family: '家族', gender: '性別', marital: '婚姻状況', siblings: 'きょうだい', parents_city: '両親の住まい' },
    gender: { female: '女性', male: '男性', nonbinary: 'ノンバイナリー', undisclosed: '答えない' },
    marital: { single: '独身', partnered: '交際中', married: '既婚', divorced: '離婚', widowed: '死別' },
  },
};

export function langKey(language) {
  const l = String(language || '').toLowerCase();
  if (l.startsWith('zh')) return 'zh';
  if (l.startsWith('ja')) return 'ja';
  return 'en';
}

/** 一项基础事实的值写成给人看的几个字。 */
export function basicsValueText(field, value, lang = 'zh') {
  const t = L[langKey(lang)] || L.zh;
  if (value == null) return '';
  if (field === 'birth') return String(value.value ?? value ?? '');
  if (field === 'birthplace' || field === 'hometown' || field === 'parents_city') return String(value.name ?? '');
  if (field === 'family' || field === 'siblings') {
    return (Array.isArray(value) ? value : []).map((m) => (m?.relation ? `${m.name}（${m.relation}）` : String(m?.name ?? ''))).filter(Boolean).join(t.list);
  }
  if (field === 'gender') return t.gender[value] ?? String(value);
  if (field === 'marital') return t.marital[value] ?? String(value);
  return String(value);
}

/** 写回基础事实的那条候选（payload.value 是已经归一好的值）。 */
export function basicsCandidate({ field, value, origin = 'world', ref = null, lang = 'zh' }) {
  const t = L[langKey(lang)] || L.zh;
  return {
    kind: 'basics_suggest',
    status: 'pending',
    source: PROPOSAL_ORIGINS.includes(origin) ? origin : 'world',
    confidence: 0.9,
    importance: 'normal',
    payload: {
      field,
      value,
      content: `${t.basics} · ${t.fields[field] ?? field}${t.sep}${basicsValueText(field, value, lang)}`,
      ...(ref ? { ref: String(ref).slice(0, 80) } : {}),
    },
  };
}

/** 一段时期写成给人看的一句：「住在 · 新加坡 · 2015 至今」；只补用工形式的写「用工形式：固定期限合同（工作 · X）」。 */
export function periodText(period, { formOnly = false, lang = 'zh' } = {}) {
  const t = L[langKey(lang)] || L.zh;
  const kind = t.kinds[period.kind] ?? period.kind;
  if (formOnly) return `${t.period} · ${t.form}${t.sep}${t.forms[period.employment_form] ?? period.employment_form}（${kind} · ${period.label}）`;
  const span = `${period.start?.value ?? ''} ${period.end?.value ? `${t.to} ${period.end.value}` : t.now}`.trim();
  const form = period.employment_form ? ` · ${t.forms[period.employment_form] ?? period.employment_form}` : '';
  return `${t.period} · ${kind}${t.sep}${period.label} · ${span}${form}`;
}

/** 提议一段时期的那条候选（payload.period 是已经归一好的；target_id 有值＝给已有的那一段补一格）。 */
export function periodCandidate({ period, targetId = null, origin = 'world', ref = null, lang = 'zh' }) {
  return {
    kind: 'period_suggest',
    status: 'pending',
    source: PROPOSAL_ORIGINS.includes(origin) ? origin : 'world',
    confidence: 0.9,
    importance: 'normal',
    payload: {
      period,
      ...(targetId ? { target_id: String(targetId) } : {}),
      content: periodText(period, { formOnly: Boolean(targetId), lang }),
      ...(ref ? { ref: String(ref).slice(0, 80) } : {}),
    },
  };
}

/**
 * 改一条已有情节的时间或地点（世界开发方案 §4.5「给记忆车道的需求」，11-27）。时间给到年，或给到月（12-22：
 * 整理时推出来的多半是今年的事，错的是月份，只改得了年就改不对）；地点给到城或街区。
 * 年份：四位、1900 到今年；到月的 YYYY-MM、不晚于这个月。不是就抛（调用方转成 invalid）。回 'YYYY' 或 'YYYY-MM'。
 */
export function correctionYear(eventTime, nowYear = new Date().getUTCFullYear(), nowMonth = new Date().toISOString().slice(0, 7)) {
  if (!eventTime || typeof eventTime !== 'object') throw new Error('event_time must be { value: YYYY, precision: year } or { value: YYYY-MM, precision: month }');
  const y = String(eventTime.value ?? '').trim();
  const month = /^\d{4}-(?:0[1-9]|1[0-2])$/.test(y) && (eventTime.precision == null || eventTime.precision === 'month');
  if (month) { if (Number(y.slice(0, 4)) < 1900 || y > nowMonth) throw new Error('month out of range'); return y; }
  if (!/^\d{4}$/.test(y) || (eventTime.precision != null && eventTime.precision !== 'year')) throw new Error('event_time must be { value: YYYY, precision: year } or { value: YYYY-MM, precision: month }');
  if (Number(y) < 1900 || Number(y) > nowYear) throw new Error('year out of range');
  return y;
}
/** 情节现在的地点（人生节点上的优先，没有看地点标注）。 */
export const episodePlace = (ep) => (ep?.life_event?.place && typeof ep.life_event.place === 'object' ? ep.life_event.place : ep?.place && typeof ep.place === 'object' ? ep.place : null);
const lc = (v) => String(v ?? '').trim().toLowerCase();
const samePlace = (a, b) => Boolean(a && b) && ((a.city && b.city && lc(a.city) === lc(b.city)) || (!a.city && !b.city && lc(a.name) === lc(b.name) && (a.country ?? null) === (b.country ?? null)));
/**
 * 要改的那几样（和现在一样的那一样不算；比到你给的那一档）：{ event_time?: { value, precision: 'year' | 'month' }, place?: { name, city, country, entity_id: null } }。
 * place 是已经归一好的（真引擎按记忆认城的那一套，假实现照收）。空对象＝都一样（already）。
 */
export function correctionChange(ep, { year = null, place = null } = {}) {
  const out = {};
  if (year && String(ep?.event_time?.value ?? '').slice(0, year.length) !== year) out.event_time = { value: year, precision: year.length > 4 ? 'month' : 'year' };
  if (place && !samePlace(episodePlace(ep), place)) out.place = place;
  return out;
}
/** 判「同一条提议已在等你」：同一条情节、同样的改法。 */
export const correctionKey = (episodeId, change) => JSON.stringify([String(episodeId ?? ''), change?.event_time?.value ?? null, lc(change?.place?.city ?? change?.place?.name) || null]);
/** 那条记录的头几个字（待确认里认得出是哪一条）。 */
export function correctionExcerpt(text, max = 24) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}
/**
 * 提议改一条情节的候选：「更正 · 年份：2014（原来 2015）· 那条记录的头几个字」。payload 带情节 id 与要改的值；
 * 改之前的值收下那一刻再存（inbox 收下时写 payload.prev，撤销照它还原）。
 */
export function correctionCandidate({ episodeId, change, prev = {}, excerpt = '', origin = 'world', ref = null, lang = 'zh' }) {
  const t = L[langKey(lang)] || L.zh;
  const parts = [];
  if (change.event_time) {
    const was = prev.event_time?.value ? String(prev.event_time.value).slice(0, change.event_time.value.length) : null;
    parts.push(`${change.event_time.value.length > 4 ? t.month : t.year}${t.sep}${change.event_time.value}${was ? t.was(was) : ''}`);
  }
  if (change.place) {
    const was = prev.place?.name || prev.place?.city || null;
    parts.push(`${t.place}${t.sep}${change.place.name || change.place.city}${was ? t.was(was) : ''}`);
  }
  return {
    kind: 'event_correction_suggest',
    status: 'pending',
    source: PROPOSAL_ORIGINS.includes(origin) ? origin : 'world',
    confidence: 0.9,
    importance: 'normal',
    payload: {
      episode_id: String(episodeId),
      ...(change.event_time ? { event_time: change.event_time } : {}),
      ...(change.place ? { place: change.place } : {}),
      content: `${t.fix} · ${parts.join(' · ')}${excerpt ? ` · ${excerpt}` : ''}`,
      ...(ref ? { ref: String(ref).slice(0, 80) } : {}),
    },
  };
}

/** 两段时期是不是同一段（判「已经有了」「同一条提议已经在等你」）：同种类、同一年起、同名（不分大小写）。 */
export function samePeriod(a, b) {
  return Boolean(a && b) && a.kind === b.kind && String(a.start?.value ?? '').slice(0, 4) === String(b.start?.value ?? '').slice(0, 4)
    && String(a.label ?? '').trim().toLowerCase() === String(b.label ?? '').trim().toLowerCase();
}

/** 提议一张图鉴卡的那条候选（收下走既有的 entity_suggest：建卡，关系一并写上）。 */
export function entityCandidate({ name, entity_type = 'person', relation = null, origin = 'world', ref = null, lang = 'zh' }) {
  const t = L[langKey(lang)] || L.zh;
  return {
    kind: 'entity_suggest',
    status: 'pending',
    source: PROPOSAL_ORIGINS.includes(origin) ? origin : 'world',
    confidence: 0.9,
    importance: 'normal',
    payload: {
      name,
      entity_type: PROPOSAL_ENTITY_TYPES.includes(entity_type) ? entity_type : 'person',
      ...(relation ? { relation: String(relation).slice(0, 40) } : {}),
      content: t.card(name),
      ...(ref ? { ref: String(ref).slice(0, 80) } : {}),
    },
  };
}

// ── 决定（MEMORY_LIFE_REDESIGN_2026-11 §3.7，11-26）──────────────────────────────────────────────────
const DECISION_DIMS = Object.freeze(['health', 'career', 'family', 'finance', 'growth', 'social', 'hobby', 'self_realization']);
const DECISION_LEAD_KINDS = Object.freeze(['episode', 'period', 'goal']);
const DECISION_WORD = Object.freeze({ zh: '决定', en: 'Decision', ja: '決めたこと' });

/** 外来提议的一条决定 → 归一好的形状（与引擎 memory-file.service 的 normalizeDecision 同一套规矩；chosen 必填，不合规矩抛错）。 */
export function decisionFromProposal(input = {}) {
  const text = (v, max) => String(v ?? '').trim().slice(0, max);
  const chosen = text(input.chosen, 160);
  if (!chosen) throw new Error('chosen is required');
  const t = typeof input.decided_at === 'string' ? { value: input.decided_at } : input.decided_at;
  const decided = t && typeof t.value === 'string' && /^\d{4}/.test(t.value.trim()) ? { value: t.value.trim().slice(0, 20), precision: t.precision ?? null } : null;
  const seen = new Set();
  return {
    question: text(input.question, 120),
    chosen,
    alternatives: [...new Set((Array.isArray(input.alternatives) ? input.alternatives : []).map((x) => text(x, 80)).filter(Boolean))].filter((x) => x !== chosen).slice(0, 5),
    decided_at: decided,
    dimensions: [...new Set((Array.isArray(input.dimensions) ? input.dimensions : []).filter((d) => DECISION_DIMS.includes(d)))],
    leads_to: (Array.isArray(input.leads_to) ? input.leads_to : [])
      .filter((x) => x && DECISION_LEAD_KINDS.includes(x.kind) && x.id)
      .map((x) => ({ kind: x.kind, id: String(x.id).slice(0, 80) }))
      .filter((x) => { const k = `${x.kind}:${x.id}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, 10),
    episode_ids: [],
  };
}

/** 两条决定是不是同一件（判「已经有了」「同一条提议已在等你」）：选了什么一样（不分大小写），定下的年份一样或都没有。 */
export function sameDecision(a, b) {
  return Boolean(a && b) && String(a.chosen ?? '').trim().toLowerCase() === String(b.chosen ?? '').trim().toLowerCase()
    && String(a.decided_at?.value ?? '').slice(0, 4) === String(b.decided_at?.value ?? '').slice(0, 4);
}

/** 提议一条决定的那条候选（payload.decision 是归一好的）。 */
export function decisionCandidate({ decision, origin = 'world', ref = null, lang = 'zh' }) {
  const word = DECISION_WORD[langKey(lang)] || DECISION_WORD.zh;
  return {
    kind: 'decision_suggest',
    status: 'pending',
    source: PROPOSAL_ORIGINS.includes(origin) ? origin : 'world',
    confidence: 0.9,
    importance: 'normal',
    payload: {
      decision: { ...decision, source: 'world' },
      content: `${word} · ${decision.question ? `${decision.question}：` : ''}${decision.chosen}`,
      ...(ref ? { ref: String(ref).slice(0, 80) } : {}),
    },
  };
}

/** 同一个值的比较键（判「已经是这个值了」「同一条提议已经在等你」）。 */
export function valueKey(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return JSON.stringify(v.map((m) => [String(m?.name ?? '').toLowerCase(), String(m?.relation ?? '')]));
  if (typeof v === 'object') return JSON.stringify([String(v.value ?? v.name ?? '').toLowerCase(), v.precision ?? null]);
  return String(v).toLowerCase();
}

/** 候选行 → 回执（只给状态与落成了哪一条，不给正文）。不是外来提议的那几类不认。 */
export function receiptOf(capture) {
  // task：只认 Gedo World 今天的家提议的待办（12-02，inbox.propose 的 kind task、来源 world）；对话里抽出来的、别的 AI 提来的待办候选照旧不给回执
  if (!capture) return null;
  if (capture.kind === 'task' ? capture.source !== 'world' : !['basics_suggest', 'entity_suggest', 'period_suggest', 'decision_suggest', 'event_correction_suggest', 'memory'].includes(capture.kind || 'memory')) return null;
  const raw = capture.status;
  const status = raw === 'pending' || raw === 'provisional' ? 'pending'
    : raw === 'confirmed' || raw === 'saved' ? 'confirmed'
      : raw === 'rejected' ? (/withdraw/.test(String(capture.rejected_reason || '')) ? 'withdrawn' : 'rejected')
        : RECEIPT_STATUSES.includes(raw) ? raw : 'pending';
  const p = capture.payload || {};
  const result = {};
  if (capture.kind === 'basics_suggest' && p.field) result.field = p.field;
  if (capture.kind === 'entity_suggest' && p.entity_id && status === 'confirmed') result.entity_id = p.entity_id;
  if (capture.kind === 'period_suggest' && p.period_id && status === 'confirmed') result.period_id = p.period_id;
  if (capture.kind === 'decision_suggest' && p.decision_id && status === 'confirmed') result.decision_id = p.decision_id;
  if (capture.kind === 'event_correction_suggest' && p.episode_id) result.episode_id = p.episode_id;
  if ((capture.kind || 'memory') === 'memory' && capture.episode_id && status === 'confirmed') result.episode_id = capture.episode_id;
  if (capture.kind === 'task' && capture.task_id && status === 'confirmed') result.task_id = capture.task_id;
  return {
    receipt_id: capture.id,
    kind: capture.kind || 'memory',
    status,
    created_at: capture.created_at ?? null,
    decided_at: capture.decided_at ?? null,
    ...(p.ref ? { ref: p.ref } : {}),
    result,
  };
}
