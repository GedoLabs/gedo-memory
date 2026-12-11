// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 整理器 v2 的纯规则（记忆模块优化方案 2026-10 §4.1，M2；开关 `MEMORY_ORGANIZER`，缺省关）。
 *
 * 抽取提示的任务定义从「判断是否包含值得长期记忆的信息」改成「整理全部、归层、打分，取舍由服务端做」。
 * 模型多给四个字段，这里负责把它们钳成服务端认得的值：
 *   layer        identity / semantic / episodic / state / ephemeral —— 归层。给错或没给按 kind / type / intent 推。
 *   durability   permanent / year / month / week（也认 decade）—— 写进碎片的 decay_class，显著度衰减与半衰期用它。
 *   record_hint  { kind, title } —— 这条若同时该是一条记录（数值句），指向 P12 草稿的配对提示（M3 互链用）；
 *                kind 不在 RECORD_KINDS 里的当没给。
 *   evidence_span 单轮也必填（此前只有复盘要）：照抄的原话。服务端核它真是原文的子串，不是就当没给——
 *                模型「润色过的原话」比没有原话更糟：它会顶着「原话」的名字进证据。
 * 外加两条兜底：原话里有数字 / 日期而改写后的 content 里没有 → content 换成原话（试跑里「改写丢数字」那 2 道）；
 * 英文正文丢了原话里的专名（「MoMA」被写成「an art museum」，开发集）→ 同样换成原话。中日文正文不做专名兜底：
 * 原话多半是另一种语言，换过去会把这条记忆的语言换掉，专名靠提示词守。
 *
 * 零 LLM、零 I/O；extract.service 的 normalizeExtraction 在开关开着时调它们，关着时输出形状逐字节不变。
 */

import { RECORD_KINDS } from '../records/types.mjs';

const envOn = (v) => ['on', '1', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());

/** `MEMORY_ORGANIZER=on`：抽取 / 复盘提示换 v2、严格 schema 换 v2、normalize 多四个字段；缺省关。 */
export function organizerEnabled(env = process.env) {
  return envOn(env.MEMORY_ORGANIZER);
}

/**
 * 抽取 v2（MEMORY_LIFE_REDESIGN_2026-11 §4.1，`MEMORY_EXTRACT_V2=on`）：每条记忆多给性质、主语、地点，事件时间八档精度 + 终点，
 * 一条只说一件事。缺省关：关着时提示与严格 schema 逐字节照旧（缓存前缀、结构化输出都不动），等评测过了再开。
 */
export function extractV2Enabled(env = process.env) {
  return envOn(env.MEMORY_EXTRACT_V2);
}

export const LAYERS = Object.freeze(['identity', 'semantic', 'episodic', 'state', 'ephemeral']);
export const DURABILITIES = Object.freeze(['permanent', 'decade', 'year', 'month', 'week']);

const LAYER_BY_TYPE = Object.freeze({
  personal_trait: 'identity',
  key_event: 'episodic', milestone: 'episodic', relationship_event: 'episodic',
  decision: 'semantic', failure_learning: 'semantic', important_info: 'semantic',
  date_reminder: 'state',
});

/** 模型没给 / 给错 layer 时按 kind / type / intent 推：待办与悬着的事是 state，图鉴事实是 semantic。 */
export function inferLayer({ kind, type, intent } = {}) {
  if (kind === 'todo') return 'state';
  if (kind === 'entity_fact') return 'semantic';
  if (intent === 'open_loop') return 'state';
  return LAYER_BY_TYPE[type] || 'semantic';
}

export function normalizeLayer(v, fallback) {
  return LAYERS.includes(v) ? v : fallback;
}

const DURABILITY_BY_LAYER = Object.freeze({ identity: 'permanent', semantic: 'year', episodic: 'year', state: 'week', ephemeral: 'week' });

/** 没给 durability 时按层给缺省：身份级永久，事实与经历一年，悬着的事一周。 */
export function defaultDurability(layer) {
  return DURABILITY_BY_LAYER[layer] || 'year';
}

export function normalizeDurability(v, layer) {
  return DURABILITIES.includes(v) ? v : defaultDurability(layer);
}

/** record_hint：kind 必须是内置记录类型，title 非空；否则 null（"" / {} / 乱填都算没给）。 */
export function normalizeRecordHint(v) {
  if (!v || typeof v !== 'object') return null;
  const kind = String(v.kind || '').trim();
  const title = String(v.title || '').trim().slice(0, 120);
  if (!kind || !Object.prototype.hasOwnProperty.call(RECORD_KINDS, kind)) return null;
  if (!title) return null;
  return { kind, title };
}

/** 比对用的归一：NFKC（全角 / 半角、兼容字）、小写、空白折一个。只用于「是不是子串」，不改原文。 */
export function canonForMatch(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * 核验 evidence_span 真是原文的子串。不是 → null（当没给，调用方退回「本轮前 300 字」）。
 * 没有 sourceText 可比时原样放行（规则兜底路径）。
 */
export function verifyEvidenceSpan(span, sourceText) {
  if (!span) return null;
  if (!sourceText) return span;
  const needle = canonForMatch(span);
  if (!needle) return null;
  return canonForMatch(sourceText).includes(needle) ? span : null;
}

const DIGIT_RE = /\d/;
export function hasDigit(s) { return DIGIT_RE.test(String(s || '')); }

/** 原话里有数字而改写里没有 → 用原话当正文（宁要「体重 71 公斤」不要「体重有变化」）。 */
export function preserveNumbers(content, span) {
  if (!span) return content;
  if (hasDigit(span) && !hasDigit(content)) return span;
  return content;
}

/** 正文里有没有中日韩文字（有就不做专名兜底，见文件头）。 */
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
/** 句首会大写、但不是专名的词。 */
const NOT_PROPER = new Set(['i', "i'm", "i've", "i'd", "i'll", 'my', 'we', 'the', 'a', 'an', 'it', 'this', 'that']);

/**
 * 原话里的专名候选：不在句首的大写开头词（Tate、Modern、Netflix），以及中间有大写的词（MoMA、iPhone）。
 * 只认拉丁字母；句首词不算（它大写只是因为在句首）。
 */
export function properNounsIn(text) {
  const out = new Set();
  const words = String(text || '').split(/\s+/).filter(Boolean);
  let sentenceStart = true;
  for (const raw of words) {
    const w = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9&'.-]+$/g, '');
    const wasStart = sentenceStart;
    sentenceStart = /[.!?。！？]["')\]]*$/.test(raw);
    if (!w || w.length < 2 || NOT_PROPER.has(w.toLowerCase())) continue;
    const midCaps = /^[a-zA-Z][a-z]*[A-Z]/.test(w);           // MoMA、iPhone
    const capitalized = /^[A-Z]/.test(w);
    if (midCaps || (capitalized && !wasStart)) out.add(w.replace(/[.'-]+$/, ''));
  }
  return out;
}

/** 英文正文把原话里的专名弄丢了（大小写不计）→ 用原话。中日韩正文不动。 */
export function preserveProperNouns(content, span) {
  if (!span || CJK_RE.test(String(content || ''))) return content;
  const lc = String(content || '').toLowerCase();
  for (const n of properNounsIn(span)) if (!lc.includes(n.toLowerCase())) return span;
  return content;
}

/** 数字与专名两条兜底一起过（数字优先：两条都会换成同一句原话）。 */
export function preserveDetails(content, span) {
  const withNumbers = preserveNumbers(content, span);
  return withNumbers === content ? preserveProperNouns(content, span) : withNumbers;
}

export default {
  organizerEnabled, LAYERS, DURABILITIES, inferLayer, normalizeLayer, defaultDurability, normalizeDurability,
  normalizeRecordHint, canonForMatch, verifyEvidenceSpan, hasDigit, preserveNumbers,
  properNounsIn, preserveProperNouns, preserveDetails,
};
