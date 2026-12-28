// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 正文里说时间的那几个字 → 日期。纯函数，不调模型、不读墙钟。
 *
 * 模型只管把原话抄出来（「上周五」「去年夏天」「March 2024」），换成日期在这里做：以记下那条的那天为准。
 * 宁可认不出，不要认错——下面这些一律回 null：
 *   · 那几个字在正文里找不到（模型自己写的）；
 *   · 每年、每周这类反复的；下周、明年这类还没到的；换出来比记下那天还晚的；
 *   · 光秃秃的四位数（《1984》、2019 年款、2012 级），「两三年前」「小时候」这类说不准的；
 *   · relative: false 时一切要靠记下那天来推的（导入的旧资料，记下那天是导入的那天，不是说这话的那天）。
 * 换出来的都标 approximate 和 guessed：是整理时推的，世界里标「推测」；原话留在 label 里。
 * 星期、「前几天」只落到那一个月：碎片的时间没有「周」这一档，写成某一天就是假的准。
 */
import { parseTimeIntent } from './time-intent.mjs';

const DAY = 86400000;
const pad = (n) => String(n).padStart(2, '0');
const half = (s) => s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/　/g, ' ');
const clean = (s) => half(String(s ?? '')).replace(/\s+/g, ' ').trim();

const REPEAT = /每|毎|逢年|\b(?:every|each|usually|always|weekly|monthly|yearly|annually)\b/i;
const REPEAT_BEFORE = /(?:每|毎|\bevery\s|\beach\s)\s*$/i;
const FUTURE = /下个?(?:周|星期|礼拜|月|季度|学期|半年)|明(?:天|早|晚|年)|后天|后年|来(?:年|週|月)|明日|明後日|再来|あした|あさって|(?:天|周|月|年|後)(?:后|後|以后|之后)|\b(?:next|tomorrow|upcoming|coming)\b|\bin\s+(?:a|an|one|two|three|\d+)\s+(?:day|week|month|year)s?\b|\bfrom now\b/i;
const VAGUE = /(?:[两二三四五六七八九1-9][三四五六七八九1-9]|几|数|好几|多)\s*(?:个?)\s*(?:年|月|ヶ月|か月)\s*(?:前|以前|之前)|\b(?:several|some|many|a few)\s+(?:years?|months?)\s+ago\b/i;
/** 年份后面跟着这些就不是日子：2019 年款、2012 级、2020 年度预算里的「年度」照年算，不在这里。 */
const NOT_DATE_AFTER = /^\s*(?:年\s*)?(?:款|版|型|届|屆|级|級|元|円|块|人|个(?!月)|件|次|%|美元|dollars?|people|km|kg|miles?|edition|model)/i;

const EN_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const monthNo = (s) => EN_MONTHS.indexOf(String(s).toLowerCase().slice(0, 3)) + 1;
const CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 };
const M = '(\\d{1,2}|十[一二]?|[一二三四五六七八九])';
const mNo = (s) => (/^\d+$/.test(s) ? Number(s) : CN[s] ?? 0);
const EN_N = { seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, 'a couple of': 2 };
const SEASON = [['03', /春|spring/i], ['06', /夏|summer/i], ['09', /秋|autumn|fall/i], ['12', /冬|winter/i]];
const seasonOf = (s) => SEASON.find(([, re]) => re.test(s))?.[0] ?? null;
const validDay = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };

/** 记下那条的那天，在你的时区里是哪一天。 */
function recordedDay(at, tz) {
  const t = at instanceof Date ? at : new Date(at ?? NaN);
  if (Number.isNaN(t.getTime())) return null;
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t); } catch { return t.toISOString().slice(0, 10); }
}

const asDay = (y, m, d) => (validDay(y, m, d) ? { value: `${y}-${pad(m)}-${pad(d)}`, precision: 'day' } : null);
const asMonth = (y, m) => (m >= 1 && m <= 12 ? { value: `${y}-${pad(m)}`, precision: 'month' } : null);

/** 写明了年份的。before / after 是正文里这几个字前后的几个字，用来认《1984》和「2019 年款」。 */
function absolute(p, before, after) {
  let m;
  const Y = '((?:19|20)\\d{2})';
  // 2015 到 2019 年、2015–2019、from 2015 to 2019、2015年から2019年
  if ((m = p.match(new RegExp(`${Y}\\s*年?\\s*(?:到|至|から|[-–—~～]|to|until|through)\\s*${Y}`, 'i'))) && Number(m[2]) > Number(m[1])) return { value: m[1], precision: 'year', end: { value: m[2], precision: 'year' } };
  if ((m = p.match(new RegExp(`${Y}\\s*[-/.年]\\s*${M}\\s*[-/.月]\\s*(\\d{1,2})(?!\\d)`)))) return asDay(Number(m[1]), mNo(m[2]), Number(m[3]));
  if ((m = p.match(new RegExp(`\\b${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+${Y}\\b`, 'i')))) return asDay(Number(m[3]), monthNo(m[1]), Number(m[2]));
  if ((m = p.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MON},?\\s+${Y}\\b`, 'i')))) return asDay(Number(m[3]), monthNo(m[2]), Number(m[1]));
  if ((m = p.match(new RegExp(`${Y}\\s*年\\s*(?:の\\s*)?${M}\\s*月`))) || (m = p.match(new RegExp(`${Y}[-/.](\\d{1,2})(?![\\d])`)))) return asMonth(Number(m[1]), mNo(m[2]));
  if ((m = p.match(new RegExp(`\\b${MON}(?:\\s+of)?,?\\s+${Y}\\b`, 'i')))) return asMonth(Number(m[2]), monthNo(m[1]));
  if ((m = p.match(new RegExp(Y))) && seasonOf(p.replace(m[0], ''))) return { value: `${m[1]}-${seasonOf(p.replace(m[0], ''))}`, precision: 'season' };
  if ((m = p.match(/((?:19|20)\d0)\s*(?:年代|s\b)/i))) return { value: `${m[1]}s`, precision: 'decade' };
  if ((m = p.match(new RegExp(`(?<!\\d)${Y}(?!\\d)\\s*(年)?`)))) {
    const rest = `${p.slice(m.index + m[0].length)}${after}`;
    if (NOT_DATE_AFTER.test(rest)) return null;
    const lead = `${before}${p.slice(0, m.index)}`;
    // 没有「年」的，前面要有「在 / 从 / in / since」这类字；书名号、引号里的不算
    if (/[《「『"“'‘(（]\s*$/.test(lead) || (!m[2] && !/(?:在|于|於|从|從|自|到|至)\s*$|\b(?:in|since|from|during|until|by|around|back in)\s+$/i.test(lead))) return null;
    return { value: m[1], precision: 'year' };
  }
  return null;
}

/** 靠记下那天推的。day：'YYYY-MM-DD'。 */
function relativeTo(p, day, tz, at) {
  const [y, m, d] = day.split('-').map(Number);
  const today = Date.UTC(y, m - 1, d);
  const back = (n) => { const t = new Date(today - n * DAY); return { value: t.toISOString().slice(0, 10), precision: 'day' }; };
  const monthsBack = (n) => { const i = y * 12 + (m - 1) - n; return asMonth(Math.floor(i / 12), (i % 12) + 1); };
  let k;
  // 现成的那一套会认错或认不出的几种，先认
  if (/大前年|一昨々年/.test(p)) return { value: String(y - 3), precision: 'year' };
  if (/上上个?月|先々月|month before last/i.test(p)) return monthsBack(2);
  if (/昨(?:晚|夜)|昨晩|ゆうべ|\blast night\b/i.test(p)) return back(1);
  if (/^(?:今(?:早|晨|晚|夜|朝|晩)|\bthis (?:afternoon|evening)\b)/i.test(p)) return back(0);
  if ((k = p.match(/\b(seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|a couple of)\s+years?\s+ago\b/i))) return { value: String(y - EN_N[k[1].toLowerCase()]), precision: 'year' };
  // 5 月 12 日、去年 5 月 12 日、May 12：没说哪年的是最近一个已经过去的
  const md = p.match(new RegExp(`(前年|一昨年|去年|昨年|今年)?\\s*的?の?\\s*${M}\\s*月\\s*(\\d{1,2})\\s*[日号號]`)) ?? null;
  const en = md ? null : p.match(new RegExp(`\\b${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*,?\\s*\\d{4})`, 'i'));
  if (md || en) {
    const mm = md ? mNo(md[2]) : monthNo(en[1]); const dd = Number(md ? md[3] : en[2]);
    const yy = md?.[1] ? y - ({ 前年: 2, 一昨年: 2, 去年: 1, 昨年: 1, 今年: 0 })[md[1]] : `${pad(mm)}-${pad(dd)}` <= day.slice(5) ? y : y - 1;
    return asDay(yy, mm, dd);
  }
  const w = parseTimeIntent(p, { now: at, tz, extended: true });
  if (!w) return null;
  if (w.precision === 'day') { const mid = new Date((Date.parse(w.from) + Date.parse(w.to)) / 2); return { value: mid.toISOString().slice(0, 10), precision: 'day' }; }
  if (w.precision === 'year') return { value: w.from.slice(0, 4), precision: 'year' };
  if (w.precision === 'season' && !/半年|half a year|six months/i.test(w.matched)) return { value: w.from.slice(0, 7), precision: 'season' };
  const mid = new Date((Date.parse(w.from) + Date.parse(w.to)) / 2).toISOString().slice(0, 7);
  return { value: mid, precision: 'month' };
}

/**
 * @param {string} phrase 正文里说时间的那几个字（模型抄的）
 * @param {{ text: string, recordedAt: string|Date, tz?: string, relative?: boolean }} ctx
 * @returns {{ value, precision, end?, label, approximate: true, guessed: true } | null}
 */
export function dateFromPhrase(phrase, { text = '', recordedAt, tz = 'UTC', relative = true } = {}) {
  const p = clean(phrase); const body = clean(text);
  if (!p || p.length > 60) return null;
  const i = body.toLowerCase().indexOf(p.toLowerCase());
  if (i < 0) return null;
  const before = body.slice(0, i); const after = body.slice(i + p.length);
  if (REPEAT.test(p) || REPEAT_BEFORE.test(before) || FUTURE.test(p) || VAGUE.test(p) || /下个?\s*$/.test(before)) return null;
  const at = recordedAt instanceof Date ? recordedAt : new Date(recordedAt ?? NaN);
  const day = recordedDay(at, tz);
  if (!day) return null;
  const got = absolute(p, before, after) ?? (relative && !/(?:19|20)\d{2}/.test(p) ? relativeTo(p, day, tz, at) : null);
  if (!got) return null;
  const start = got.value.slice(0, 4) + (got.precision === 'decade' ? '' : got.value.slice(4));
  if (start > day.slice(0, start.length)) return null;                       // 比记下那天还晚：不是已经发生的
  const end = got.end && got.end.value <= day.slice(0, got.end.value.length) ? got.end : null;
  return { value: got.value, precision: got.precision, ...(end ? { end } : {}), label: p, approximate: true, guessed: true };
}
