// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 专名与引号精确匹配加权（MEMPALACE_COMPARISON_2026-10 §4 第 5 条，MEMORY_KEYWORD_BOOST，**缺省关**）。
 *
 * 问句里有两类「锚」比普通词更能说明要找哪一条：
 *   · 引号里的原话："…" “…” 「…」 『…』——用户在引一句确切的话；
 *   · 专名——按可信度从高到低：
 *       1. 图鉴（实体名单）里的名字 / 别名：问句提到其中任何一个，就把这张卡的**全部**名字当成一组，
 *          文档写的是别名也算（问「妈妈」、文档写「Mom」）。中日文名字**只从这里来**——不靠切词猜；
 *       2. 英文里大写开头的词（连续几个算一个：「New York」「Mia Chen」），不算句首、不算问句词 / 代词 /
 *          星期 / 月份（这些归时间解析管，见 time-intent.mjs）。全大写缩写（NYC、IKEA）也算。
 *
 * 加在两处，都只在开关开着时：
 *   ① 关键词路的分（碎片 searchEpisodes、原文、记录）：命中一句引号 +QUOTE、一组专名 +NAME，单条封顶 CAP。
 *      图鉴别名因此能把「字面没撞上、但说的是同一个人」的条目带进候选；
 *   ② 最终名次：融合之后对每个候选（不论哪条路找到的）按命中给一点抬升 RANK × min(1, 点数 / CAP)。
 *      只有 ① 的话效果几乎看不到——RRF 的 K=60 把同一条路里第 1 名与第 5 名的差距压到 6%，
 *      而缺省排序的最终名次由 TSS 定。
 *
 * 缺省值是按「整句子串 +10 > 标签 +4 > 覆盖率 ≤3」那把尺子取的保守值，**没有对着任何基准调过**
 * （评测纪律：要调只在开发集上调，见 MEMPALACE_COMPARISON §4 第 6 条）。
 */

const ON = /^(on|1|true|yes)$/i;

function envNumber(env, name, dflt, { min = 0, max = Infinity } = {}) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
}

/**
 * @returns {{ on: boolean, quote: number, name: number, cap: number, rank: number }}
 */
export function keywordBoostConfig(env = process.env) {
  return {
    on: ON.test(String(env?.MEMORY_KEYWORD_BOOST || '').trim()),
    quote: envNumber(env, 'MEMORY_KEYWORD_BOOST_QUOTE', 5),
    name: envNumber(env, 'MEMORY_KEYWORD_BOOST_NAME', 2),
    cap: envNumber(env, 'MEMORY_KEYWORD_BOOST_CAP', 8, { min: 0.0001 }),
    rank: envNumber(env, 'MEMORY_KEYWORD_BOOST_RANK', 0.1, { max: 1 }),
  };
}

const MAX_PHRASES = 5;
const MAX_NAMES = 8;
const QUOTE_PATTERNS = [/"([^"\n]{2,120})"/g, /“([^”\n]{2,120})”/g, /「([^」\n]{2,120})」/g, /『([^』\n]{2,120})』/g];

// 大写开头但不是专名的词：问句词、助动词、代词、限定词、星期、月份、时间词
const NOT_NAMES = new Set(`
i im ive id ill me my mine we us our you your he him his she her they them their it its
what when where who whom whose which why how
do does did is are was were be been am can could would should will shall may might must have has had
the a an this that these those there here and or but so if then than
please tell remember remind recall any some all every each
monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun
january february march april may june july august september october november december
jan feb mar apr jun jul aug sep sept oct nov dec
today yesterday tomorrow tonight last next ago week weekend month year morning evening
ok okay hi hey hello thanks thank yes no not
`.trim().split(/\s+/));

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const isAscii = (s) => /^[\x20-\x7e]+$/.test(s);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 文档里是否含有这个锚。ASCII 名字按词边界（别让「Al」撞上「also」），中日文与其它按子串。
 * @param {string} hay 已 norm 过的文档
 */
function containsAnchor(hay, anchor) {
  if (!anchor) return false;
  if (!isAscii(anchor)) return hay.includes(anchor);
  if (!hay.includes(anchor)) return false;
  return new RegExp(`(^|[^a-z0-9])${escapeRe(anchor)}($|[^a-z0-9])`).test(hay);
}

function quotedPhrases(query) {
  const out = [];
  for (const re of QUOTE_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(query))) {
      const p = norm(m[1]);
      if (p.length >= 2 && !out.includes(p)) out.push(p);
    }
  }
  return out.slice(0, MAX_PHRASES);
}

/** 英文里大写开头的连续词（不在句首、不在 NOT_NAMES 里）；所有格去掉。 */
function capitalizedRuns(query) {
  const text = String(query || '');
  const re = /[A-Za-z][A-Za-z0-9&'’-]*/g;
  const runs = [];
  let cur = null;
  let prevEnd = -1;
  let m;
  while ((m = re.exec(text))) {
    const raw = m[0].replace(/['’]s$/i, '').replace(/['’-]+$/, '');
    const start = m.index;
    const before = text.slice(0, start);
    const sentenceStart = /^[\s"“「『(]*$/.test(before) || /[.!?:;？。！：；\n]\s*["“「『(]*$/.test(before);
    const lower = raw.toLowerCase().replace(/['’]/g, '');
    const proper = raw.length >= 2 && /^[A-Z]/.test(raw) && !NOT_NAMES.has(lower)
      && (!sentenceStart || /^[A-Z0-9&]{2,}$/.test(raw));
    const adjacent = cur && /^ +$/.test(text.slice(prevEnd, start));
    if (proper) {
      if (adjacent) cur.push(raw);
      else { cur = [raw]; runs.push(cur); }
    } else {
      cur = null;
    }
    prevEnd = start + m[0].length;
  }
  return runs.map((r) => norm(r.join(' '))).filter((r) => r.length >= 2);
}

/**
 * 从问句里取锚。
 * @param {string} query
 * @param {{ entities?: Array<{ name?: string, aliases?: string[], ai_excluded?: boolean }> }} [opts]
 * @returns {{ phrases: string[], names: string[][] } | null} 一个锚都没有就是 null
 */
export function extractQueryAnchors(query, { entities = [] } = {}) {
  const q = String(query || '');
  if (!q.trim()) return null;
  const hay = norm(q);
  const phrases = quotedPhrases(q);
  const names = [];
  const covered = new Set();

  // 1. 图鉴：问句提到卡上任何一个名字 → 整张卡的名字作一组
  for (const e of entities || []) {
    if (!e || e.ai_excluded) continue;
    const all = [e.name, ...(e.aliases || [])].map(norm).filter((n) => n.length >= 2);
    if (!all.length || !all.some((n) => containsAnchor(hay, n))) continue;
    const group = [...new Set(all)];
    names.push(group);
    for (const n of group) covered.add(n);
    if (names.length >= MAX_NAMES) break;
  }
  // 2. 英文大写词（图鉴已收的不重复算）
  for (const run of capitalizedRuns(q)) {
    if (names.length >= MAX_NAMES) break;
    if (covered.has(run) || [...covered].some((n) => isAscii(n) && containsAnchor(run, n))) continue;
    names.push([run]);
    covered.add(run);
  }
  // 名字整个落在某句引号里的，交给引号那一档，不重复加
  const finalNames = names.filter((g) => !g.every((n) => phrases.some((p) => containsAnchor(p, n))));
  if (!phrases.length && !finalNames.length) return null;
  return { phrases, names: finalNames };
}

/**
 * 一条文档命中了哪些锚、合多少分（已封顶）。
 * @param {{ phrases: string[], names: string[][] } | null} anchors
 * @param {string} text
 * @param {{ quote: number, name: number, cap: number }} cfg
 * @returns {{ points: number, phrases: string[], names: string[] }}
 */
export function anchorPoints(anchors, text, cfg) {
  const empty = { points: 0, phrases: [], names: [] };
  if (!anchors || !cfg) return empty;
  const hay = norm(text);
  if (!hay) return empty;
  const phrases = anchors.phrases.filter((p) => containsAnchor(hay, p));
  const names = anchors.names.filter((g) => g.some((n) => containsAnchor(hay, n))).map((g) => g[0]);
  const raw = phrases.length * cfg.quote + names.length * cfg.name;
  return { points: Math.min(cfg.cap, raw), phrases, names };
}

/**
 * 最终名次上的抬升（0 – cfg.rank）。
 */
export function anchorLift(points, cfg) {
  if (!points || !cfg?.rank) return 0;
  return cfg.rank * Math.min(1, points / cfg.cap);
}

/**
 * 最终名次那一步：不论候选是哪条路找到的，正文（+ 标签）里有问句的引号原话 / 专名，就在它的名次分
 * （缺省 tss，校准档 rank_score）上加 anchorLift，另挂 anchor_boost 说明命中了什么。
 * 原有的分不改写；没命中的相对顺序不动（稳定排序）。调用方先排全量、抬升后再截。
 * @param {object[]} list 已排好序的候选
 * @param {string} key 名次分字段
 */
export function liftByAnchors(list, anchors, cfg, key = 'tss') {
  if (!anchors || !cfg) return list;
  const scored = list.map((ep) => {
    const hit = anchorPoints(anchors, `${ep.content_raw || ''} ${(ep.tags || []).join(' ')}`, cfg);
    const lift = anchorLift(hit.points, cfg);
    const base = typeof ep[key] === 'number' ? ep[key] : 0;
    return {
      ep: lift ? { ...ep, anchor_boost: { points: hit.points, lift: Math.round(lift * 10000) / 10000, phrases: hit.phrases, names: hit.names } } : ep,
      score: base + lift,
    };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.map((x) => x.ep);
}

export default { keywordBoostConfig, extractQueryAnchors, anchorPoints, anchorLift, liftByAnchors };
