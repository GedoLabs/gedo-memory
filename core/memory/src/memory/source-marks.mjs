// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 原文里标亮（12-25，1.0 界面第 3 批；图 08、100）：挑出来的每一条出自哪一句，是原文的第几个字到第几个字。
 *
 * 抽取时让模型照抄一句，两头都用这里对：存之前到它出自的那一段里对一遍（quoteIn），取原文时再到整篇里找位置（marksIn）。
 * 字和数一个都不能差；标点、空白、全角半角、大小写当一样（贴来的弯引号，模型常抄成直的）。对不上就不标，不许「差不多就标」。
 * 位置现算、不存：原文重读过一次就会变。
 *
 * 只有这一份：旧树转出它，所以不引带宿主的东西，库由调用方递进来。
 */
import { entityFactValue } from './entity-relation.mjs';

/** 说明里让它抄 60 个字以内；英文一句常常更长，放到这么多，再长就不是「一句」了。 */
const MAX_SPAN = 400;
/** 这么短的，在那一段里得只出现一次：「周三」「Dana」到处都是，标哪一处都是猜。一个汉字算一个，一个英文词、一个数也算一个。 */
const SHORT = 6;
const UNITS = /\p{Script=Latin}+|\p{Nd}+|[\p{L}\p{N}]/gu;

/** 比对时当它不在的：空白、标点、符号、看不见的字、被切成半个的表情。 */
const NOTHING = /[\s\p{C}\p{P}\p{S}\uFE00-\uFE0F\u20E3]/gu;
/** PDF 每页、PPT 每张、表格每张前面单独一行的记号（chunking.mjs 的 LOC_RE）：不进块，模型没见过，对整篇时跳过。 */
const PAGE_LINE = /(?<=^|\n\n)[^\S\n]*=== (?:(?:page|slide) \d+|sheet: .{1,120}) ===[^\S\n]*(?=\n\n|$)/g;

const folded = new Map();
/** 一个字折成比对用的样子：全角当半角、合成字拆开、大写当小写。 */
function foldChar(ch) {
  let to = folded.get(ch);
  if (to === undefined) {
    to = ch.normalize('NFKD').toLowerCase().replace(NOTHING, '');
    if (folded.size > 20_000) folded.clear();
    folded.set(ch, to);
  }
  return to;
}

/**
 * 折一段字，并记住折过的每个字在原来的第几位。
 * @returns {{ text: string, s: string, at: number[], cuts: Set<number> }} cuts：折过的第几个字前面跳过了一行页记号
 */
function fold(text, { pages = false } = {}) {
  const skip = pages ? [...text.matchAll(PAGE_LINE)].map((m) => [m.index, m.index + m[0].length]) : [];
  const at = [];
  const cuts = new Set();
  let s = '';
  let next = 0;
  for (let i = 0; i < text.length;) {
    if (next < skip.length && i >= skip[next][0]) {
      i = skip[next][1];
      next += 1;
      cuts.add(at.length);
      continue;
    }
    const ch = String.fromCodePoint(text.codePointAt(i));
    const to = foldChar(ch);
    for (let k = 0; k < to.length; k += 1) at.push(i);
    s += to;
    i += ch.length;
  }
  return { text, s, at, cuts };
}

/** 两句话是不是一回事，折过再比：空白、标点、全角半角、大小写不算数。 */
export const foldText = (text) => fold(String(text ?? '')).s;

/** 折过的 [a, b) 在原文里从第几个字到第几个字。 */
function spanOf({ text, at }, a, b) {
  const last = at[b - 1];
  return [at[a], last + (text.codePointAt(last) > 0xffff ? 2 : 1)];
}

const WORD = /[\p{Script=Latin}\p{Nd}]/u;
/** 折过的 [a, b) 两头都切在字与字之间，没有切开一个词、一个数、一个带音标的字母。 */
function wholeWords(hay, a, b) {
  const { text, s, at } = hay;
  if ((a > 0 && at[a - 1] === at[a]) || (b < at.length && (at[b] === at[b - 1] || /\p{M}/u.test(s[b])))) return false;
  const [from, to] = spanOf(hay, a, b);
  const joined = (i) => i > 0 && i < text.length && WORD.test(text[i - 1]) && WORD.test(text[i]);
  return !joined(from) && !joined(to);
}

/** 在折过的一段里找一句，至多要 max 处。 */
function hits(hay, needle, { from = 0, to = hay.s.length, max = 2 } = {}) {
  const out = [];
  for (let a = hay.s.indexOf(needle, from); a >= 0 && a + needle.length <= to && out.length < max; a = hay.s.indexOf(needle, a + 1)) {
    if (wholeWords(hay, a, a + needle.length)) out.push([a, a + needle.length]);
  }
  return out;
}

/** 模型抄来的那一句，真在这一段里就回这一段里的原样，不在回 null。 */
export function quoteIn(passage, quote) {
  if (typeof quote !== 'string' || !passage) return null;
  const needle = fold(quote).s;
  if ([...needle].length < 2) return null;
  const hay = fold(String(passage));
  const found = hits(hay, needle);
  if (!found.length) return null;
  if (found.length > 1 && (quote.match(UNITS) || []).length <= SHORT) return null;
  const [from, to] = spanOf(hay, ...found[0]);
  return to - from <= MAX_SPAN ? hay.text.slice(from, to) : null;
}

/** 每一段在整篇（折过的）里的起止。段按次序找，相邻两段有一截重叠；对不上的（原文截短过、换过解析器）跳过。 */
function rangesOf(hay, chunks) {
  const out = new Map();
  let from = 0;
  for (const c of chunks) {
    const s = fold(String(c?.text || '')).s;
    const a = s ? hay.s.indexOf(s, from) : -1;
    if (a < 0) continue;
    out.set(c.i, { from: a, to: a + s.length });
    from = a;
  }
  return out;
}

/** 折过的 [a, b) 在原文里是哪一截；中间隔着页记号的，分成几截，那一行不算进来。 */
function piecesOf(hay, a, b) {
  const out = [];
  let start = a;
  for (let k = a + 1; k <= b; k += 1) {
    if (k < b && !hay.cuts.has(k)) continue;
    out.push(spanOf(hay, start, k));
    start = k;
  }
  return out;
}

/**
 * 整篇原文里要标的位置。
 *
 * 全文只有一处的就是那一处；有好几处的，标它出自的那一段里的，分不出是哪一段的不标。
 * 给出去的几截按先后排、互不重叠：两条出自同一句、或一句套着一句的，重叠的那一截挂着两条。
 *
 * @param {string} text 整篇原文
 * @param {{ quote: string, chunk_i: number|null, item: object }[]} wants 每一条和它出自的那一句
 * @param {object} [o]
 * @param {() => { i: number, text: string }[]} [o.chunks] 这份资料分成的段（要用才读）
 * @param {number} [o.from] @param {number} [o.to] 只要落在这一页里的，跨页的切在页边
 * @returns {{ start: number, end: number, items: object[] }[]} 第几个字到第几个字，按整篇数（JS 字符串的下标）
 */
export function marksIn(text, wants, { chunks = () => [], from = 0, to = Infinity } = {}) {
  if (!text || !wants.length) return [];
  const hay = fold(text, { pages: true });
  let ranges = null;
  const spans = [];
  for (const { quote, chunk_i, item } of wants) {
    const needle = fold(String(quote || '')).s;
    if (!needle) continue;
    let found = hits(hay, needle);
    if (found.length > 1) {
      ranges ??= rangesOf(hay, chunks());
      const range = ranges.get(chunk_i);
      found = range ? hits(hay, needle, { ...range, max: 1 }) : [];
    }
    if (!found.length) continue;
    for (const [s, e] of piecesOf(hay, ...found[0])) {
      if (s < to && e > from) spans.push({ start: Math.max(s, from), end: Math.min(e, to), item });
    }
  }
  const edges = [...new Set(spans.flatMap((x) => [x.start, x.end]))].sort((a, b) => a - b);
  return edges.slice(1).flatMap((end, i) => {
    const items = spans.filter((x) => x.start <= edges[i] && x.end >= end).map((x) => x.item);
    return items.length ? [{ start: edges[i], end, items }] : [];
  });
}

/**
 * 这份资料里挑出来、说得出是哪一句的每一条：还在等你勾的，和已经记住的。说过不要的、撤了的、过期的、记住以后又删了的不在里面。
 * 记住的给的是现在那句话：你改过字的跟着新的走；被别处更新的说法换掉的不算——那已经不是这一句说的了。
 *
 * @param {{ store: object, memory: object }} deps 候选与人物卡在 store，记忆在 memory（宿主的那两个门面）
 * @returns {{ quote: string, chunk_i: number|null, item: object }[]} item 的键名和待确认里的候选一样（captureToCandidate）
 */
export function quotedItems(userId, sourceId, { store, memory }) {
  let versions = null;
  const nowKept = (id) => {
    versions ??= new Map(memory.listEpisodes(userId, {
      sourceId, limit: 100_000, includeExcluded: true, includeSuperseded: true,
    }).map((e) => [e.id, e]));
    let ep = versions.get(id);
    for (let i = 0; i < 32 && ep?.superseded_by; i += 1) ep = versions.get(ep.superseded_by);
    return ep && ep.status !== 'superseded' ? ep : null;
  };
  const describe = (c, waiting) => {
    const p = c.payload;
    if (c.kind === 'memory') {
      if (waiting) return { content: p.content };
      const ep = nowKept(c.episode_id);
      return ep && { content: ep.content_raw, episode_id: ep.id };
    }
    if (c.kind !== 'entity_fact') return null;
    const card = p.entity_id ? store.getEntity(userId, p.entity_id) : null;
    if (!waiting && entityFactValue(card, p.k) !== p.v) return null;
    return { entity_id: card?.id ?? null, entity_name: card?.name || p.entity_name, fact_key: p.k, fact_value: p.v };
  };
  return store.listCaptures(userId, { sourceId, limit: 5000 })
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .flatMap((c) => {
      const waiting = c.status === 'pending';
      if (!c.payload?.quote || !(waiting || c.status === 'confirmed' || c.status === 'saved')) return [];
      const said = describe(c, waiting);
      if (!said) return [];
      return [{
        quote: c.payload.quote,
        chunk_i: c.evidence?.[0]?.chunk_i ?? null,
        item: { kind: c.kind, id: c.id, state: waiting ? 'pending' : 'remembered', ...said },
      }];
    });
}
