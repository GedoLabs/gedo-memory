// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：纯函数整份原样抄来（只去掉末尾的 default 导出对象）：引擎要的 normalizeForDedup / isNearDuplicate / numbersOrDatesDiffer / factValuesConflict，加上切片的候选去重与搬来的旧测试要的 factValuesDiffer / isSameFact / captureText / captureDedupKey / diceCoefficient（scripts/adapters.mjs EXTRA_SYMBOLS）。@gedo/kernel/platform 有真导出后换成 re-export。*/
/* dedup: copied from kernel lib/dedup.mjs; switch to a re-export of @gedo/kernel/platform when that package has real exports. */
/**
 * Dedup helpers — shared text normalization + similarity used to stop the
 * same goal / todo / memory from being captured twice across multi-turn
 * conversations.
 *
 * Two-tier matching:
 *   1. normalizeForDedup()  → exact match after whitespace/case/full-width
 *      normalization. Catches "完成90天英语目标" ≡ "完成 90 天英语目标".
 *   2. diceCoefficient()    → char-bigram similarity for near-duplicates that
 *      survive normalization ("学好英语" vs "把英语学好").
 */

/**
 * Canonicalise a string for comparison:
 *   full-width → half-width · lower-case · strip whitespace · strip common
 *   punctuation & emoji. Two strings that mean the same thing collapse to the
 *   same normalized form.
 */
export function normalizeForDedup(input) {
  let s = String(input ?? '');
  // Full-width ASCII (！-～) → half-width.
  s = s.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  // Ideographic space → normal space (then stripped below).
  s = s.replace(/　/g, ' ');
  s = s.toLowerCase();
  // Drop ALL whitespace — "90 天" ≡ "90天".
  s = s.replace(/\s+/g, '');
  // Drop punctuation that doesn't change meaning.
  s = s.replace(/[，。！？、；：,.!?;:~～\-—…·"'""''「」『』（）()【】\[\]《》]/g, '');
  // Drop emoji / pictographs / variation selectors.
  s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{1F1E6}-\u{1F1FF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu, '');
  return s.trim();
}

/** Char-bigram frequency map for Dice similarity. */
function bigrams(s) {
  const grams = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    grams.set(g, (grams.get(g) || 0) + 1);
  }
  return grams;
}

/**
 * Sørensen–Dice coefficient over character bigrams of the *normalized* strings.
 * Returns 0..1. Cheap, synchronous, language-agnostic (works on CJK).
 */
export function diceCoefficient(a, b) {
  const na = normalizeForDedup(a);
  const nb = normalizeForDedup(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.length < 2 || nb.length < 2) return na === nb ? 1 : 0;

  const ga = bigrams(na);
  const gb = bigrams(nb);
  let overlap = 0;
  let totalA = 0;
  let totalB = 0;
  for (const v of ga.values()) totalA += v;
  for (const [g, v] of gb.entries()) {
    totalB += v;
    const inA = ga.get(g);
    if (inA) overlap += Math.min(v, inA);
  }
  return (2 * overlap) / (totalA + totalB);
}

/**
 * True when a and b are the same item: identical after normalization, or
 * Dice similarity ≥ threshold. Default 0.82 — tuned to catch reworded
 * duplicates while leaving genuinely distinct items apart.
 */
export function isNearDuplicate(a, b, threshold = 0.82) {
  const na = normalizeForDedup(a);
  const nb = normalizeForDedup(b);
  if (na && na === nb) return true;
  if (!na || !nb) return false;
  return diceCoefficient(a, b) >= threshold;
}

// ── 值比较（ASSESSMENT §6.5 P2）────────────────────────────────────────────
//
// 字面近重复不等于「同一件事」。「My favorite color is blue」与「…is green」的 Dice
// 很高，按字面它们是重复，按事实它们是一次改口——判成重复，新值就被当成旧值的复述丢掉了
// （单轮的 0.82 与复盘的 0.66 都会吞）。所以近重复成立之后再比一次**值**：数字、日期、
// 被替换掉的实词、否定词。值不同就不是重复，交给下游照常走纠正 / 取代。
//
// 判据只认「替换」，不认「增补」：「I live in Singapore」与「I live in Singapore now」
// 是同一句话的两个说法（一边多一个词），「blue」换成「green」才是另一个值。

/** 数字（含小数）与日期：两段文字在这些点上不同，就不是同一件事的两个说法。 */
const NUMERIC_RE = /\d+(?:\.\d+)?/g;
const DATE_RE = /\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2})?/g;

/** 全角数字归半角、千分位逗号去掉：「1,200」与「1200」是同一个数。 */
function canonNumbers(text) {
  return String(text ?? '').normalize('NFKC').replace(/(\d)[,，](?=\d{3}(?!\d))/g, '$1');
}

function tokenSet(text, re) {
  return new Set(canonNumbers(text).match(re) || []);
}

function sameSet(a, b) {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

/**
 * 两段文字报的数字或日期不是同一组（双方都带、且不完全一致）。
 * 只有一边带数字不算：「跑了五公里」与「跑了 5 公里」不该因此被拆开。
 * 纠正取代（memory/supersede.mjs `looksSuperseded`）用的就是这一条。
 */
export function numbersOrDatesDiffer(a, b) {
  const an = tokenSet(a, NUMERIC_RE);
  const bn = tokenSet(b, NUMERIC_RE);
  if (an.size && bn.size && !sameSet(an, bn)) return true;
  const ad = tokenSet(a, DATE_RE);
  const bd = tokenSet(b, DATE_RE);
  if (ad.size && bd.size && !sameSet(ad, bd)) return true;
  return false;
}

/** 英文虚词：增删它们不改变一句话说的值。刻意保守，宁可少列。 */
const EN_STOPWORDS = new Set((
  'a an the is are was were be been being am do does did have has had '
  + 'i me my mine we us our you your he him his she her it its they them their '
  + 'this that these those there here to of in on at for with from by as into onto about over '
  + 'and or but so if then than also just really very too still now currently already '
  + 'up out off again some any all much many more most one ones'
).split(' '));
/** 否定词：一边有一边没有，意思就反了——增补规则管不到它，单独判。 */
const EN_NEGATIONS = new Set([
  'not', 'no', 'never', 'none', 'nor', 'cannot', 'dont', "don't", 'doesnt', "doesn't", 'didnt', "didn't",
  'isnt', "isn't", 'arent', "aren't", 'wasnt', "wasn't", 'werent', "weren't", 'wont', "won't",
  'cant', "can't", 'couldnt', "couldn't", 'shouldnt', "shouldn't", 'havent', "haven't", 'hasnt', "hasn't",
  'hadnt', "hadn't", 'wouldnt', "wouldn't",
]);
const CJK_NEGATIONS = ['不', '没', '未', '别', '非', '无'];

/** 极轻的词干：只折复数，让「morning」与「mornings」不被当成替换。 */
function stemWord(w) {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && /(?:s|x|z|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

function asciiWords(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase()
    .replace(/[’‘]/g, "'")
    .match(/[a-z]+(?:'[a-z]+)?/g) || [];
}

function contentWordSet(text) {
  return new Set(asciiWords(text)
    .filter((w) => w.length >= 2 && !EN_STOPWORDS.has(w) && !EN_NEGATIONS.has(w))
    .map(stemWord));
}

function negationSig(text) {
  const words = asciiWords(text);
  const en = words.some((w) => EN_NEGATIONS.has(w));
  const raw = String(text ?? '');
  const zh = CJK_NEGATIONS.filter((c) => raw.includes(c)).join('');
  return `${en ? 1 : 0}|${zh}`;
}

const CJK_ONLY = /^[\u3040-\u30ff\u3400-\u9fff]+$/;
const CJK_FILLER = new Set('的了着过和与及就都也很太还再又在是我你他她它这那有把被给让对从向到呢吗吧啊'.split(''));

/**
 * 中文的替换：去掉公共前后缀，两边剩下的都是短的纯中文、且一个字都不共用 →「蓝色」换成了「绿色」。
 * 共用字的是语序变化（「跑三次步」↔「跑步三次」），不算替换。
 */
function cjkSubstituted(a, b) {
  const na = normalizeForDedup(a);
  const nb = normalizeForDedup(b);
  if (!na || !nb || na === nb) return false;
  let p = 0;
  while (p < na.length && p < nb.length && na[p] === nb[p]) p += 1;
  let s = 0;
  while (s < na.length - p && s < nb.length - p && na[na.length - 1 - s] === nb[nb.length - 1 - s]) s += 1;
  const ma = na.slice(p, na.length - s);
  const mb = nb.slice(p, nb.length - s);
  if (!ma || !mb || ma.length > 6 || mb.length > 6) return false;
  if (!CJK_ONLY.test(ma) || !CJK_ONLY.test(mb)) return false;
  if ([...ma].every((c) => CJK_FILLER.has(c)) || [...mb].every((c) => CJK_FILLER.has(c))) return false;
  return ![...ma].some((c) => mb.includes(c));
}

/**
 * 两段（字面相近的）文字说的是不是**不同的值**。
 * 任一成立即「不同」：数字 / 日期不同；否定词一边有一边没有；英文实词被替换（两边各有对方没有的实词）；
 * 中文短语被替换。
 */
export function factValuesDiffer(a, b) {
  if (numbersOrDatesDiffer(a, b)) return true;
  if (negationSig(a) !== negationSig(b)) return true;
  const wa = contentWordSet(a);
  const wb = contentWordSet(b);
  const onlyA = [...wa].some((w) => !wb.has(w));
  const onlyB = [...wb].some((w) => !wa.has(w));
  if (onlyA && onlyB) return true;
  return cjkSubstituted(a, b);
}

/**
 * 一组数字 / 日期被**换掉**了：两边各有对方没有的。只多不少是补充细节（「4 月 20 日修车」→「4 月 20 日修车，花了 25」），
 * 不是值变了。
 */
function numbersOrDatesReplaced(a, b) {
  for (const re of [NUMERIC_RE, DATE_RE]) {
    const ta = tokenSet(a, re);
    const tb = tokenSet(b, re);
    if (!ta.size || !tb.size) continue;
    if ([...ta].some((x) => !tb.has(x)) && [...tb].some((x) => !ta.has(x))) return true;
  }
  return false;
}

/** 本身带否定意思的词：「not sure」与「unsure」是同一句话，不该因为一边没有 not 就判成意思反了。 */
const EN_NEGATIVE_WORDS = new Set(['unsure', 'unable', 'unaware', 'unlikely', 'uncertain', 'nothing', 'nobody', 'nowhere']);

const isNegWord = (w) => EN_NEGATIONS.has(w) || EN_NEGATIVE_WORDS.has(w);
/** 否定前后常跟着的助动词与时间副词：拿掉否定看「剩下的是不是同一句」时一起拿掉。 */
const EN_NEG_COMPANIONS = new Set(['do', 'does', 'did', 'am', 'is', 'are', 'was', 'were', 'have', 'has', 'had', 'will', 'would',
  'can', 'could', 'still', 'longer', 'any', 'anymore', 'yet']);

/**
 * 英文否定一边有一边没有，**且拿掉否定之后两句的实词完全对得上**——
 * 「I like spicy food」↔「I don't like spicy food」是；「not sure which direction it's going」↔「direction unclear」、
 * 「after not seeing them for years」↔「after years」不是（换说法，否定只是措辞；后一对是 10-22 最后复测的误报，此前允许差一个实词）。
 * 中文照旧按否定字比（基准里没有中文数据可校，宁可多问）。
 */
function negationFlipped(a, b) {
  const wa = asciiWords(a);
  const wb = asciiWords(b);
  if (wa.some(isNegWord) !== wb.some(isNegWord)) {
    const rest = (ws) => ws.filter((w) => !isNegWord(w) && !EN_NEG_COMPANIONS.has(w) && !EN_STOPWORDS.has(w) && w.length >= 2);
    const ra = rest(wa);
    const rb = rest(wb);
    const onlyA = ra.filter((w) => !rb.some((v) => sameWord(w, v))).length;
    const onlyB = rb.filter((w) => !ra.some((v) => sameWord(w, v))).length;
    if (onlyA + onlyB === 0) return true;
  }
  const raw = (t) => String(t ?? '');
  return CJK_NEGATIONS.filter((c) => raw(a).includes(c)).join('') !== CJK_NEGATIONS.filter((c) => raw(b).includes(c)).join('');
}

/** 词形归一（只为比对）：复数、-ing、-ed 折掉，双写辅音还原——using ≈ use、getting ≈ get、planned ≈ plan。 */
function lemmaOf(w) {
  let x = stemWord(w);
  if (x.length >= 5 && x.endsWith('ing')) x = x.slice(0, -3);
  else if (x.length >= 5 && x.endsWith('ed')) x = x.slice(0, -2);
  if (x.length >= 4 && /([b-df-hj-km-rtv-z])\1$/.test(x)) x = x.slice(0, -1);
  return x;
}

function sameWord(a, b) {
  if (a === b) return true;
  // 所有格不算换词：laptop ↔ laptop's（10-22 最后复测剩下的值冲突误报之一）
  if (a.replace(/'s$/, '') === b.replace(/'s$/, '')) return true;
  const la = lemmaOf(a);
  const lb = lemmaOf(b);
  return la === lb || `${la}e` === lb || `${lb}e` === la;
}

/**
 * 「值的位置」：换掉的那个词前面是限定词 / 物主 / 系动词 / 介词——my sister → my mom、is blue → is green、at a bank → at a startup。
 * 动词多半跟在主语或 to 后面（I got ↔ I bought、that produces ↔ that makes、help me relax ↔ help me unwind），
 * 不在这张表里，换掉它们是换说法。没有词性标注，这是最便宜的一道近似。
 */
const VALUE_SLOT_BEFORE = new Set(['a', 'an', 'the', 'my', 'your', 'his', 'her', 'our', 'their', 'its',
  'is', 'are', 'was', 'were', 'am', 'be', 'been', 'at', 'in', 'on', 'for', 'with', 'from', 'of', 'by', 'as', 'into']);

/** 屈折变出来的词（-ing / -ed）、副词与含糊词：换掉它们是换说法，不是换值。 */
const EN_HEDGES = new Set(['around', 'about', 'roughly', 'approximately', 'nearly', 'almost', 'usually', 'often', 'sometimes', 'lately', 'recently']);
function valueLikeWord(w) {
  return w.length >= 2 && !EN_STOPWORDS.has(w) && !EN_NEGATIONS.has(w) && !EN_HEDGES.has(w)
    && !/(?:ing|ed|ly)$/.test(w);
}

/**
 * 英文的「就地换了一个词」：按词对齐、去掉公共前后缀（词形归一后比），两边各只剩一个词，
 * 两个都像值（不是动词屈折 / 副词 / 虚词），且落在值的位置上（前一个词在 VALUE_SLOT_BEFORE 里）——blue → green、sister → mom。
 * 两处以上的改动、或者换的是动词（thinking → planning、got → bought）一律不算。
 */
function enSingleValueSwap(a, b) {
  const ta = asciiWords(a);
  const tb = asciiWords(b);
  let p = 0;
  while (p < ta.length && p < tb.length && sameWord(ta[p], tb[p])) p += 1;
  let s = 0;
  while (s < ta.length - p && s < tb.length - p && sameWord(ta[ta.length - 1 - s], tb[tb.length - 1 - s])) s += 1;
  const ma = ta.slice(p, ta.length - s);
  const mb = tb.slice(p, tb.length - s);
  return ma.length === 1 && mb.length === 1 && p > 0 && VALUE_SLOT_BEFORE.has(ta[p - 1])
    && valueLikeWord(ma[0]) && valueLikeWord(mb[0]);
}

/** 原文里的专名（不在句首的大写开头词、中间带大写的词），小写后返回。 */
const NOT_PROPER = new Set(['i', "i'm", "i've", "i'd", "i'll"]);
function properNouns(text) {
  const out = [];
  let sentenceStart = true;
  for (const raw of String(text ?? '').normalize('NFKC').split(/\s+/).filter(Boolean)) {
    // 前后的标点与引号整段剥掉（「"The Tao Te Ching".」的 Ching 不能带着引号），再去所有格
    const w = raw.replace(/^[^A-Za-z]+/, '').replace(/[^A-Za-z]+$/, '').replace(/['’]s$/, '');
    const wasStart = sentenceStart;
    sentenceStart = /[.!?;:]["')\]]*$/.test(raw);
    if (w.length < 2 || NOT_PROPER.has(w.toLowerCase())) continue;
    if (/^[a-zA-Z][a-z]*[A-Z]/.test(w) || (/^[A-Z]/.test(w) && !wasStart)) out.push(w.toLowerCase());
  }
  return out;
}

/** 「SF」与「San Francisco」：一边的专名是另一边专名的首字母缩写。 */
function isAcronymPair(xs, ys) {
  const initials = (list) => list.map((w) => w[0]).join('');
  const joined = (list) => list.join('');
  return joined(xs) === initials(ys) || joined(ys) === initials(xs);
}

/** 专名被换掉了：两边各有对方没有的专名（缩写不算）——住在 Boston → 住在 Seattle、在 Acme 上班 → 在 Globex。 */
function properNounReplaced(a, b) {
  const pa = properNouns(a);
  const pb = properNouns(b);
  const onlyA = pa.filter((w) => !pb.some((v) => sameWord(w, v)));
  const onlyB = pb.filter((w) => !pa.some((v) => sameWord(w, v)));
  return onlyA.length > 0 && onlyB.length > 0 && !isAcronymPair(onlyA, onlyB);
}

/**
 * 值冲突（分级存储 §4.3「与既有碎片近重复但值不同」→ 进待确认问用户）用的判据，比 factValuesDiffer 严。
 *
 * factValuesDiffer 是给去重用的：拿不准就当「不同」，宁可多存一条也不吞掉改口。拿它判冲突就反过来了——
 * 「两边各有一个对方没有的实词」对换说法同样成立（I'm thinking ↔ I've been thinking、finished ↔ completed、
 * getting around 32 ↔ averaging 32），开发集两跑里它标出的近重复对几乎全是这种，每一条都会进收件箱问用户
 * （开发集报告 §7 的 164 条值冲突）。这里只认真的「值换了」：
 *   · 数字 / 日期被换掉（两边各有对方没有的；只多不少是补细节）；
 *   · 否定一边有一边没有、拿掉否定剩下的是同一句（not sure ≡ unsure；not sure ↔ unclear 是换说法）；
 *   · 中文短语被替换（cjkSubstituted，同 factValuesDiffer）；
 *   · 英文专名被换掉（缩写不算），或在值的位置上就地只换了一个像值的词（blue → green；got → bought 不算）。
 * 10-22 开发集重跑后又收紧一轮（剩下的 6 条全是误报：动词换词 3、引号粘在专名上 1、否定换说法 1、skincare ↔ skin 1）。
 * 两句之间别的措辞差异一概不管——前提是调用方已经用 isNearDuplicate 认定它们说的是同一件事。
 */
export function factValuesConflict(a, b) {
  if (numbersOrDatesReplaced(a, b)) return true;
  if (negationFlipped(a, b)) return true;
  if (cjkSubstituted(a, b)) return true;
  return properNounReplaced(a, b) || enSingleValueSwap(a, b);
}

/**
 * 去重用的「同一件事」：字面近重复，**且**值相同。
 * 规范化后完全一致的直接算同一件（「90 天」≡「90天」）；其余先过 Dice，再比值。
 * 纠正取代不用它——取代要的恰恰是「措辞相近、值换了」（见 supersede.mjs）。
 */
export function isSameFact(a, b, threshold = 0.82) {
  if (!isNearDuplicate(a, b, threshold)) return false;
  const na = normalizeForDedup(a);
  if (na && na === normalizeForDedup(b)) return true;
  return !factValuesDiffer(a, b);
}

/** The text that identifies a capture (todo → title, memory → content, entity kinds → entity+fact, preference → key+value+quote). */
export function captureText(kind, payload = {}) {
  if (kind === 'task') return String(payload.title || payload.content || '');
  if (kind === 'entity_fact') {
    // Same card + same key + same value = same suggestion; a changed value
    // must NOT dedup against the old one (e.g. a corrected birthday).
    return [payload.entity_name || payload.entity_id || '', payload.k || '', payload.v || '']
      .map(String).join(' ');
  }
  if (kind === 'entity_suggest') return String(payload.name || payload.entity_name || '');
  // 整理批次（O2）：一条提议的身份就是它动的那几条记忆（key 由 organize.service 定，例如 merge:a+b）
  if (kind === 'organize_merge' || kind === 'organize_archive') return String(payload.key || '');
  if (kind === 'record_suggest') {
    // 记录草稿的身份是 kind + 标题 + 字段值，不是 content——content 是给人看的一句「要不要记成生活记录」，
    // 同一个标题（「午饭」「体重」）每次都一样。按 content 判，第二顿午饭、第二次称重都会被当成重复吞掉
    // （ASSESSMENT P12）。字段按键排序，值不同的（78 → 71 公斤）由 isSameFact 的值比较放行。
    const f = payload.fields && typeof payload.fields === 'object' ? payload.fields : {};
    const fieldText = Object.keys(f).sort().map((k) => `${k}=${typeof f[k] === 'object' ? JSON.stringify(f[k]) : f[k]}`).join(' ');
    return [payload.record_kind || '', payload.title || '', fieldText].map(String).join(' ').trim()
      || String(payload.content || '');
  }
  if (kind === 'preference_suggest') {
    // Key + value + the user's own words — not `content`: that is presentation (clients
    // render from these fields, and the candidate's content is re-rendered per account
    // language), so identity must not depend on how a writer happened to phrase it.
    return [payload.pref_key || '', payload.pref_value || '', payload.quote || ''].map(String).join(' ');
  }
  return String(payload.content || payload.title || '');
}

/**
 * Exact dedup key for a capture: kind + normalized identifying text +
 * (for todos) due_date. Two captures with the same key are the same item.
 */
export function captureDedupKey(kind, payload = {}) {
  const text = normalizeForDedup(captureText(kind, payload));
  const due = kind === 'task' ? payload.due_date || '' : '';
  return `${kind}|${text}|${due}`;
}
