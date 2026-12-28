// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 推测的规则一步（MEMORY_UNDERSTANDING_LOOP_2026-11 §4.3 ②「几条拼出来」、§4.5 第 1 步「规则先算，零成本」、§9 P1）。纯函数：
 * 输入是你自己给过的东西（碎片、图鉴卡、时期草稿、画像），输出是每一项的几个候选值和把握——不读别处、不调模型、不落盘。
 *
 * 只推测 §4.2 白名单里的这几项（题库 Q-B-02…06 的去处）：
 *   basics.birth       你说过「我今年 N 岁」这类话 + 说的那一年 → 出生年（差一岁的两个候选，几句话交叉能收窄到一个）；
 *                      「哪年上小学 / 上大学 / 高中毕业」这类话 + 那一地的学制（./background.mjs，P3）也投票
 *   basics.hometown    「老家 / 回家过年 / 小时候 / hometown / 実家」和同一座城一起出现
 *   period.residence   还开着的住处草稿（你说过「搬到…」）；最近三个月碎片里最常出现的城作旁证
 *   period.stage       还开着的工作草稿（你说过「入职…」）
 *   basics.family      图鉴里关系是家人的人物卡
 * 不推测的（§4.2）：健康、宗教、性取向、民族、政治、犯罪记录、生活变故、钱的数额；也不从写法推任何东西。
 * 每条推测至少一条依据（evidence：碎片 / 卡 / 草稿的 id），把握不超过 0.85（§4.3 ② 的上限）。
 * 背景常识只用学制和入学年龄（./background.mjs，§4.7、§9 P3）：只把「哪年上小学」变成出生年、推测带上用了哪一格（background），
 * 问的时候说出来；不拿它猜性别分工、收入、婚育。
 *
 * 这一版是读的时候现算的（同时期草稿），不存：你认了就写进基础事实 / 时期，这一项答过了、推测自然不再出；
 * 你说「不对」记在问答账里，180 天不再拿它问（ask-bank.mjs prefillDenied）。要存的推测层随夜里那一步一起做。
 * 认说法的几样（SCHOOL_PATTERNS、gradeOf、eventYearOf、regionOf…）也给 ./relative-time.mjs 用：没写年份的「大二那年」按你的出生年落到年份上。
 */
import { detectPlacesInText } from '../lib/geo/cities.mjs';
import { BACKGROUND_REGIONS, birthYearsFor, describeCell, gradeCap, lookupBackground } from './background.mjs';

export const GUESS_TARGETS = Object.freeze(['basics.birth', 'basics.hometown', 'period.residence', 'period.stage', 'basics.family']);
export const GUESS_P_MAX = 0.85;
const DAY = 86_400_000;
// 依据在算的时候多留（不截到 5 条）：导入的碎片按原话的日子落档，排不进最新的几条，按资料筛推测时要看得见它（asks.service openGuesses 的 sourceId）。出口照旧截 5 条。
const EVIDENCE_KEEP = 50;

// 家人的关系词（三语，整词）：图鉴卡的 relation 落在这里才算「家里的人」
const FAMILY_RELATIONS = [
  '妈妈', '母亲', '妈', '爸爸', '父亲', '爸', '父母', '老婆', '妻子', '太太', '爱人', '老公', '丈夫', '先生', '儿子', '女儿', '孩子',
  '哥哥', '姐姐', '弟弟', '妹妹', '爷爷', '奶奶', '外公', '外婆', '姥姥', '姥爷',
  'mom', 'mother', 'mum', 'dad', 'father', 'parent', 'wife', 'husband', 'spouse', 'son', 'daughter', 'child', 'kid',
  'brother', 'sister', 'grandma', 'grandmother', 'grandpa', 'grandfather',
  '母', 'お母さん', '父', 'お父さん', '妻', '夫', '息子', '娘', '兄', '姉', '弟', '妹', '祖母', '祖父',
];
const FAMILY_SET = new Set(FAMILY_RELATIONS.map((w) => w.toLowerCase()));
const isFamilyRelation = (rel) => {
  const r = String(rel ?? '').trim().toLowerCase();
  if (!r) return false;
  if (FAMILY_SET.has(r)) return true;
  // 「我妈」「my mom」「母親」这类带前后缀的：去掉常见前缀 / 后缀再比一次
  const bare = r.replace(/^(我的?|my |our )/, '').replace(/(親|さん)$/u, '');
  return FAMILY_SET.has(bare);
};

// 「长大的地方」的上下文词
const HOME_CONTEXT = /老家|家乡|故乡|回家过年|小时候|长大的地方|在.{0,6}长大|hometown|grew up|growing up|back home|実家|地元|故郷|育った/i;
// 「我今年 N 岁」：只认说自己的整句（「我女儿今年 5 岁」不算），岁数 10–99。
// exact：「刚满 / turned / 歳になった」是生日刚过，出生年就是那一年减岁数；别的说法还要算上没过生日的那一年。
const AGE_PATTERNS = [
  { re: /我今年\s*(\d{2})\s*岁/ }, { re: /我(?:已经|都)?(\d{2})岁了/ }, { re: /我(\d{2})周岁/ },
  { re: /我(?:今天|刚)满\s*(\d{2})\s*岁/, exact: true },
  { re: /\bI(?:'m| am) (\d{2}) years? old\b/i }, { re: /\bI(?: just)? turned (\d{2})\b/i, exact: true },
  // 日文只认「私は 30 歳」和句首的「30 歳になった」：「息子は今年 12 歳」「娘が 15 歳になった」不算
  { re: /私は\s*(\d{2})\s*歳/ }, { re: /(?:^|[。、！\s]|今日で|ついに)(\d{2})歳になった/, exact: true },
];

const yearOf = (iso) => {
  const m = typeof iso === 'string' ? /^(\d{4})/.exec(iso) : null;
  return m ? Number(m[1]) : null;
};
const textOf = (ep) => String(ep?.content_raw ?? '');
const round2 = (x) => Math.round(x * 100) / 100;
const cap = (p) => Math.min(GUESS_P_MAX, round2(p));

// 「哪年经过学制的哪一格」：只认说自己的；一句话只取第一个对上的（「2008 年高中毕业，考上了复旦」是同一届，不算两票）
export const SCHOOL_PATTERNS = [
  { key: 'kindergarten.start', re: /\b(?:started|entered|began) kindergarten\b/i },
  { key: 'primary.start', re: /上小学|小学入学|进了?小学|\b(?:started|entered|began) (?:primary|elementary|grade) school\b|\bstarted (?:first|1st) grade\b|小学校に(?:入学|入った|上がった)|小学校入学/i },
  { key: 'lower_secondary.start', re: /上初中|初中入学|进了?初中|上中学|中学入学|进了?中学|\b(?:started|entered|began) (?:middle|secondary|junior high) school\b|中学校?に(?:入学|入った|上がった)/i },
  { key: 'high.start', re: /上高中|高中入学|进了?高中|\b(?:started|entered|began) high school\b|高校に(?:入学|入った|上がった)|高校入学/i },
  { key: 'post_secondary.start', re: /(?:进|上|读)了?[^，。,.]{0,12}(?:初级学院|理工学院|工艺教育学院)|\b(?:started|entered|went to) (?:a )?(?:junior college|polytechnic)\b/i },
  { key: 'high.end', re: /高中毕业|毕业于[^，。,.]{0,12}高中|\b(?:graduated (?:from )?|finished )high school\b|高校を卒業|高校卒業/i },
  { key: 'university.start', re: /上大学|大学入学|考上了?[^，。,.]{0,12}大学|(?:进|上)了?[^，。,.当任]{0,12}大学(?!工作|当|任|做)|\b(?:started|entered|went to|began) (?:university|college)\b|大学に(?:入学|入った|進学)|大学入学/i },
  { key: 'university.end', re: /大学毕业|本科毕业|毕业于[^，。,.]{0,12}大学|\bgraduated (?:from )?(?:university|college)\b|大学を卒業|大学卒業/i },
  { key: 'service.start', re: /服兵役|入伍|去当兵|国民服役|\b(?:started|began|did) (?:my )?(?:national service|NS)\b|\benlisted\b/i },
];
// 「那一年读第几年」（§4.3 ② 的例子「2010 年大三」）：key＝那一段开始的那一格，n＝第几年，max＝这一段最多几年。
// 一句只取第一个对上的；「哪年上小学」那一组先认，没对上才认这一组。regions：只在这几地说得通的写法（新加坡的 Primary 3 / Sec 2 / JC1）。
// 短写的「大一 / 高一 / 初一」容易撞别的词（「大一点」「提高一下」「大年初一」），只在前面是「读 / 上 / 我 / 年…」或后面是「那年 / 的时候」时才认。
const NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, '１': 1, '２': 2, '３': 3, '４': 4, '５': 5, '６': 6 };
const numOf = (s) => NUM[s] ?? Number(s);
const ZH_STAGE = { 小学: 'primary.start', 初中: 'lower_secondary.start', 初: 'lower_secondary.start', 高中: 'high.start', 高: 'high.start', 大学: 'university.start', 大: 'university.start' };
const JA_STAGE = { 小学: 'primary.start', 中学: 'lower_secondary.start', 高校: 'high.start', 大学: 'university.start' };
const EN_STAGE = (s) => (/high/i.test(s) ? 'high.start' : 'university.start');
const EN_CLASS = { freshman: 1, sophomore: 2, junior: 3, senior: 4 };
const EN_ORD = { first: 1, second: 2, third: 3, fourth: 4 };
const STAGE_MAX = { 'primary.start': 6, 'lower_secondary.start': 3, 'high.start': 3, 'university.start': 4 };
const ZH_SHORT_NOT = '(?![岁点些倍号圈轮届级个元十百千万])';
const GRADE_PATTERNS = [
  { re: /(小学|初中|高中|大学)\s*([一二三四五六1-6])\s*年级/, read: (m) => ({ key: ZH_STAGE[m[1]], n: numOf(m[2]) }) },
  { re: new RegExp(`(?:读|念|上|在读|是|我|年)\\s*(大|高)([一二三四])${ZH_SHORT_NOT}`), read: (m) => ({ key: ZH_STAGE[m[1]], n: numOf(m[2]) }) },
  { re: /(?:读|念|上|在读)\s*初([一二三])(?![岁点些号])/, read: (m) => ({ key: ZH_STAGE.初, n: numOf(m[1]) }) },
  { re: /(大|高|初)([一二三四])(?:那年|那一年|那会儿?|上学期|下学期|暑假|寒假)|(大|高)([一二三四])的时候/, read: (m) => ({ key: ZH_STAGE[m[1] || m[3]], n: numOf(m[2] || m[4]) }) },
  // 日文「大学3年生」「高校2年の夏」：汉数字只认带「生」的（中文「大学四年我都在…」是四年的长度，不是第四年）
  { re: /(小学|中学|高校|大学)校?\s*(?:([1-6１-６])\s*年(?=生|の|次|目|[、。,.\s]|$)|([一二三四五六])年生)/, read: (m) => ({ key: JA_STAGE[m[1]], n: numOf(m[2] || m[3]) }) },
  { re: /\b(freshman|sophomore|junior|senior)(?: year)?\s+(?:of|in|at)\s+(high school|college|university|uni)\b/i, read: (m) => ({ key: EN_STAGE(m[2]), n: EN_CLASS[m[1].toLowerCase()] }) },
  { re: /\b(first|second|third|fourth)[- ]year\s+(?:(?:of|at|in)\s+)?(?:university|college|uni)\b/i, read: (m) => ({ key: 'university.start', n: EN_ORD[m[1].toLowerCase()] }) },
  { re: /\byear\s+([1-4])\s+(?:of|at|in)\s+(?:university|college|uni)\b/i, read: (m) => ({ key: 'university.start', n: Number(m[1]) }) },
  // 一年级算起的年级（美国、中国大陆、日本都是 6 岁上一年级、一路数到 12）：9th grade＝上小学那一格往后数 8 年
  { re: /\b([1-9]|1[0-2])(?:st|nd|rd|th)\s+grade\b|\bin\s+grade\s+([1-9]|1[0-2])\b/i, read: (m) => ({ key: 'primary.start', n: Number(m[1] || m[2]), max: 12 }), regions: ['US', 'CN', 'JP'] },
  { re: /\b(?:Primary|Pri)\s*([1-6])\b/i, read: (m) => ({ key: 'primary.start', n: Number(m[1]) }), regions: ['SG'] },
  { re: /\b(?:Secondary|Sec)\s*([1-5])\b/i, read: (m) => ({ key: 'lower_secondary.start', n: Number(m[1]), max: 5 }), regions: ['SG'] },
  { re: /\bJC\s?([12])\b/, read: (m) => ({ key: 'post_secondary.start', n: Number(m[1]), max: 2 }), regions: ['SG'] },
];
/** 这一句是不是「那一年读第几年」：{ key, n, regions? }；第几年超出这一段的年数（「高四」「大学 6 年级」）不算。 */
export function gradeOf(text) {
  for (const p of GRADE_PATTERNS) {
    const m = p.re.exec(text);
    if (!m) continue;
    const g = p.read(m);
    const max = g.max ?? STAGE_MAX[g.key];
    return g.key && Number.isInteger(g.n) && g.n >= 1 && g.n <= max ? { key: g.key, n: g.n, regions: p.regions } : null;
  }
  return null;
}
/** 那件事在哪个月（只认到月以内的 event_time：日、月、季、学期；整理时推的不算，推测不当锚点）。学年跨年的地方要靠它分清是哪一学年。 */
export function eventMonthOf(ep) {
  const t = ep?.event_time;
  if (!t?.value || t.guessed === true || !['day', 'month', 'season', 'term'].includes(t.precision)) return null;
  const m = /^\d{4}-(\d{2})/.exec(t.value);
  return m ? Number(m[1]) : null;
}
/**
 * 读第 n 年的那一年 → 这一段是哪年开始的：一届一个出生年的（1 月开学）＝那一年 −（n − 1）；学年跨年的，月份知道就分清是哪一学年，
 * 不知道就两个都算（「2010 年大三」在 9 月开学的地方：2008 或 2007 年入学）。
 */
export function stageStartsFor(cell, year, n, month) {
  if (cell.value.cohort !== 'school_year') return [year - (n - 1)];
  if (month) return [(month >= cell.value.start_month ? year : year - 1) - (n - 1)];
  return [year - (n - 1), year - n];
}

// 说的是家里别人（抽取没标主语时的兜底）：这句不拿来推你的出生年
export const OTHER_PERSON = /女儿|儿子|孩子|闺女|弟弟|妹妹|哥哥|姐姐|老婆|老公|妻子|丈夫|\bmy (?:son|daughter|kid|child|children|brother|sister|wife|husband)\b|息子|娘が|娘は|子ども|子供/i;
const SAID_MAX = 40;

/** 那件事是哪一年：碎片的 event_time（整理时推的不算），没有就取句子里唯一的一个年份（两个以上不猜）。 */
export function eventYearOf(ep, text, nowYear) {
  const v = ep?.event_time?.guessed === true ? null : yearOf(ep?.event_time?.value);
  if (v) return v;
  const ys = [...new Set([...text.matchAll(/(?<!\d)((?:19|20)\d{2})(?!\d)/g)].map((m) => Number(m[1])))].filter((y) => y >= 1930 && y <= nowYear);
  return ys.length === 1 ? ys[0] : null;
}
export const inSpan = (d, y) => {
  const a = yearOf(d?.start?.value); const b = d?.end?.value ? yearOf(d.end.value) : null;
  return a != null && a <= y && (b == null || y <= b);
};
/** 在哪一地上的学：那句话里的地点（抽取落的、正文认出的，只有一个国家才算）→ 那一年的住处草稿。表里没有的地区不推。 */
export function regionOf(ep, text, drafts, year) {
  const pick = (cs) => (cs.length === 1 && BACKGROUND_REGIONS.includes(cs[0]) ? cs[0] : null);
  if (ep?.place?.country) return pick([ep.place.country]);
  const said = [...new Set(detectPlacesInText(text).map((pl) => pl?.country).filter(Boolean))];
  if (said.length) return pick(said);
  return pick([...new Set((drafts || []).filter((d) => d?.kind === 'residence' && d.place?.country && inSpan(d, year)).map((d) => d.place.country))]);
}

/**
 * 出生年：每句「我今年 N 岁」投给两个年份（还没过生日差一岁）；每句「哪年上小学 / 大学毕业」按那一地的学制投一到两个年份（同一格同一年只算一票）。
 * 几条交叉，票数最多的那几个年份。只靠学制推出来的，把握不超过那一格等级的上限（background.mjs gradeCap；过期的格按「估的」算）。
 */
export function guessBirth(episodes, drafts = [], now = new Date()) {
  const nowYear = now.getUTCFullYear();
  // 每个年份：投票的键（同一句「我今年 N 岁」一票；学制同一格同一年一票）、依据、用到的学制格；hasAge＝有没有直接说过岁数
  const votes = new Map();
  const vote = (y, key, epId, bg = null) => {
    if (y < 1920 || y > nowYear - 5) return;
    const v = votes.get(y) || { keys: new Set(), evidence: [], background: [], hasAge: false };
    v.keys.add(key); v.evidence.push(epId);
    if (bg) v.background.push(bg); else v.hasAge = true;
    votes.set(y, v);
  };
  for (const ep of episodes) {
    const text = textOf(ep);
    // 抽取 v2 标了主语的是在说别人（主语只在不是你本人时才落键）
    if (!text || ep.subject) continue;
    let aged = false;
    for (const { re, exact } of AGE_PATTERNS) {
      const m = re.exec(text);
      if (!m) continue;
      const age = Number(m[1]);
      const said = yearOf(ep.created_at);
      if (!said || age < 10 || age > 99) break;
      for (const y of exact ? [said - age] : [said - age, said - age - 1]) vote(y, `age:${ep.id}`, ep.id);
      aged = true;
      break;
    }
    if (aged || OTHER_PERSON.test(text)) continue;
    const hit = SCHOOL_PATTERNS.find(({ re }) => re.test(text));
    const gr = hit ? null : gradeOf(text);
    const key = hit?.key ?? gr?.key;
    if (!key) continue;
    const year = eventYearOf(ep, text, nowYear);
    const region = year ? regionOf(ep, text, drafts, year) : null;
    if (gr?.regions && !gr.regions.includes(region)) continue;
    const cell = region ? lookupBackground({ kind: 'school_system', region, key }) : null;
    if (!cell) continue;
    const bg = { kind: 'school_system', region, key, ...(gr ? { n: gr.n } : {}), grade: cell.grade, as_of: cell.as_of, source: cell.source, ...(cell.stale ? { stale: true } : {}),
      year, said: text.replace(/\s+/g, ' ').trim().slice(0, SAID_MAX), basis: describeCell(region, key) };
    if (!gr) {
      for (const y of birthYearsFor(cell, year)) vote(y, `school:${region}:${key}:${year}`, ep.id, bg);
      continue;
    }
    // 读第几年：先倒推这一段哪年开始，再按开始那一格投；同一句话（同一格、第几年、同一年同一月）只算一票
    const month = eventMonthOf(ep);
    const ys = new Set(stageStartsFor(cell, year, gr.n, month).flatMap((s) => birthYearsFor(cell, s)));
    for (const y of ys) vote(y, `grade:${region}:${key}:${gr.n}:${year}:${month ?? ''}`, ep.id, bg);
  }
  if (!votes.size) return null;
  const top = Math.max(...[...votes.values()].map((v) => v.keys.size));
  const best = [...votes.entries()].filter(([, v]) => v.keys.size === top).map(([y]) => y).sort((a, b) => b - a);
  // 一句话：两个年份各一半；两条以上交叉到一个年份：0.85；交叉不到一个：平分。只靠学制的：不超过那一格等级的上限
  const crossed = best.length === 1 && top >= 2;
  const ceiling = Math.min(...best.map((y) => {
    const v = votes.get(y);
    return v.hasAge ? GUESS_P_MAX : Math.min(...v.background.map((b) => gradeCap(b.grade, b.stale)));
  }));
  const p = crossed ? GUESS_P_MAX : Math.min(0.9 / best.length, ceiling);
  const bgKeys = new Set();
  const background = best.flatMap((y) => votes.get(y).background)
    .filter((b) => { const k = `${b.region}:${b.key}:${b.n ?? 0}:${b.year}`; if (bgKeys.has(k)) return false; bgKeys.add(k); return true; });
  return {
    target: 'basics.birth',
    options: best.slice(0, 3).map((y) => ({ value: String(y), display: String(y), p: cap(p) })),
    evidence: [...new Set(best.flatMap((y) => votes.get(y).evidence))].slice(0, EVIDENCE_KEEP).map((id) => ({ kind: 'episode', id })),
    ...(background.length ? { background } : {}),
  };
}

/**
 * 一条碎片里提到的城：抽取 v2 落的地点（place）在前，再加正文里认出来的。按城去重（「厦门」「Xiamen」是同一座），
 * label 是你自己的写法——拉丁字母的认出来是小写，用城的标准名；中日文用原词（问你、写进基础事实都用它）。
 */
function citiesOf(ep) {
  const out = new Map();
  const add = (city, surface) => {
    if (!city || out.has(city)) return;
    const s = String(surface || '').trim();
    out.set(city, /[^\x00-\x7f]/.test(s) ? s : city);
  };
  if (ep?.place?.city) add(ep.place.city, ep.place.name);
  for (const pl of detectPlacesInText(textOf(ep))) add(pl?.city || pl?.name, pl?.name);
  return [...out.entries()].map(([city, label]) => ({ city, label }));
}
/** 同一座城被说过的几种写法里，最常用的那个。 */
const labelOf = (labels) => [...labels.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
const bump = (m, k, by = 1) => m.set(k, (m.get(k) || 0) + by);

/** 长大的地方：和「老家 / 小时候 / hometown」一起出现的城，次数最多的那座（至少两次才算拼出来）。 */
export function guessHometown(episodes) {
  const count = new Map(); const evidence = new Map(); const labels = new Map();
  for (const ep of episodes) {
    const text = textOf(ep);
    if (!text || ep.subject || !HOME_CONTEXT.test(text)) continue;
    for (const { city, label } of citiesOf(ep)) {
      bump(count, city);
      evidence.set(city, [...(evidence.get(city) || []), ep.id]);
      if (!labels.has(city)) labels.set(city, new Map());
      bump(labels.get(city), label);
    }
  }
  const ranked = [...count.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return null;
  const total = ranked.reduce((s, [, n]) => s + n, 0);
  return {
    target: 'basics.hometown',
    options: ranked.slice(0, 3).map(([city, n]) => {
      const label = labelOf(labels.get(city));
      return { value: { hometown: label }, display: label, p: cap((n / total) * Math.min(1, 0.55 + 0.1 * n)) };
    }),
    evidence: (evidence.get(ranked[0][0]) || []).slice(0, EVIDENCE_KEEP).map((id) => ({ kind: 'episode', id })),
  };
}

/** 现在住的城：还开着的住处草稿里开始得最晚的那段；最近三个月碎片里它也最常出现，把握往上提。 */
export function guessResidence(episodes, drafts = [], now = new Date()) {
  const open = drafts.filter((d) => d?.kind === 'residence' && !d.end && d.start?.value).sort((a, b) => b.start.value.localeCompare(a.start.value))[0];
  const recent = new Map(); const recentIds = new Map(); const labels = new Map();
  for (const ep of episodes) {
    if (now.getTime() - Date.parse(ep.created_at || 0) > 90 * DAY) continue;
    const text = textOf(ep);
    if (!text || HOME_CONTEXT.test(text)) continue;
    for (const { city, label } of citiesOf(ep)) {
      bump(recent, city);
      recentIds.set(city, [...(recentIds.get(city) || []), ep.id]);
      if (!labels.has(city)) labels.set(city, new Map());
      bump(labels.get(city), label);
    }
  }
  const total = [...recent.values()].reduce((s, n) => s + n, 0);
  const [topCity, topN] = [...recent.entries()].sort((a, b) => b[1] - a[1])[0] || [null, 0];
  if (open) {
    const city = open.place?.name || open.label;
    const corroborated = topCity && (topCity === city || labels.get(topCity)?.has(city)) && topN >= 2;
    return {
      target: 'period.residence',
      options: [{ value: { city, since: open.start.value.slice(0, 4) }, display: city, p: corroborated ? GUESS_P_MAX : 0.75 }],
      evidence: [{ kind: 'period_draft', id: open.id }, ...(open.sources || []).slice(0, EVIDENCE_KEEP).map((id) => ({ kind: 'episode', id }))],
    };
  }
  // 没有搬家草稿：只有最近三个月反复出现、占一大半的城才算
  if (topCity && topN >= 3 && topN / total >= 0.6) {
    return {
      target: 'period.residence',
      options: [{ value: { city: labelOf(labels.get(topCity)) }, display: labelOf(labels.get(topCity)), p: cap(0.5 * (topN / total) + 0.1) }],
      evidence: (recentIds.get(topCity) || []).slice(0, EVIDENCE_KEEP).map((id) => ({ kind: 'episode', id })),
    };
  }
  return null;
}

/** 现在在做什么：还开着的工作草稿（你说过「入职 / 加入了…」）。 */
export function guessStage(drafts = []) {
  const open = drafts.filter((d) => d?.kind === 'work' && !d.end && d.start?.value).sort((a, b) => b.start.value.localeCompare(a.start.value))[0];
  if (!open) return null;
  return {
    target: 'period.stage',
    options: [{ value: { label: open.label, since: open.start.value.slice(0, 4), kind: 'work' }, display: open.label, p: 0.7 }],
    evidence: [{ kind: 'period_draft', id: open.id }, ...(open.sources || []).slice(0, EVIDENCE_KEEP).map((id) => ({ kind: 'episode', id }))],
  };
}

/** 家里有谁：图鉴里关系是家人的人物卡（最多 8 张，按提到的次数排）。 */
export function guessFamily(entities = []) {
  const fam = entities
    .filter((e) => e && e.entity_type === 'person' && e.name && e.ai_excluded !== true && isFamilyRelation(e.relation))
    .sort((a, b) => (b.interaction_count || 0) - (a.interaction_count || 0))
    .slice(0, 8);
  if (!fam.length) return null;
  const value = fam.map((e) => ({ name: e.name, relation: e.relation, entity_id: e.id }));
  return {
    target: 'basics.family',
    // 显示按人给（名字、关系），括号怎么写由用到的那一处按语言定（ask-bank.mjs joinDisplay）
    options: [{ value, display: fam.map((e) => ({ name: e.name, ...(e.relation && e.relation !== e.name ? { relation: e.relation } : {}) })), p: 0.8 }],
    evidence: fam.map((e) => ({ kind: 'entity', id: e.id })),
  };
}

/**
 * 全部推测：{ [target]: { target, options: [{ value, display, p }], evidence } }。依据里没有你自己给过的东西的不出（§4.3 规矩）。
 * @param {{ episodes?: object[], entities?: object[], drafts?: object[], now?: Date }} input
 */
export function deriveGuesses({ episodes = [], entities = [], drafts = [], now = new Date() } = {}) {
  const out = {};
  for (const g of [guessBirth(episodes, drafts, now), guessHometown(episodes), guessResidence(episodes, drafts, now), guessStage(drafts), guessFamily(entities)]) {
    if (!g || !g.options?.length || !g.evidence?.length) continue;
    out[g.target] = g;
  }
  return out;
}
