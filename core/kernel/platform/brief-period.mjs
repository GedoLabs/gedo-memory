// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 复盘周期与「日子」的纯函数。
 *
 * 周期是**自然周 / 月 / 年**（周一到周日、账号时区），键照旧：`2026-W39` / `2026-09` / `2025`。
 * 此前是「截至现在往前 7 天」的滑窗、起止按 UTC 取日期，叫不出「9 月第 4 周」，相邻两份还共用一个边界日。
 *
 * 叫法算法与 `packages/shared-utils/src/period-label.ts` 一份（后端不经构建，import 不了 TS）：
 * 跨月的周算在**周四所在的月**，第 n 周 = ⌈周四的日 ÷ 7⌉。
 *
 * 全部函数只做日历日运算（`YYYY-MM-DD` 与 UTC 日期互转），**不碰运行时时区**——
 * 「今天」是几号由调用方按账号时区算好传进来（`dayKeyOf`）。
 */

const pad = (n) => String(n).padStart(2, '0');
const DAY = 86400000;

const dayFormatters = new Map();
/** 某时刻在给定时区的日历日 `YYYY-MM-DD`（en-CA 的格式就是它）。非法时区回落 UTC。 */
export function dayKeyOf(date, timeZone = 'UTC') {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return '';
  let f = dayFormatters.get(timeZone);
  if (!f) {
    try { f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }); }
    catch { f = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }); }
    dayFormatters.set(timeZone, f);
  }
  return f.format(d);
}

const toUtc = (key) => new Date(`${key}T00:00:00Z`);
const toKey = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

export function shiftDay(key, days) { return toKey(new Date(toUtc(key).getTime() + days * DAY)); }
export function daysBetween(a, b) { return Math.round((toUtc(b).getTime() - toUtc(a).getTime()) / DAY); }

/** 周一 = 1 … 周日 = 7。 */
export function weekdayOf(key) { return toUtc(key).getUTCDay() || 7; }

export function isoWeekKeyOfDate(key) {
  const d = toUtc(key);
  if (!Number.isFinite(d.getTime())) return null;
  const thursday = new Date(d.getTime() + (3 - ((d.getUTCDay() + 6) % 7)) * DAY);
  const jan1 = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const week = Math.floor((thursday.getTime() - jan1.getTime()) / (7 * DAY)) + 1;
  return `${thursday.getUTCFullYear()}-W${pad(week)}`;
}

function isoWeekMonday(year, week) {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const monday1 = new Date(jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * DAY);
  return new Date(monday1.getTime() + (week - 1) * 7 * DAY);
}

/** 键 → 结构；认不出返回 null。 */
export function parsePeriodKey(key) {
  const k = String(key || '');
  let m = /^(\d{4})-W(\d{2})$/.exec(k);
  if (m) {
    const year = Number(m[1]); const isoWeek = Number(m[2]);
    const monday = isoWeekMonday(year, isoWeek);
    const thursday = new Date(monday.getTime() + 3 * DAY);
    return {
      type: 'weekly', year, isoWeek,
      month: thursday.getUTCMonth() + 1,
      weekOfMonth: Math.ceil(thursday.getUTCDate() / 7),
      start: toKey(monday), end: toKey(new Date(monday.getTime() + 6 * DAY)),
    };
  }
  m = /^(\d{4})-(\d{2})$/.exec(k);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) {
    const year = Number(m[1]); const month = Number(m[2]);
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return { type: 'monthly', year, month, start: `${year}-${pad(month)}-01`, end: `${year}-${pad(month)}-${pad(last)}` };
  }
  m = /^(\d{4})$/.exec(k);
  if (m) return { type: 'yearly', year: Number(m[1]), start: `${m[1]}-01-01`, end: `${m[1]}-12-31` };
  return null;
}

/** 某一天所在的周期键。 */
export function periodKeyOfDay(periodType, dayKey) {
  if (periodType === 'yearly') return dayKey.slice(0, 4);
  if (periodType === 'monthly') return dayKey.slice(0, 7);
  return isoWeekKeyOfDate(dayKey);
}

/** 上一个周期的键。 */
export function previousPeriodKey(key) {
  const p = parsePeriodKey(key);
  if (!p) return null;
  if (p.type === 'weekly') return isoWeekKeyOfDate(shiftDay(p.start, -7));
  if (p.type === 'monthly') return p.month === 1 ? `${p.year - 1}-12` : `${p.year}-${pad(p.month - 1)}`;
  return String(p.year - 1);
}

const EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const EN_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 叫法（通知标题、卡眉标用）：9月第4周 / Week 4 of September / 9月第4週。 */
export function periodLabel(key, lang = 'en') {
  const p = parsePeriodKey(key);
  if (!p) return '';
  const l = lang === 'zh' || lang === 'ja' ? lang : 'en';
  if (p.type === 'weekly') {
    if (l === 'zh') return `${p.month}月第${p.weekOfMonth}周`;
    if (l === 'ja') return `${p.month}月第${p.weekOfMonth}週`;
    return `Week ${p.weekOfMonth} of ${EN_MONTHS[p.month - 1]}`;
  }
  if (p.type === 'monthly') return l === 'en' ? EN_MONTHS[p.month - 1] : `${p.month}月`;
  return l === 'en' ? String(p.year) : `${p.year}年`;
}

/** 短叫法（卡的眉标、窄处）：英文省成 `Sep · W4`。 */
export function periodShortLabel(key, lang = 'en') {
  const p = parsePeriodKey(key);
  if (!p) return '';
  if (lang === 'en' && p.type === 'weekly') return `${EN_MONTHS_SHORT[p.month - 1]} · W${p.weekOfMonth}`;
  if (lang === 'en' && p.type === 'monthly') return EN_MONTHS_SHORT[p.month - 1];
  return periodLabel(key, lang);
}

/**
 * 「本期到今天」与「上一期同长」两个窗口（getInsightStats 的 `window` 参数）。
 *   周：本周一 → 今天；上一期 = 上周一 → 上周同一天（本周进行中时比的是「上周同期」）。
 *   月：本月 1 号 → 今天；上一期 = 上月 1 号 → 上月同一号（超过上月天数则截到月末）。
 *   年：1 月 1 日 → 今天；上一期同理。
 * `full: true` 取整期（复盘定稿用）：本期 = 起止整段，上一期 = 上一整期。
 */
export function naturalWindow(periodType, todayKey, { full = false } = {}) {
  const key = periodKeyOfDay(periodType, todayKey);
  const cur = parsePeriodKey(key);
  const prevKey = previousPeriodKey(key);
  const prev = parsePeriodKey(prevKey);
  const end = full ? cur.end : (todayKey < cur.end ? todayKey : cur.end);
  let prevEnd;
  if (full) prevEnd = prev.end;
  else {
    const span = daysBetween(cur.start, end);
    const cand = shiftDay(prev.start, span);
    prevEnd = cand > prev.end ? prev.end : cand;
  }
  return {
    key, start: cur.start, end, fullEnd: cur.end,
    prevKey, prevStart: prev.start, prevEnd,
    inProgress: todayKey <= cur.end,
  };
}

export default {
  dayKeyOf, shiftDay, daysBetween, weekdayOf, isoWeekKeyOfDate, parsePeriodKey, periodKeyOfDay,
  previousPeriodKey, periodLabel, periodShortLabel, naturalWindow,
};
