// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 分级存储的纯判据（记忆模块优化方案 2026-10 §4.3）：显著度、层、写入路由。零依赖叶子模块
 * （与 capture-band.mjs 同一个理由：MCP / 收件箱 / 夜间整理 / 评测都要判「这条落哪一层」，
 * 判据只能有一份）。
 *
 * ## 为什么要有层
 *
 * 此前 `_postProcessTurn` 的做法是「抽取—丢弃」：置信 < 0.6 或重要度 low 直接 `continue`，normal 进待确认、
 * 14 天不点就消失。试跑里碎片臂 19 道错题有 16 道是「事实没进碎片」。层把「记不记」改成「存到哪一层、
 * 谁看得见、何时拿出来」：
 *   core    常驻：身份级、经久、用户亲笔 / 确认过或命中槽位——进常驻块与 wake_up
 *   active  活跃：缺省；按意图进 L4 检索与注入
 *   cold    冷藏：低分 / 低置信 / 模型漏给置信——只在明确查询（lookup / factual / 工具）时拿出来
 * 层是**系统投影**（可重算、可直写），status / authority 仍是信任轴：normal 档 = status provisional + tier active。
 *
 * ## 显著度（写入时算一次，夜间重算）
 *
 *   salience = clamp01( imp · confEff · authW · durW · specW · (0.7 + 0.3·recency) + min(.15, .05·ln(1 + usage + 2·cited)) )
 *
 *   imp      impact_score，缺省按四档映射 core .9 / high .75 / normal .5 / low .3
 *   confEff  模型漏给置信（confidence_explicit === false）时按 min(conf, .5) 算——兜底值不是模型的判断
 *   authW    user_authored 1 / user_confirmed 1 / auto_saved .85 / external .7 / provisional .6
 *   durW     permanent 1 / decade .95 / year .85 / month .6 / week .4（缺省 year）
 *   specW    带数字 +.15、带人名 +.10、带日期 +.10，封顶 1.35——具体的事比概括的事值钱
 *   recency  按 decay_class 的半衰期衰减（permanent 不衰减）
 *
 * 阈值全部 env 可调；**不对着任何基准调**。
 */

export const IMPACT_BY_IMPORTANCE = Object.freeze({ core: 0.9, high: 0.75, normal: 0.5, low: 0.3 });
const AUTHORITY_WEIGHT = Object.freeze({ user_authored: 1, user_confirmed: 1, auto_saved: 0.85, external: 0.7, provisional: 0.6 });
const DURABILITY_WEIGHT = Object.freeze({ permanent: 1, decade: 0.95, year: 0.85, month: 0.6, week: 0.4 });
const HALF_LIFE_DAYS = Object.freeze({ permanent: Infinity, decade: 3650, year: 365, month: 60, week: 14 });
const DAY_MS = 24 * 60 * 60 * 1000;

const envOn = (v) => ['on', '1', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());
function envNumber(env, key, dflt) {
  const n = Number(env?.[key]);
  return Number.isFinite(n) ? n : dflt;
}

/** `MEMORY_TIERED_WRITE=on`：写入侧按路由表分层；**缺省关**＝ `_postProcessTurn` 逐字节照旧（只多计数）。 */
export function tieredWriteEnabled(env = process.env) {
  return envOn(env.MEMORY_TIERED_WRITE);
}

// ── 读侧（§4.4，M4）────────────────────────────────────────────────────────────

export const COLD_READ_MODES = Object.freeze(['lookup', 'always', 'off']);

/**
 * `MEMORY_COLD_READ`：冷藏层什么时候进自己的 AI 的候选。lookup（缺省）＝问句在「查东西」（lookup / factual 意图）
 * 或调用方点名 includeCold 时；always ＝一直；off ＝从不。缺 tier 字段的旧行读作 active，所以没开分级存储写入时
 * 三档结果一样。MCP 与分身无论哪档都看不到冷层（M0 的无条件排除）。
 */
export function coldReadMode(env = process.env) {
  const v = String(env?.MEMORY_COLD_READ ?? '').trim().toLowerCase();
  return COLD_READ_MODES.includes(v) ? v : 'lookup';
}

/** 这一轮（按意图）冷藏层能不能进候选。 */
export function coldReadableFor(intent, { includeCold = false, env = process.env } = {}) {
  const mode = coldReadMode(env);
  if (mode === 'off') return false;
  if (mode === 'always') return true;
  return includeCold || intent === 'lookup' || intent === 'factual';
}

/** 注入里冷藏层最多几条（查东西时也只是「可能相关的未确认件」，不该挤掉活跃层）。 */
export const COLD_MAX_IN_CONTEXT = 2;

/** `MEMORY_CORE_TIER_BLOCK=on`：常驻块——tier core 的碎片按显著度取前几条，不受意图门控（闲聊也给）；缺省关。 */
export function coreBlockEnabled(env = process.env) {
  return envOn(env?.MEMORY_CORE_TIER_BLOCK);
}

/** `MEMORY_INJECT_QUOTE=on`：注入行带「原话：…」（只给带数字 / 日期、且原话与正文不同的）；缺省关。 */
export function injectQuoteEnabled(env = process.env) {
  return envOn(env?.MEMORY_INJECT_QUOTE);
}

/** `MEMORY_RANK_SALIENCE_W`：TSS 上加 ε·salience；缺省 0＝名次逐字节照旧。钳在 [0, 0.5]。 */
export function salienceRankWeight(env = process.env) {
  return Math.max(0, Math.min(0.5, envNumber(env, 'MEMORY_RANK_SALIENCE_W', 0)));
}

/** 注入用的原话：整理器照抄的那句（content_struct.quote），只在它带数字 / 日期、且与正文不同时给，≤ 80 字。 */
export function quoteForInjection(ep) {
  const cs = ep?.content_struct;
  const quote = typeof cs?.quote === 'string' ? cs.quote.trim() : '';
  if (!quote) return '';
  const spec = cs.specificity || {};
  if (!spec.has_number && !spec.has_date) return '';
  const norm = (t) => String(t || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  if (norm(quote) === norm(ep.content_raw)) return '';
  return quote.slice(0, 80);
}

/** 阈值。coreMin / coldMax 是显著度门槛；coldPerDay 是每人每天冷层写入上限（超出只计数）。 */
export function tierThresholds(env = process.env) {
  return {
    coreMin: envNumber(env, 'MEMORY_TIER_CORE_MIN', 0.6),
    coldMax: envNumber(env, 'MEMORY_TIER_COLD_MAX', 0.25),
    coldPerDay: Math.max(0, Math.floor(envNumber(env, 'MEMORY_COLD_MAX_PER_DAY', 40))),
  };
}

const NUMBER_RE = /\d/;
// 年月日 / 月日 / 中文日期 / 英文月名——只判「有没有」，解析交给 event-time.mjs
const DATE_RE = /\b\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\b|\b\d{1,2}[-/]\d{1,2}\b|\d{1,2}月\d{1,2}日|\d{4}年|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/i;

/**
 * 特异性：正文（含原话）里有没有数字 / 日期；人名由调用方给（图鉴匹配到的实体或抽取器点名的 entity_names）。
 * @param {string} text
 * @param {{ entityNames?: string[] }} [opts]
 */
export function specificityOf(text, { entityNames = [] } = {}) {
  const t = String(text || '');
  return {
    has_number: NUMBER_RE.test(t),
    has_date: DATE_RE.test(t),
    has_name: Array.isArray(entityNames) && entityNames.some((n) => String(n || '').trim().length > 0),
  };
}

function clamp01(v) {
  return Math.max(0, Math.min(1, Number(v) || 0));
}

/**
 * 显著度。接受碎片行（下划线字段）或抽取件（驼峰也认），缺的字段按缺省。
 * @param {object} ep
 * @param {{ now?: Date }} [opts]
 */
export function salienceOf(ep, { now = new Date() } = {}) {
  const importance = ep.importance;
  const imp = typeof ep.impact_score === 'number' ? clamp01(ep.impact_score)
    : (IMPACT_BY_IMPORTANCE[importance] ?? 0.5);
  const conf = typeof ep.confidence === 'number' ? clamp01(ep.confidence) : 1;
  const confEff = ep.confidence_explicit === false ? Math.min(conf, 0.5) : conf;
  const authW = AUTHORITY_WEIGHT[ep.authority] ?? 0.85;
  const durW = DURABILITY_WEIGHT[ep.decay_class] ?? DURABILITY_WEIGHT.year;
  const spec = ep.content_struct?.specificity || ep.specificity || {};
  const specW = Math.min(1.35, 1 + 0.15 * (spec.has_number ? 1 : 0) + 0.10 * (spec.has_name ? 1 : 0) + 0.10 * (spec.has_date ? 1 : 0));
  const halfLife = HALF_LIFE_DAYS[ep.decay_class] ?? HALF_LIFE_DAYS.year;
  let recency = 1;
  if (Number.isFinite(halfLife)) {
    const anchor = Date.parse(ep.last_accessed_at || ep.created_at || '') || now.getTime();
    const idleDays = Math.max(0, (now.getTime() - anchor) / DAY_MS);
    recency = Math.exp(-Math.LN2 * idleDays / halfLife);
  }
  const usage = Math.max(0, Number(ep.usage_count) || 0);
  const cited = Math.max(0, Number(ep.cited_count) || 0);
  const use = Math.min(0.15, 0.05 * Math.log(1 + usage + 2 * cited));
  return clamp01(imp * confEff * authW * durW * specW * (0.7 + 0.3 * recency) + use);
}

const USER_AUTHORITIES = new Set(['user_authored', 'user_confirmed']);

/**
 * 层判定。
 *   cold   模型漏给置信、置信 < 0.6、重要度 low、显著度 < coldMax——**用户亲笔 / 确认过的永不 cold**
 *   core   显著度 ≥ coreMin ∧ 经久（permanent）∧ 身份 / 语义层（没给 layer 的按可能是算）∧
 *          （用户亲笔 / 确认过 ∨ 命中槽位 ∨ 重要度 ≥ .8 且显式置信 ≥ .8）
 *   active 其余
 * @param {object} ep  碎片行或抽取件；可带 salience（没有就现算）
 * @param {{ thresholds?: object, layer?: string|null, slotHit?: boolean, now?: Date }} [opts]
 */
export function tierOf(ep, { thresholds = tierThresholds(), layer = null, slotHit = false, now = new Date() } = {}) {
  const salience = typeof ep.salience === 'number' ? clamp01(ep.salience) : salienceOf(ep, { now });
  const userMade = USER_AUTHORITIES.has(ep.authority);
  const conf = typeof ep.confidence === 'number' ? ep.confidence : 1;
  const explicit = ep.confidence_explicit !== false;
  if (!userMade) {
    if (!explicit || conf < 0.6 || ep.importance === 'low' || salience < thresholds.coldMax) return 'cold';
  }
  const imp = typeof ep.impact_score === 'number' ? ep.impact_score : (IMPACT_BY_IMPORTANCE[ep.importance] ?? 0.5);
  const identityLike = layer == null || layer === 'identity' || layer === 'semantic';
  if (salience >= thresholds.coreMin && ep.decay_class === 'permanent' && identityLike
    && (userMade || slotHit || (imp >= 0.8 && explicit && conf >= 0.8))) return 'core';
  return 'active';
}

/**
 * 写入路由（替换 `_postProcessTurn` 的每个 `continue`）。只判不写；调用方按返回值落库。
 *
 * @param {object} unit  抽取件：{ kind, importance, confidence, confidence_explicit, intent, title? }
 * @param {{ slotHit?: boolean, hasConflict?: boolean }} [ctx]
 * @returns {{ target: 'saved'|'pending'|'provisional'|'legacy', tier: 'core'|'active'|'cold'|null, inbox: boolean, reason: string }}
 *   target  saved       直落（可撤销），与今天的 core / high 直落同一条路
 *           pending     进待确认（值得问的）
 *           provisional 以未确认态落库：tier 决定活跃还是冷藏，不进收件箱
 *           legacy      按改动前的代码路径走（entity_fact / todo 的正常档不动）
 */
export function decideRoute(unit, { slotHit = false, hasConflict = false } = {}) {
  const kind = unit.kind || 'memory';
  const conf = typeof unit.confidence === 'number' ? unit.confidence : 0.5;
  const explicit = unit.confidence_explicit === true;
  const importance = unit.importance || 'normal';

  if (kind === 'entity_fact') {
    if (conf < 0.6) return { target: 'provisional', tier: 'cold', inbox: false, reason: explicit ? 'low_confidence' : 'no_confidence' };
    return { target: 'legacy', tier: null, inbox: false, reason: 'legacy' };
  }
  if (kind === 'todo' || kind === 'task') {
    if (conf < 0.5) return { target: 'provisional', tier: 'cold', inbox: false, reason: explicit ? 'low_confidence' : 'no_confidence' };
    return { target: 'legacy', tier: null, inbox: true, reason: 'legacy' };
  }

  // memory
  if (unit.intent === 'correction') return { target: 'pending', tier: null, inbox: true, reason: 'correction' };
  if (hasConflict) return { target: 'pending', tier: null, inbox: true, reason: 'value_conflict' };
  const highValue = importance === 'core' || importance === 'high' || slotHit;
  if (highValue) {
    if (explicit && conf >= 0.8) return { target: 'saved', tier: null, inbox: false, reason: 'high_value' };
    // 高价值但没把握：值得问。此前这一档是直落——模型的一次判断独自决定一条常驻事实，没人看过。
    return { target: 'pending', tier: null, inbox: true, reason: explicit ? 'uncertain_high_value' : 'high_value_no_confidence' };
  }
  if (importance === 'normal' && explicit && conf >= 0.6) return { target: 'provisional', tier: 'active', inbox: false, reason: 'normal' };
  return {
    target: 'provisional', tier: 'cold', inbox: false,
    reason: !explicit ? 'no_confidence' : (conf < 0.6 ? 'low_confidence' : 'low_importance'),
  };
}

export default {
  IMPACT_BY_IMPORTANCE, tieredWriteEnabled, tierThresholds, specificityOf, salienceOf, tierOf, decideRoute,
  COLD_READ_MODES, coldReadMode, coldReadableFor, COLD_MAX_IN_CONTEXT, coreBlockEnabled, injectQuoteEnabled,
  salienceRankWeight, quoteForInjection,
};
