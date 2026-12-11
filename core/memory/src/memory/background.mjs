// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 背景常识：学制和入学年龄（MEMORY_UNDERSTANDING_LOOP_2026-11 §4.7、§9 P3「记忆这一半」）。纯数据 + 一个查法，不出网、不带人。
 *
 * 只做两件事（§4.7）：把「哪年上小学 / 哪年大学毕业」这类相对时间变成出生年的区间，给题目备选项；问法里用到要说出来。
 * 不拿它猜性别分工、收入、婚育选择。
 *
 * 数从哪来（每一格都带等级和出处，等级照世界数据的五个名：统计 / 摘要 / 换算 / 借 / 估的）：
 *   新加坡、美国、日本  {SG,US,JP}.md 的「学制和年龄」一节（11 月第二轮核过）
 *   中国大陆            「2b 入学年龄」（义务教育法第十一条，6 周岁入学）；
 *                       初中以后的年龄核数稿里没有，按 6-3-3-4 的通行做法写成「估的」
 *
 * 查法照 §4.7.1 公共数据查询口的形状：lookupBackground({ kind, region, key }) → { value, grade, source, as_of, stale }。
 * 11-28 起先问家里的公共数据模块（§4.7.2，#380）：../commons/index.mjs 的 lookup——旧树是 src/commons/index.mjs，
 * 新树是记忆的适配器（读宿主给的 commons 端口）。commons 不在（新树没给端口、没绑宿主）才退回下面这张表；
 * 这张表和 commons 那张逐格相同（commons 的 test/data.test.mjs、旧树 test/commons.test.mjs 两处钉着）。地区名和说法留在这里。
 */
import { lookup as commonsLookup } from '../commons/index.mjs';

/**
 * 等级：世界数据的五个名，键照世界的 MARKS（world/engine/src/kit/rules/params/format.mjs：stat / summary / converted / borrowed / estimated），
 * 换成 commons.lookup 以后回的也是这几个，存下的推测不用迁。cap＝只靠这一格推出来的推测，把握最多到多少（几条依据交叉到一个年份时另算）。
 */
export const GRADES = Object.freeze({
  stat: { zh: '统计', cap: 0.7 },
  summary: { zh: '摘要', cap: 0.7 },
  converted: { zh: '换算', cap: 0.6 },
  borrowed: { zh: '借', cap: 0.5 },
  estimated: { zh: '估的', cap: 0.5 },
});

/**
 * 学年怎么分届：
 *   calendar     学年从 1 月开始，同一届就是同一个出生年（新加坡：7 岁那年的 1 月上小学）→ 出生年＝那一年 − 岁数
 *   school_year  学年从 4 月 / 9 月开始，一届跨两个出生年（日本 4 月 2 日、美国和中国大陆约 9 月 1 日为界）→ 出生年是相邻的两个
 */
const AS_OF = '2026-11';
const SRC = {
  SG: 'regions-draft/SG.md §7.4',
  SG_NS: 'regions-draft/SG.md §7.1 甲',
  US: 'regions-draft/US.md 学制和年龄',
  JP: 'regions-draft/JP.md 学制和年龄',
  CN: 'verify/B/result.md 2b 入学年龄（义务教育法第十一条）',
  CN_EST: '6-3-3-4 学制的通行做法（核数稿里没有，未核）',
};

/**
 * key：primary.start 上小学 · lower_secondary.start 上初中（新加坡的中学、美国的 middle school、日本的中学）· high.start 上高中 ·
 * high.end 高中毕业（新加坡是初级学院毕业、高级水准会考）· post_secondary.start 新加坡上初级学院 / 理工学院 ·
 * university.start 上大学 · university.end 大学毕业 · service.start 新加坡去服役 · kindergarten.start 美国上学前班。
 * ages：一个或几个岁数（新加坡男生先服役两年，上大学的岁数有两个，性别不知道就两个都给）。
 */
export const SCHOOL_SYSTEMS = Object.freeze({
  SG: Object.freeze({
    name: { zh: '新加坡', en: 'Singapore', ja: 'シンガポール' }, cohort: 'calendar', start_month: 1,
    keys: Object.freeze({
      'primary.start': { ages: [7], grade: 'summary', source: SRC.SG },
      'primary.end': { ages: [12], grade: 'summary', source: SRC.SG },
      'lower_secondary.start': { ages: [13], grade: 'converted', source: SRC.SG },
      'lower_secondary.end': { ages: [16], grade: 'summary', source: SRC.SG },
      'post_secondary.start': { ages: [17], grade: 'converted', source: SRC.SG },
      'high.end': { ages: [18], grade: 'summary', source: SRC.SG },
      'service.start': { ages: [18], grade: 'summary', source: SRC.SG_NS },
      'university.start': { ages: [19, 21], grade: 'converted', source: SRC.SG },
    }),
  }),
  US: Object.freeze({
    name: { zh: '美国', en: 'the US', ja: 'アメリカ' }, cohort: 'school_year', start_month: 9,
    keys: Object.freeze({
      'kindergarten.start': { ages: [5], grade: 'summary', source: SRC.US },
      'primary.start': { ages: [6], grade: 'summary', source: SRC.US },
      'lower_secondary.start': { ages: [11], grade: 'converted', source: SRC.US },
      'high.start': { ages: [14], grade: 'converted', source: SRC.US },
      'high.end': { ages: [18], grade: 'summary', source: SRC.US },
      'university.start': { ages: [18], grade: 'converted', source: SRC.US },
      'university.end': { ages: [22], grade: 'summary', source: SRC.US },
    }),
  }),
  JP: Object.freeze({
    name: { zh: '日本', en: 'Japan', ja: '日本' }, cohort: 'school_year', start_month: 4,
    keys: Object.freeze({
      'primary.start': { ages: [6], grade: 'summary', source: SRC.JP },
      'lower_secondary.start': { ages: [12], grade: 'converted', source: SRC.JP },
      'high.start': { ages: [15], grade: 'converted', source: SRC.JP },
      'high.end': { ages: [18], grade: 'estimated', source: SRC.JP },
      'university.start': { ages: [18], grade: 'converted', source: SRC.JP },
      'university.end': { ages: [22], grade: 'estimated', source: SRC.JP },
    }),
  }),
  CN: Object.freeze({
    name: { zh: '中国大陆', en: 'mainland China', ja: '中国本土' }, cohort: 'school_year', start_month: 9,
    keys: Object.freeze({
      'primary.start': { ages: [6], grade: 'summary', source: SRC.CN },
      'lower_secondary.start': { ages: [12], grade: 'estimated', source: SRC.CN_EST },
      'high.start': { ages: [15], grade: 'estimated', source: SRC.CN_EST },
      'high.end': { ages: [18], grade: 'estimated', source: SRC.CN_EST },
      'university.start': { ages: [18], grade: 'estimated', source: SRC.CN_EST },
      'university.end': { ages: [22], grade: 'estimated', source: SRC.CN_EST },
    }),
  }),
});

export const BACKGROUND_REGIONS = Object.freeze(Object.keys(SCHOOL_SYSTEMS));

/**
 * 查一格（§4.7.1 的形状）。只认登记过的种类、记忆说得出名字的四地；不带用户、不带原话。查不到回 null。
 * school_system 的 value＝{ ages, cohort, start_month }。先问 commons（过期的格回旧值、stale 为真、那边排进重查）；
 * commons 不在才查这里的表（静态表不过期，stale 总是 false）。commons 在、但没有这一格，回 null，不退回这里的表。
 * @param {{ kind: string, region: string, key: string }} q
 */
export function lookupBackground({ kind, region, key } = {}) {
  if (kind !== 'school_system') return null;
  const r = String(region || '').toUpperCase();
  if (!SCHOOL_SYSTEMS[r] || typeof key !== 'string') return null;
  let a;
  // undefined＝commons 不在（新树的适配器没拿到端口）；抛了也当不在，推测照旧
  try { a = commonsLookup({ kind, region: r, key }); } catch { a = undefined; }
  if (a === undefined) return localBackground({ kind, region: r, key });
  const v = a?.value;
  if (!v || !Array.isArray(v.ages) || !v.ages.length) return null;
  return {
    value: { ages: [...v.ages], cohort: v.cohort, start_month: v.start_month },
    grade: a.grade, source: a.source, as_of: a.as_of, stale: Boolean(a.stale),
  };
}

/** 记忆自己那张表（commons 不在时的退路；对拍测试也读它）。 */
export function localBackground({ kind, region, key } = {}) {
  if (kind !== 'school_system') return null;
  const sys = SCHOOL_SYSTEMS[String(region || '').toUpperCase()];
  const cell = sys?.keys[key];
  if (!cell) return null;
  return {
    value: { ages: [...cell.ages], cohort: sys.cohort, start_month: sys.start_month },
    grade: cell.grade, source: cell.source, as_of: AS_OF, stale: false,
  };
}

/**
 * 那一年经过这一格的人，出生在哪几年：一届只有一个出生年的（calendar）＝年份 − 岁数；跨两个出生年的（school_year）再加早一年的那个。
 * 几个岁数（新加坡男女上大学差两年）各算一遍。回 [{ year }] 按年份从晚到早，去重。
 */
export function birthYearsFor(cell, eventYear) {
  if (!cell?.value || !Number.isInteger(eventYear)) return [];
  const out = new Set();
  for (const age of cell.value.ages) {
    out.add(eventYear - age);
    if (cell.value.cohort === 'school_year') out.add(eventYear - age - 1);
  }
  return [...out].sort((a, b) => b - a);
}

/** 只靠这一格推出来的推测，把握最多到多少（GRADES 的 cap）；过期的格（stale）按「估的」的上限算（§4.7.1 第 2 条：可信降一档）。 */
export const gradeCap = (grade, stale = false) => Math.min(GRADES[grade]?.cap ?? GRADES.estimated.cap, stale ? GRADES.estimated.cap : 1);

/** 这一格用中文怎么说（给模型的那一段用：「新加坡一般 7 岁那年的 1 月上小学」）。模型照用户的语言转述。 */
const KEY_ZH = Object.freeze({
  'kindergarten.start': '上学前班', 'primary.start': '上小学', 'primary.end': '小学毕业',
  'lower_secondary.start': '上初中', 'lower_secondary.end': '中学毕业', 'high.start': '上高中', 'high.end': '高中毕业',
  'post_secondary.start': '上初级学院或理工学院', 'university.start': '上大学', 'university.end': '大学毕业', 'service.start': '去服役',
});
/**
 * 画像里推测下面那一行依据（11-28 用户从三案里选「你说的年份 + 那里一般几岁」）：
 *   zh「你说 2002 年上小学；新加坡一般 7 岁上小学」  en "You said you started primary school in 2002; in Singapore that's usually at 7"
 *   ja「2002 年に小学校に入学とのこと。シンガポールではふつう 7 歳で入学」
 * 读第几年的（b.n）：「你说 2010 年读大学 3 年级；中国大陆一般 18 岁上大学」。不带你说过的原话（那是给模型的）；认不出回 ''。
 * @param {{ region: string, key: string, year: number, n?: number }} b  推测里的一条 background
 * @param {'zh'|'en'|'ja'} lang
 */
export function basisLine(b, lang = 'zh') {
  const sys = SCHOOL_SYSTEMS[b?.region];
  const cell = sys && Number.isInteger(b.year) ? lookupBackground({ kind: 'school_system', region: b.region, key: b.key })?.value : null;
  if (!cell) return '';
  const L = lang === 'en' || lang === 'ja' ? lang : 'zh';
  const w = WORDS[L];
  const stage = w.stage(b.region, b.key);
  if (!stage) return '';
  const sgUni = b.region === 'SG' && b.key === 'university.start';
  const age = sgUni ? w.sgUni : cell.ages.join(w.or);
  const region = sys.name[L];
  if (Number.isInteger(b.n)) return w.grade({ year: b.year, region, age, sgUni, stage, label: w.gradeLabel(b.region, b.key, b.n, stage) });
  return w.cell({ year: b.year, region, age, sgUni, did: w.did(b.region, b.key, stage), key: b.key });
}
const END = (key) => key.endsWith('.end');
// 中日文只在数字、拉丁字母前空一格（「一般 7 岁」「一般女生 19 岁」「读 9 年级」「年に A レベル」）
const sp = (s) => (/^[\dA-Za-z]/.test(s) ? ' ' : '');
const WORDS = {
  zh: {
    or: ' 或 ', sgUni: '女生 19 岁、男生服役后 21',
    stage: (r, k) => (r === 'SG' && k === 'lower_secondary.start' ? '上中学' : r === 'SG' && k === 'high.end' ? '考完高级水准会考' : KEY_ZH[k]),
    did: (r, k, stage) => stage,
    gradeLabel: (r, k, n) => {
      if (k === 'primary.start') return n > 6 ? `${n} 年级` : `小学 ${n} 年级`;
      if (k === 'lower_secondary.start') return `${r === 'SG' ? '中学' : '初中'} ${n} 年级`;
      if (k === 'post_secondary.start') return `初级学院 ${n} 年级`;
      return `${k === 'high.start' ? '高中' : '大学'} ${n} 年级`;
    },
    cell: ({ year, region, age, did }) => `你说 ${year} 年${did}；${region}一般${sp(age)}${age} 岁${did}`,
    grade: ({ year, region, age, stage, label }) => `你说 ${year} 年读${sp(label)}${label}；${region}一般${sp(age)}${age} 岁${stage}`,

    // 没写年份的那一句落到哪一年（anchorLine）：中文现在时和过去一样
    does: (r, k, stage) => WORDS.zh.did(r, k, stage),
    born: ({ birth, region, age, does }) => `你 ${birth} 年出生；${region}一般${sp(age)}${age} 岁${does}`,
    said: ({ year, did }) => `你说 ${year} 年${did}`,
    saidGrade: ({ year, label }) => `你说 ${year} 年读${sp(label)}${label}`,
  },
  en: {
    or: ' or ', sgUni: '19, or 21 for men after National Service',
    stage: (r, k) => {
      const s = k.split('.')[0];
      if (s === 'primary') return r === 'US' || r === 'JP' ? 'elementary school' : 'primary school';
      if (s === 'lower_secondary') return r === 'US' ? 'middle school' : r === 'SG' ? 'secondary school' : 'junior high school';
      return { kindergarten: 'kindergarten', high: 'high school', post_secondary: 'junior college or polytechnic', university: 'university', service: 'National Service' }[s] || '';
    },
    did: (r, k, stage) => {
      if (k === 'high.end') return r === 'SG' ? 'took your A-Levels' : 'graduated from high school';
      if (k === 'university.end') return 'graduated from university';
      if (END(k)) return `finished ${stage}`;
      return `started ${stage}`;
    },
    gradeLabel: (r, k, n, stage) => {
      if (r === 'SG' && k === 'primary.start') return `Primary ${n}`;
      if (r === 'SG' && k === 'lower_secondary.start') return `Secondary ${n}`;
      if (k === 'post_secondary.start') return `JC${n}`;
      if (k === 'primary.start') return `grade ${n}`;
      return `year ${n} of ${stage}`;
    },
    cell: ({ year, region, age, did }) => `You said you ${did} in ${year}; in ${region} that's usually at ${age}`,
    grade: ({ year, region, age, stage, label }) => `You said you were in ${label} in ${year}; in ${region}, ${stage} usually starts at ${age}`,

    does: (r, k, stage) => {
      if (k === 'high.end') return r === 'SG' ? 'take the A-Levels' : 'graduate from high school';
      if (k === 'university.end') return 'graduate from university';
      if (k === 'service.start') return 'start National Service';
      if (END(k)) return `finish ${stage}`;
      return `start ${stage}`;
    },
    born: ({ birth, region, age, does }) => `You were born in ${birth}; in ${region}, people usually ${does} at ${age}`,
    said: ({ year, did }) => `You said you ${did} in ${year}`,
    saidGrade: ({ year, label }) => `You said you were in ${label} in ${year}`,
  },
  ja: {
    or: 'か', sgUni: '19 歳、男性は兵役のあと 21',
    stage: (r, k) => {
      const s = k.split('.')[0];
      if (s === 'lower_secondary') return r === 'SG' ? 'セカンダリースクール' : '中学校';
      return { kindergarten: 'キンダーガーテン', primary: '小学校', high: '高校', post_secondary: 'ジュニアカレッジかポリテクニック', university: '大学', service: '兵役' }[s] || '';
    },
    did: (r, k, stage) => {
      if (k === 'service.start') return '兵役に就いた';
      if (k === 'high.end' && r === 'SG') return 'A レベル試験を終えた';
      if (END(k)) return `${stage}を卒業`;
      return `${stage}に入学`;
    },
    gradeLabel: (r, k, n) => {
      if (k === 'primary.start') return n > 6 ? `${n} 年生` : `小学 ${n} 年生`;
      if (k === 'lower_secondary.start') return `${r === 'SG' ? 'セカンダリー' : '中学'} ${n} 年生`;
      if (k === 'post_secondary.start') return `ジュニアカレッジ ${n} 年生`;
      return `${k === 'high.start' ? '高校' : '大学'} ${n} 年生`;
    },
    cell: ({ year, region, age, did, key }) => {
      const verb = key === 'service.start' ? '兵役に就く' : key === 'high.end' && did.startsWith('A') ? '終える' : END(key) ? '卒業' : '入学';
      return `${year} 年に${sp(did)}${did}とのこと。${region}ではふつう${sp(age)}${age} 歳で${verb}`;
    },
    grade: ({ year, region, age, stage, label }) => `${year} 年に${sp(label)}${label}だったとのこと。${region}ではふつう${sp(age)}${age} 歳で${stage}に入学`,

    does: (r, k, stage) => {
      if (k === 'service.start') return '兵役に就く';
      if (k === 'high.end' && r === 'SG') return 'A レベル試験を終える';
      if (END(k)) return `${stage}を卒業`;
      return `${stage}に入学`;
    },
    born: ({ birth, region, age, does }) => `${birth} 年生まれとのこと。${region}ではふつう${sp(age)}${age} 歳で${sp(does)}${does}`,
    said: ({ year, did }) => `${year} 年に${sp(did)}${did}とのこと`,
    saidGrade: ({ year, label }) => `${year} 年に${sp(label)}${label}だったとのこと`,
  },
};

/**
 * 没写年份的「大二那年」落到哪一年，那一行依据（./relative-time.mjs；照 basisLine 已拍的「你说的年份 + 那里一般几岁」，锚点换成你的出生年）：
 *   anchor 'birth'  zh「你 1990 年出生；中国大陆一般 18 岁上大学」  en "You were born in 1990; in mainland China, people usually start university at 18"
 *                   ja「1990 年生まれとのこと。中国本土ではふつう 18 歳で大学に入学」
 *   anchor 'said'   你说过这一段哪年开始，不用岁数：zh「你说 2008 年上大学」「你说 2010 年读大学 3 年级」（第几年的照 basisLine 的写法）
 * @param {{ anchor: 'birth'|'said', region: string, key: string, birth?: string, said?: { key: string, year: number, n?: number } }} b
 * @param {'zh'|'en'|'ja'} lang
 */
export function anchorLine(b, lang = 'zh') {
  const sys = SCHOOL_SYSTEMS[b?.region];
  if (!sys) return '';
  const L = lang === 'en' || lang === 'ja' ? lang : 'zh';
  const w = WORDS[L];
  const region = sys.name[L];
  if (b.anchor === 'said') {
    const s = b.said;
    if (!s || !Number.isInteger(s.year)) return '';
    const stage = w.stage(b.region, s.key);
    if (!stage) return '';
    if (Number.isInteger(s.n)) return w.saidGrade({ year: s.year, label: w.gradeLabel(b.region, s.key, s.n, stage) });
    return w.said({ year: s.year, did: w.did(b.region, s.key, stage) });
  }
  const birth = /^\d{4}/.exec(String(b.birth ?? ''))?.[0];
  const cell = birth ? lookupBackground({ kind: 'school_system', region: b.region, key: b.key })?.value : null;
  const stage = cell ? w.stage(b.region, b.key) : '';
  if (!stage) return '';
  const sgUni = b.region === 'SG' && b.key === 'university.start';
  const age = sgUni ? w.sgUni : cell.ages.join(w.or);
  return w.born({ birth, region, age, sgUni, does: w.does(b.region, b.key, stage), key: b.key });
}
export function describeCell(region, key) {
  const sys = SCHOOL_SYSTEMS[region];
  const cell = sys && KEY_ZH[key] ? lookupBackground({ kind: 'school_system', region, key })?.value : null;
  if (!cell) return '';
  const what = region === 'SG' && key === 'lower_secondary.start' ? '上中学' : region === 'SG' && key === 'high.end' ? '考完高级水准会考' : KEY_ZH[key];
  // 新加坡男生先服役两年：上大学的岁数两个都说（性别不知道，不猜）
  if (region === 'SG' && key === 'university.start') return `${sys.name.zh}一般女生 19 岁、男生服役两年后 21 岁${what}`;
  const ages = `${cell.ages.join(' 或 ')} 岁`;
  const when = key.endsWith('.end') ? ages : cell.cohort === 'calendar' ? `${ages}那年的 ${cell.start_month} 月` : `满 ${ages}后的 ${cell.start_month} 月`;
  return `${sys.name.zh}一般${/^\d/.test(when) ? ' ' : ''}${when}${what}`;
}

