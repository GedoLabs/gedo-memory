// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 没写年份的「大二那年」落到年份上（MEMORY_UNDERSTANDING_LOOP_2026-11 §9「P3 续」、§4.5「出现新的时间锚点 → 相对时间重算，不调模型」、§4.6）。
 * 纯函数：输入是你自己给过的东西（碎片、基础事实的出生年、住处时期），输出每条碎片算出来的那一段和依据——不读别处、不调模型、不落盘、不改碎片。
 *
 * 认哪些说法（和推出生年同一套，./guess-rules.mjs）：
 *   读第几年  gradeOf：「大二那年」「高三的时候」「小学三年级」「junior year of college」「Primary 3」「大学 2 年生」…
 *   那一年    「上大学那年」「高中毕业那年」「服役那年」「the year I started college」「大学を卒業した年」…
 * 只认说自己的（碎片没标主语、不是「我女儿…」）、这一条没有年份的（event_time 没有 value，正文里也没有年份）、说的是过去的：
 * 抽取给了时间说法（抽取只在原文是过去的时间时才给 event_time），或这句带「那年 / 的时候 / when I was / の頃」；
 * 「我在读大三」「I'm a junior in college」是现在，按记下那天排就对，不算。
 *
 * 锚点只用你自己给的（开着的推测不当锚点：那等于拿猜的去猜）：
 *   ② 你说过这一段哪年开始（「2008 年考上了厦门大学」「2010 年在厦门读大三」）→ 直接往后数，不用学制的岁数。有它就先用它。
 *   ① 你认过的出生年（画像基础事实的 birth；到月更准）+ 那一地的学制（./background.mjs）→ 哪年进的这一段。
 *   「不让 AI 提起」的碎片自己照样能落，但不当锚点。
 * 在哪一地：这句话里的地点 → 那几年的住处时期（认过的、草稿都算）→ 长大的地方、出生地。都对不上就不落。
 *
 * 算出来的是一段，照碎片的 event_time 形状（types.mjs normalizeEventTime）：
 *   一届一个出生年的地方（新加坡，1 月开学）：那一年        { value: '2004', precision: 'year' }
 *   学年跨年的地方（中国大陆、美国 9 月，日本 4 月）：那一学年  { value: '2009-09', end: { value: '2010-08' }, precision: 'month' }
 *   出生月不知道、学年跨年：相邻的两学年；新加坡上大学男女差两年：两头都包进去。
 * 落在出生年之前、或在将来的不出。
 */
import { detectPlacesInText } from '../lib/geo/cities.mjs';
import { BACKGROUND_REGIONS, anchorLine, lookupBackground } from './background.mjs';
import { OTHER_PERSON, SCHOOL_PATTERNS, eventMonthOf, eventYearOf, gradeOf, inSpan, regionOf, stageStartsFor } from './guess-rules.mjs';

// 说的是过去的某一段：「那年」「的时候」「when I was」「の頃」
const PAST_MARK = /那年|那一年|那会儿?|那时候?|的时候|时候|上学期|下学期|暑假|寒假|\b(?:when|while|during) (?:I was|I were|my)\b|\bback (?:in|when)\b|\bin my (?:freshman|sophomore|junior|senior|first|second|third|fourth)\b|の(?:時|とき|頃|ころ|夏|春|秋|冬)|だった(?:頃|時|とき)|した年/i;
// 说的是现在：按记下那天排就对
const PRESENT = /现在|目前|正在|今年|我在读|\bI'?m\b|\bI am\b|\bcurrently\b|\bnow\b|今は|現在/i;
// 「那一年经过哪一格」（没有年份的）：只认带「那年 / the year I / した年」的，「上大学的时候」是那几年、不是入学那一年
const EVENT_YEAR_PATTERNS = [
  { key: 'primary.start', re: /上小学(?:的)?那一?年|\bthe year I (?:started|entered) (?:primary|elementary) school\b|小学校に入学した年/i },
  { key: 'lower_secondary.start', re: /上(?:初中|中学)(?:的)?那一?年|\bthe year I (?:started|entered) (?:middle|secondary|junior high) school\b|中学校?に入学した年/i },
  { key: 'high.start', re: /上高中(?:的)?那一?年|\bthe year I (?:started|entered) high school\b|高校に入学した年/i },
  { key: 'high.end', re: /高中毕业(?:的)?那一?年|\bthe year I (?:graduated (?:from )?|finished )high school\b|高校を卒業した年/i },
  { key: 'university.start', re: /(?:上|考上|进)大学(?:的)?那一?年|\bthe year I (?:started|entered|went to) (?:university|college)\b|大学に(?:入学|進学)した年/i },
  { key: 'university.end', re: /(?:大学|本科)毕业(?:的)?那一?年|\bthe year I graduated (?:from )?(?:university|college)\b|大学を卒業した年/i },
  { key: 'service.start', re: /(?:服兵役|服役|入伍|当兵)(?:的)?那一?年|\bthe year I (?:started|began|did) (?:my )?(?:national service|NS)\b|兵役に就いた年/i },
];

const textOf = (ep) => String(ep?.content_raw ?? '');
const pad = (m) => String(m).padStart(2, '0');
const self = (ep, text) => !ep?.subject && !OTHER_PERSON.test(text);

/** 这条碎片是不是「没写年份的那一段」：{ kind: 'grade', key, n, regions? } | { kind: 'event', key } | null。 */
export function relativeOf(ep) {
  const text = textOf(ep);
  if (!text || !self(ep, text) || ep?.event_time?.value) return null;
  const label = String(ep?.event_time?.label ?? '').trim();
  // 这一句里有年份的（哪怕两个）不归这里：推出生年那一步用它，或者它本来就该按年份排
  if (ANY_YEAR.test(`${text} ${label}`)) return null;
  const said = [label, text].filter(Boolean);
  for (const s of said) {
    const hit = EVENT_YEAR_PATTERNS.find(({ re }) => re.test(s));
    if (hit) return { kind: 'event', key: hit.key };
  }
  // 读第几年：抽取给了时间说法就算是过去；没给的要这句自己带「那年 / 的时候」，而且不是现在时
  for (const s of said) {
    const g = gradeOf(s);
    if (!g) continue;
    const past = Boolean(label) || (PAST_MARK.test(text) && !PRESENT.test(text));
    return past ? { kind: 'grade', key: g.key, n: g.n, ...(g.regions ? { regions: g.regions } : {}) } : null;
  }
  return null;
}
const ANY_YEAR = /(?<!\d)(?:19|20)\d{2}(?!\d)/;

/** 出生年月：基础事实的 birth（'1990' / '1990-03'；{ value } 也认）。 */
function birthOf(birth) {
  const m = /^(\d{4})(?:-(\d{2}))?/.exec(String((typeof birth === 'object' ? birth?.value : birth) ?? ''));
  return m ? { year: Number(m[1]), month: m[2] ? Number(m[2]) : null } : null;
}

/** 那个出生年月的人哪年经过这一格：一届一个出生年的＝出生年 + 岁数；学年跨年的，生日在开学月以前是那一年、以后是下一年，不知道就两个都算。 */
export function stageYearsFor(cell, birth) {
  if (!cell?.value || !birth) return [];
  const out = new Set();
  for (const age of cell.value.ages) {
    const y = birth.year + age;
    if (cell.value.cohort !== 'school_year') { out.add(y); continue; }
    const sm = cell.value.start_month;
    if (birth.month == null || birth.month === sm) { out.add(y); out.add(y + 1); } else out.add(birth.month < sm ? y : y + 1);
  }
  return [...out].sort((a, b) => a - b);
}

/** 你说过这一段哪年开始（有年份的那几句）：{ [key]: { starts, region, said: { key, year, n? }, id } }；几句说得对不上（交不出共同的年份）就不用。 */
export function stageAnchors(episodes, periods = [], nowYear = new Date().getUTCFullYear()) {
  const out = new Map();
  for (const ep of episodes || []) {
    const text = textOf(ep);
    if (!text || !self(ep, text) || ep.ai_excluded) continue;
    const year = eventYearOf(ep, text, nowYear);
    if (!year) continue;
    const hit = SCHOOL_PATTERNS.find(({ re }) => re.test(text));
    const region = regionOf(ep, text, periods, year);
    let key; let starts; let said;
    if (hit) {
      if (!hit.key.endsWith('.start')) continue;
      key = hit.key; starts = [year]; said = { key, year };
    } else {
      const g = gradeOf(text);
      if (!g || (g.regions && !g.regions.includes(region))) continue;
      const cell = region ? lookupBackground({ kind: 'school_system', region, key: g.key }) : null;
      if (!cell) continue;
      key = g.key; starts = stageStartsFor(cell, year, g.n, eventMonthOf(ep)); said = { key, year, n: g.n };
    }
    const prev = out.get(key);
    if (!prev) { out.set(key, { starts: new Set(starts), region, said, id: ep.id }); continue; }
    if (prev.starts.size === 0) continue;
    const both = new Set(starts.filter((s) => prev.starts.has(s)));
    // 交出来更窄的那一句当依据；交不出共同的年份＝说得对不上，这一段不用你说的
    out.set(key, { ...prev, starts: both, ...(both.size && both.size < prev.starts.size ? { said, id: ep.id } : {}), region: prev.region || region });
  }
  return Object.fromEntries([...out.entries()].filter(([, a]) => a.starts.size).map(([k, a]) => [k, { ...a, starts: [...a.starts].sort((x, y) => x - y) }]));
}

const countryOfName = (name) => {
  const cs = [...new Set(detectPlacesInText(String(name ?? '')).map((p) => p?.country).filter(Boolean))];
  return cs.length === 1 ? cs[0] : null;
};
// 「去日本交换」「went to Tokyo」里的地方是去处，不是在哪上的学
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isDestination = (text, name) => Boolean(name) && new RegExp(`(?:去|到|飞|飞往|前往)了?(?:一趟)?\\s*${escape(name)}|\\b(?:to|visited|visiting)\\s+${escape(name)}|${escape(name)}\\s*(?:に|へ)(?:行|旅|留学|交換)`, 'i').test(text);
/**
 * 在哪一地：这句话里的地点（去处不算；剩下的只有一个国家才算，那个国家不在表里就不落）→ 算出来那几年的住处时期 → 长大的地方、出生地。
 * 「大二那年去日本交换了一学期，那时在厦门大学读书」：日本是去处，在厦门上的学。yearsFor(region) 回这一地算出来的年份（住处时期要和它对上）。
 */
function regionFor(ep, text, periods, home, yearsFor) {
  const places = [...(ep?.place?.country ? [{ name: ep.place.name, country: ep.place.country }] : []), ...detectPlacesInText(text)];
  const said = [...new Set(places.filter((p) => p?.country && !isDestination(text, p.name)).map((p) => p.country))];
  if (said.length === 1) return BACKGROUND_REGIONS.includes(said[0]) ? said[0] : null;
  const lived = BACKGROUND_REGIONS.filter((r) => {
    const ys = yearsFor(r);
    return ys.length && (periods || []).some((d) => d?.kind === 'residence' && d.place?.country === r && ys.some((y) => inSpan(d, y)));
  });
  if (lived.length === 1) return lived[0];
  if (lived.length > 1) return null;
  return home.find((r) => BACKGROUND_REGIONS.includes(r)) ?? null;
}

/** 一段年份 → event_time 的形状。学年跨年的读第几年按学年给到月；别的给到年。 */
function spanOf(years, { cell, grade }) {
  const lo = Math.min(...years); const hi = Math.max(...years);
  if (grade && cell?.value?.cohort === 'school_year') {
    const sm = cell.value.start_month;
    return { value: `${lo}-${pad(sm)}`, end: { value: `${hi + 1}-${pad(sm - 1)}`, precision: 'month' }, precision: 'month' };
  }
  return { value: String(lo), ...(hi > lo ? { end: { value: String(hi), precision: 'year' } } : {}), precision: 'year' };
}

/**
 * 每条碎片算出来的那一段：{ [episodeId]: { value, end?, precision, approximate: true, basis } }。算不出的不出。
 * basis＝{ anchor: 'birth'|'said', region, key, n?, birth?, said?, said_id?, grade, as_of, stale? }（basisLines 把它写成一行话）。
 * @param {{ episodes?: object[], birth?: string|object|null, periods?: object[], home?: string[], now?: Date }} input
 *   home：长大的地方、出生地的名字（基础事实的 hometown / birthplace）
 */
export function inferRelativeTimes({ episodes = [], birth = null, periods = [], home = [], now = new Date() } = {}) {
  const nowYear = now.getUTCFullYear();
  const b = birthOf(birth);
  const homeRegions = (home || []).map(countryOfName).filter(Boolean);
  const anchors = stageAnchors(episodes, periods, nowYear);
  const out = {};
  for (const ep of episodes || []) {
    const rel = relativeOf(ep);
    if (!rel) continue;
    const text = textOf(ep);
    const a = anchors[rel.key];
    let years = null; let basis = null; let cell = null;
    // ② 你说过这一段哪年开始：读第几年往后数；「上大学那年」就是那一年（只有开始那一格能这样数）
    if (a && (rel.kind === 'grade' || rel.key.endsWith('.start'))) {
      const region = a.region || regionFor(ep, text, periods, homeRegions, () => a.starts);
      cell = region ? lookupBackground({ kind: 'school_system', region, key: rel.key }) : null;
      if (cell && (!rel.regions || rel.regions.includes(region))) {
        years = rel.kind === 'grade' ? a.starts.map((s) => s + rel.n - 1) : [...a.starts];
        basis = { anchor: 'said', region, key: rel.key, ...(rel.n ? { n: rel.n } : {}), said: a.said, said_id: a.id, grade: cell.grade, as_of: cell.as_of, ...(cell.stale ? { stale: true } : {}) };
      }
    }
    // ① 你认过的出生年 + 那一地的学制
    if (!years && b) {
      const yearsIn = (r) => {
        const c = lookupBackground({ kind: 'school_system', region: r, key: rel.key });
        return c ? stageYearsFor(c, b).map((s) => (rel.kind === 'grade' ? s + rel.n - 1 : s)) : [];
      };
      const region = regionFor(ep, text, periods, homeRegions, yearsIn);
      cell = region && (!rel.regions || rel.regions.includes(region)) ? lookupBackground({ kind: 'school_system', region, key: rel.key }) : null;
      if (cell) {
        years = yearsIn(region);
        basis = { anchor: 'birth', region, key: rel.key, ...(rel.n ? { n: rel.n } : {}), birth: String(b.year), grade: cell.grade, as_of: cell.as_of, ...(cell.stale ? { stale: true } : {}) };
      }
    }
    if (!years?.length) continue;
    if (b && Math.min(...years) < b.year) continue;
    if (Math.max(...years) > nowYear) continue;
    out[ep.id] = { ...spanOf(years, { cell, grade: rel.kind === 'grade' }), approximate: true, basis };
  }
  return out;
}

/** 依据那一行（按你的语言）：「你 1990 年出生；中国大陆一般 18 岁上大学」「你说 2008 年上大学」。认不出回 []。 */
export function basisLines(basis, lang = 'zh') {
  const line = basis ? anchorLine(basis, lang) : '';
  return line ? [line] : [];
}
