// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 问句里的「什么时候」→ 一个日历窗口。
 *
 * 记忆有两条时间轴：`event_time`（事情何时发生）与 `created_at`（何时记下）。此前热路径只认后者——
 * 新近度按记下时间算、喂模型的日期也是记下时间、问句里的「去年三月」根本不解析，于是问「去年三月
 * 我做了什么」只能靠正文里恰好写着「三月」，排序还会把旧事压下去。死管线 `retrieval/time.mjs`
 * 解析过时间词，但它按「距今天数」粗估（「去年」= 180–365 天前）、过滤的也是 created_at。
 *
 * 这里按**日历**算（去年 = 上一个自然年；三月 = 最近一个已经过去或正在过的三月），三语都认。
 * 输出只用来**加分**（事件时间落在窗口里的记忆往前排、多一条时间路把它们捞进候选），
 * 从不硬过滤——推断出来的时间可能猜错，猜错的代价不该是一条记忆整条消失。
 *
 * 认不出就返回 null：宁可不加这层分，也不凭一个「以前」「最近」去改排序。
 */

const DAY = 86400000;

const CN_NUM = { 零: 0, 〇: 0, 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function num(s) {
  if (s == null) return NaN;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.includes('十')) {
    const [a, b] = s.split('十');
    return (a ? CN_NUM[a] : 1) * 10 + (b ? CN_NUM[b] : 0);
  }
  return s.length === 1 && s in CN_NUM ? CN_NUM[s] : NaN;
}

const EN_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const EN_MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const enMonth = (s) => EN_MONTHS.findIndex((m) => m.startsWith(String(s).toLowerCase().slice(0, 3))) + 1;

const ymd = (d) => d.toISOString().slice(0, 10);
const dateUTC = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
const monthEnd = (y, m) => dateUTC(y, m + 1, 0);

/** 「今天」在用户时区里是哪一天（年、月、日、星期几 1=周一）。 */
function todayParts(now, tz) {
  let y; let m; let d;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    y = Number(parts.find((p) => p.type === 'year').value);
    m = Number(parts.find((p) => p.type === 'month').value);
    d = Number(parts.find((p) => p.type === 'day').value);
  } catch {
    y = now.getUTCFullYear(); m = now.getUTCMonth() + 1; d = now.getUTCDate();
  }
  const dow = ((dateUTC(y, m, d).getUTCDay() + 6) % 7) + 1;
  return { y, m, d, dow };
}

const win = (from, to, precision, matched) => ({ from: ymd(from), to: ymd(to), precision, matched });
const yearWin = (y, matched) => win(dateUTC(y, 1, 1), dateUTC(y, 12, 31), 'year', matched);
const monthWin = (y, m, matched) => win(dateUTC(y, m, 1), monthEnd(y, m), 'month', matched);

/** 季节按北半球惯例（中文「去年冬天」＝去年 12 月到今年 2 月）。 */
function seasonWin(y, season, matched) {
  if (season === 'spring') return win(dateUTC(y, 3, 1), monthEnd(y, 5), 'season', matched);
  if (season === 'summer') return win(dateUTC(y, 6, 1), monthEnd(y, 8), 'season', matched);
  if (season === 'autumn') return win(dateUTC(y, 9, 1), monthEnd(y, 11), 'season', matched);
  return win(dateUTC(y, 12, 1), monthEnd(y + 1, 2), 'season', matched);
}
const SEASONS = [
  ['spring', /春(?:天|季)?|spring/i], ['summer', /夏(?:天|季)?|summer/i],
  ['autumn', /秋(?:天|季)?|autumn|fall\b/i], ['winter', /冬(?:天|季)?|winter/i],
];

/**
 * 问句锚定的时间邻近（MEMPALACE_COMPARISON_2026-10 §4 第 4 条）：`MEMORY_TIME_PROXIMITY=on` 时
 * (1) 多认一批相对说法（下面 extendedTimeIntent），(2) recallEpisodes 也按问句时间给邻近分（recall.mjs）。
 * **缺省关**：关着时解析与此前逐字一样，对话热路径的排序不变。锚点是「现在」——评测回放把钟拨到提问那天。
 */
export function timeProximityEnabled(env = process.env) {
  return ['on', '1', 'true', 'yes'].includes(String(env.MEMORY_TIME_PROXIMITY ?? '').trim().toLowerCase());
}

const EN_WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const EN_WD_RE = '(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)';
const enWeekday = (s) => EN_WEEKDAYS.findIndex((w) => w.startsWith(String(s).toLowerCase().slice(0, 3))) + 1;
const ZH_WD = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
const JA_WD = { 月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6, 日: 7 };
const EN_NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, couple: 2 };

/**
 * 扩展的相对时间（只在 timeProximityEnabled 时用）。分两段：
 *   before —— 比基础解析更具体、必须先认的（「上周二」不能被基础解析当成「上周」整周）；
 *   after  —— 基础解析认不出时再试的（今天、上周末、上上周、大前天、几天前、英文七到十二…）。
 * 星期几一律按周一为一周第一天（与基础解析的「上周 / 这周」同一个口径）。
 */
function extendedTimeIntent(q, { y, m, d, dow, today }, phase) {
  let mt;
  const monday = new Date(today.getTime() - (dow - 1) * DAY);
  const dayOfWeek = (weekMonday, wd) => new Date(weekMonday.getTime() + (wd - 1) * DAY);
  const mostRecentPast = (wd) => {
    const back = ((dow - wd + 7) % 7) || 7;          // 今天是周三问「周三」＝上周三
    return new Date(today.getTime() - back * DAY);
  };
  const dayWin = (t, matched) => win(t, t, 'day', matched);
  if (phase === 'before') {
    // 上周X / 上星期X / 上礼拜X / 先週の火曜（日）/ 这周X / 今週の火曜
    if ((mt = q.match(/上个?(?:周|星期|礼拜)\s*([一二三四五六日天])/))) return dayWin(dayOfWeek(new Date(monday.getTime() - 7 * DAY), ZH_WD[mt[1]]), mt[0]);
    if ((mt = q.match(/(?:这个?|本)(?:周|星期|礼拜)\s*([一二三四五六日天])/))) return dayWin(dayOfWeek(monday, ZH_WD[mt[1]]), mt[0]);
    if ((mt = q.match(/先週の?\s*([月火水木金土日])曜(?:日)?/))) return dayWin(dayOfWeek(new Date(monday.getTime() - 7 * DAY), JA_WD[mt[1]]), mt[0]);
    if ((mt = q.match(/今週の?\s*([月火水木金土日])曜(?:日)?/))) return dayWin(dayOfWeek(monday, JA_WD[mt[1]]), mt[0]);
    // last Tuesday：上一个已经过去的周二；它若就在本周（今天之前），上周那个周二也算进来（两种说法都常见）
    if ((mt = q.match(new RegExp(`\\blast\\s+${EN_WD_RE}\\b`, 'i')))) {
      const t = mostRecentPast(enWeekday(mt[1]));
      return t >= monday ? win(new Date(t.getTime() - 7 * DAY), t, 'week', mt[0]) : dayWin(t, mt[0]);
    }
    if ((mt = q.match(new RegExp(`\\bthis\\s+${EN_WD_RE}\\b`, 'i')))) return dayWin(dayOfWeek(monday, enWeekday(mt[1])), mt[0]);
    // 上周末 / last weekend / 先週末；这周末 / this weekend / 今週末
    if ((mt = q.match(/上个?周末|上个?礼拜六日|last weekend|先週末/i))) {
      const sat = dayOfWeek(new Date(monday.getTime() - 7 * DAY), 6);
      return win(sat, new Date(sat.getTime() + DAY), 'week', mt[0]);
    }
    if ((mt = q.match(/(?:这个?|本)周末|this weekend|今週末/i))) {
      // 周三问「这周末」说的是还没到的那个周末（多半是计划）：给那两天，不往回截
      const sat = dayOfWeek(monday, 6);
      return win(sat, new Date(sat.getTime() + DAY), 'week', mt[0]);
    }
    // 大前天 / 一昨々日 / さきおととい：要排在基础解析前面——基础解析会把「大前天」里的「前天」当成两天前
    if ((mt = q.match(/大前天|一昨々日|さきおととい/))) return dayWin(new Date(today.getTime() - 3 * DAY), mt[0]);
    // 上上周 / 上上个星期 / 先々週 / the week before last
    if ((mt = q.match(/上上个?(?:周|星期|礼拜)|先々週|the week before last/i))) {
      const mon = new Date(monday.getTime() - 14 * DAY);
      return win(mon, new Date(mon.getTime() + 6 * DAY), 'week', mt[0]);
    }
    return null;
  }
  // ── after：基础解析认不出时 ──
  if ((mt = q.match(/おととい/))) return dayWin(new Date(today.getTime() - 2 * DAY), mt[0]);
  if ((mt = q.match(/きのう/))) return dayWin(new Date(today.getTime() - DAY), mt[0]);
  // 英文数词（七到十二、a couple of）：N days / weeks / months ago
  if ((mt = q.match(/\b(seven|eight|nine|ten|eleven|twelve|(?:a\s+)?couple(?:\s+of)?)\s+(day|week|month)s?\s+ago\b/i))) {
    const n = EN_NUM[mt[1].toLowerCase().replace(/^a\s+/, '').replace(/\s+of$/, '')];
    const unit = mt[2].toLowerCase();
    if (unit === 'day') { const t = new Date(today.getTime() - n * DAY); return win(new Date(t.getTime() - DAY), new Date(t.getTime() + DAY), 'day', mt[0]); }
    if (unit === 'week') { const t = new Date(today.getTime() - n * 7 * DAY); return win(new Date(t.getTime() - 3 * DAY), new Date(t.getTime() + 3 * DAY), 'week', mt[0]); }
    const i = m - 1 - n; return monthWin(y + Math.floor(i / 12), ((i % 12) + 12) % 12 + 1, mt[0]);
  }
  // 几天前（a few days ago / 前几天 / 几天前 / 前两天 / 数日前）：两到五天前那一段
  if ((mt = q.match(/\ba few days ago\b|前几天|几天前|前两天|这两天|数日前|二、三日前/i))) {
    return win(new Date(today.getTime() - 5 * DAY), new Date(today.getTime() - 1 * DAY), 'week', mt[0]);
  }
  // 几周前（a few weeks ago / 几周前 / 数週間前）：两到六周前
  if ((mt = q.match(/\ba few weeks ago\b|几(?:周|个星期)前|数週間前/i))) {
    return win(new Date(today.getTime() - 42 * DAY), new Date(today.getTime() - 14 * DAY), 'month', mt[0]);
  }
  // 半个月前：十五天前那一带
  if ((mt = q.match(/半个月(?:前|以前|之前)/))) {
    const t = new Date(today.getTime() - 15 * DAY);
    return win(new Date(t.getTime() - 3 * DAY), new Date(t.getTime() + 3 * DAY), 'week', mt[0]);
  }
  // 单说星期几：on Tuesday / 周二 / 星期二 / 火曜日 —— 最近一个已经过去的那天
  if ((mt = q.match(new RegExp(`\\bon\\s+${EN_WD_RE}\\b`, 'i')))) return dayWin(mostRecentPast(enWeekday(mt[1])), mt[0]);
  if ((mt = q.match(/(?:周|星期|礼拜)([一二三四五六日天])/))) return dayWin(mostRecentPast(ZH_WD[mt[1]]), mt[0]);
  if ((mt = q.match(/([月火水木金土日])曜日/))) return dayWin(mostRecentPast(JA_WD[mt[1]]), mt[0]);
  // 今天 / today / this morning / tonight / 今朝 / 今夜 / きょう
  if ((mt = q.match(/今天|今日|\btoday\b|\bthis morning\b|\btonight\b|今朝|今夜|今晩|きょう/i))) return dayWin(today, mt[0]);
  void d;
  return null;
}

/**
 * @param {string} query
 * @param {{ now?: Date, tz?: string, extended?: boolean }} [opts]  extended 缺省看 MEMORY_TIME_PROXIMITY
 * @returns {{ from: string, to: string, precision: string, matched: string } | null}
 */
export function parseTimeIntent(query, { now = new Date(), tz, extended = timeProximityEnabled() } = {}) {
  const q = String(query || '').trim();
  if (!q) return null;
  const { y, m, d, dow } = todayParts(now, tz);
  const today = dateUTC(y, m, d);
  if (extended) {
    const first = extendedTimeIntent(q, { y, m, d, dow, today }, 'before');
    if (first) return first;
    const base = parseBaseTimeIntent(q, { y, m, d, dow, today });
    return base || extendedTimeIntent(q, { y, m, d, dow, today }, 'after');
  }
  return parseBaseTimeIntent(q, { y, m, d, dow, today });
}

/** 基础解析（MEMORY_TIME_PROXIMITY 关着时就是全部）：逐字是此前 parseTimeIntent 的函数体。 */
function parseBaseTimeIntent(q, { y, m, d, dow, today }) {
  let mt;
  void d;

  // ── 年份限定词：去年 / 前年 / 今年（含日文 昨年 / 一昨年 / 今年，英文 last year 等）
  const yearRel = (s) => (/前年|一昨年|year before last/i.test(s) ? y - 2
    : /去年|昨年|last year/i.test(s) ? y - 1
      : /今年|this year/i.test(s) ? y : null);

  // 明确的年份＋月：2024年3月 / 2024-03 / March 2024 / 2024年の3月
  if ((mt = q.match(/((?:19|20)\d{2})\s*[年/-]\s*(?:の)?\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})\s*月?/))) {
    const mm = num(mt[2]);
    if (mm >= 1 && mm <= 12 && (/月/.test(mt[0]) || /-|\//.test(mt[0]))) return monthWin(Number(mt[1]), mm, mt[0]);
  }
  if ((mt = q.match(new RegExp(`\\b${EN_MONTH_RE}\\s+((?:19|20)\\d{2})\\b`, 'i')))) return monthWin(Number(mt[2]), enMonth(mt[1]), mt[0]);

  // 年份限定 + 月份：去年三月 / 去年3月 / 去年の3月 / last March
  const relY = yearRel(q);
  if (relY !== null && (mt = q.match(/(?:去年|前年|今年|昨年|一昨年)\s*(?:的|の)?\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})\s*月/))) {
    const mm = num(mt[1]);
    if (mm >= 1 && mm <= 12) return monthWin(relY, mm, mt[0]);
  }
  if ((mt = q.match(new RegExp(`\\blast\\s+${EN_MONTH_RE}\\b`, 'i')))) {
    const mm = enMonth(mt[1]);
    return monthWin(mm < m ? y : y - 1, mm, mt[0]);
  }
  // 年份限定 + 季节：去年冬天 / 去年の冬 / last winter
  for (const [season, re] of SEASONS) {
    if (relY !== null && new RegExp(`(?:去年|前年|今年|昨年|一昨年)\\s*(?:的|の)?\\s*(?:${re.source})`, 'i').test(q)) return seasonWin(relY, season, q.match(re)[0]);
    if ((mt = q.match(new RegExp(`\\blast\\s+(${re.source})`, 'i')))) {
      // last winter：最近一个已经结束的那个季节（冬天跨年：12 月起算，结束在次年 2 月）
      const endMonth = { spring: 5, summer: 8, autumn: 11, winter: 2 }[season];
      const sy = season === 'winter' ? (m > endMonth ? y - 1 : y - 2) : (m > endMonth ? y : y - 1);
      return seasonWin(sy, season, mt[0]);
    }
  }
  // 只有年份限定：去年 / 前年 / 今年
  if (relY !== null) {
    const matched = q.match(/前年|一昨年|year before last|去年|昨年|last year|今年|this year/i)[0];
    return relY === y ? win(dateUTC(y, 1, 1), today, 'year', matched) : yearWin(relY, matched);
  }
  // 明确年份：2024年 / in 2024 / 2024 年に
  if ((mt = q.match(/((?:19|20)\d{2})\s*年|\bin\s+((?:19|20)\d{2})\b/i))) {
    const yy = Number(mt[1] || mt[2]);
    if (yy <= y) return yearWin(yy, mt[0]);
  }

  // 只有月份：三月 / 3月 / in March（取最近一个已经开始的那个月）
  // 「个月 / ヶ月」中间隔着量词，不会撞上这里（那是「N 个月前」，下面处理）
  if ((mt = q.match(/(?:^|[^0-9年])([0-9]{1,2}|[一二三四五六七八九十]{1,3})\s*月/))) {
    const mm = num(mt[1]);
    if (mm >= 1 && mm <= 12) return monthWin(mm <= m ? y : y - 1, mm, mt[0].trim());
  }
  if ((mt = q.match(new RegExp(`\\bin\\s+${EN_MONTH_RE}\\b`, 'i')))) {
    const mm = enMonth(mt[1]);
    return monthWin(mm <= m ? y : y - 1, mm, mt[0]);
  }

  // 半年前：六个月前那一带（前后各一个月，按季节粒度衰减）
  if ((mt = q.match(/半年(?:前|以前|之前)|half a year ago|six months ago/i))) {
    const at = (k) => { const i = m - 1 - k; return { yy: y + Math.floor(i / 12), mm: ((i % 12) + 12) % 12 + 1 }; };
    const a = at(7); const b = at(5);
    return win(dateUTC(a.yy, a.mm, 1), monthEnd(b.yy, b.mm), 'season', mt[0]);
  }

  // N 天 / 周 / 个月 / 年 前（三语）
  if ((mt = q.match(/([0-9]{1,3}|[一二两三四五六七八九十]{1,3})\s*(天|日|周|星期|週間?|个月|ヶ月|か月|年)\s*(?:前|以前|之前)/))
    || (mt = q.match(/\b(\d{1,3}|a|an|one|two|three|four|five|six)\s+(day|week|month|year)s?\s+ago\b/i))) {
    const words = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
    const n = /^\d+$/.test(mt[1]) ? Number(mt[1]) : (words[mt[1].toLowerCase?.()] ?? num(mt[1]));
    const unit = mt[2].toLowerCase();
    if (Number.isFinite(n) && n > 0) {
      if (/天|日|day/.test(unit)) { const t = new Date(today.getTime() - n * DAY); return win(new Date(t.getTime() - DAY), new Date(t.getTime() + DAY), 'day', mt[0]); }
      if (/周|星期|週|week/.test(unit)) { const t = new Date(today.getTime() - n * 7 * DAY); return win(new Date(t.getTime() - 3 * DAY), new Date(t.getTime() + 3 * DAY), 'week', mt[0]); }
      if (/月|month/.test(unit)) { const mm0 = (m - 1 - n) % 12; const mm = ((mm0 + 12) % 12) + 1; const yy = y + Math.floor((m - 1 - n) / 12); return monthWin(yy, mm, mt[0]); }
      return yearWin(y - n, mt[0]);
    }
  }

  // 上个月 / 这个月 / 上周 / 这周 / 昨天 / 前天 / 今天（三语）
  if ((mt = q.match(/上个?月|上月|先月|last month/i))) { const mm = m === 1 ? 12 : m - 1; return monthWin(m === 1 ? y - 1 : y, mm, mt[0]); }
  if ((mt = q.match(/这个月|本月|今月|this month/i))) return win(dateUTC(y, m, 1), today, 'month', mt[0]);
  const monday = new Date(today.getTime() - (dow - 1) * DAY);
  if ((mt = q.match(/上个?(?:星期|礼拜|周)|上周|先週|last week/i))) return win(new Date(monday.getTime() - 7 * DAY), new Date(monday.getTime() - DAY), 'week', mt[0]);
  if ((mt = q.match(/这个?(?:星期|礼拜|周)|本周|今週|this week/i))) return win(monday, today, 'week', mt[0]);
  if ((mt = q.match(/前天|一昨日|day before yesterday/i))) { const t = new Date(today.getTime() - 2 * DAY); return win(t, t, 'day', mt[0]); }
  if ((mt = q.match(/昨天|昨日|yesterday/i))) { const t = new Date(today.getTime() - DAY); return win(t, t, 'day', mt[0]); }
  return null;
}

/**
 * 一条记忆「发生在什么时候」的日期区间：有 event_time 按它的精度展开，没有就退回记下的那一天。
 * @returns {{ from: number, to: number, basis: 'event'|'recorded' } | null}  毫秒时间戳（UTC 日界）
 */
export function episodeSpan(ep) {
  const et = ep?.event_time;
  const v = typeof et?.value === 'string' ? et.value.trim() : '';
  let mt;
  if (v) {
    if ((mt = v.match(/^(\d{4})-(\d{2})-(\d{2})/))) { const t = Date.UTC(+mt[1], +mt[2] - 1, +mt[3]); return { from: t, to: t, basis: 'event' }; }
    if ((mt = v.match(/^(\d{4})-(\d{2})$/))) return { from: Date.UTC(+mt[1], +mt[2] - 1, 1), to: Date.UTC(+mt[1], +mt[2], 0), basis: 'event' };
    if ((mt = v.match(/^(\d{4})-Q([1-4])$/i))) { const q0 = (+mt[2] - 1) * 3; return { from: Date.UTC(+mt[1], q0, 1), to: Date.UTC(+mt[1], q0 + 3, 0), basis: 'event' }; }
    if ((mt = v.match(/^(\d{3})0s$/))) return { from: Date.UTC(+mt[1] * 10, 0, 1), to: Date.UTC(+mt[1] * 10 + 9, 11, 31), basis: 'event' };
    if ((mt = v.match(/^(\d{4})$/))) return { from: Date.UTC(+mt[1], 0, 1), to: Date.UTC(+mt[1], 11, 31), basis: 'event' };
  }
  const c = Date.parse(ep?.created_at || '');
  if (!Number.isFinite(c)) return null;
  const day = Math.floor(c / DAY) * DAY;
  return { from: day, to: day, basis: 'recorded' };
}

/**
 * 这条记忆与问的那个时间有多贴（0–1）：区间有交集＝1；不相交按相隔天数衰减（半衰期按窗口粒度给），
 * 年 / 季这种粗精度的记忆落在月窗口旁边不至于一下归零。
 */
export function timeFit(ep, window) {
  if (!window) return null;
  const span = episodeSpan(ep);
  if (!span) return 0;
  const from = Date.parse(`${window.from}T00:00:00Z`);
  const to = Date.parse(`${window.to}T00:00:00Z`);
  if (span.to >= from && span.from <= to) return 1;
  const gapDays = (span.to < from ? from - span.to : span.from - to) / DAY;
  const halfLife = { day: 3, week: 7, month: 20, season: 30, year: 90 }[window.precision] || 20;
  return Math.round(Math.exp(-0.693 * gapDays / halfLife) * 1000) / 1000;
}
