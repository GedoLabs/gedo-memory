// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一个月记了几件（1.0「记忆」概览顶上两行、按天和按年的那条细带、底下「这个月你……」那句；12-25）。照数拼，不调模型；纯函数。
 *
 * 数有两种，别混：
 *   按发生的日子（count / days / year）：和经历页按天、按年列的是同一批，旧版本不算，还没到的计划不算；
 *   按记下的日子（recorded）：这个月记下的，不管说的是哪年的事。刚说了一件小时候的事，加一的是它。
 */
import { countEpisodes } from '../src/memory/episode-page.mjs';
import { dayKeyOf, parsePeriodKey, periodLabel, shiftDay } from '../../kernel/platform/index.mjs';
import { whenOf } from './when.mjs';

/** 「将要发生」的，日子过了这么多天才归进经历里（两端经历页同一个数：TimelineView / FragmentStream 的 STALE_UPCOMING_DAYS）。 */
const STALE_UPCOMING_DAYS = 30;
/** 连着空这么多天才说是从哪天到哪天；零散的，空的总共不超过这么多天才一个个写，再多就改说记在几天里。 */
const GAP_DAYS = 3;

const num = (day) => Number(day.slice(8));
const days = (list) => list.map((d) => `${num(d)} 日`).join('、');
const enMonth = (day) => periodLabel(day.slice(0, 7), 'en');

/** 方面叫什么，和两端那一列写的是同一个词（英文嵌在句子里，换成能接在 about 后面的说法）。year：不是今年才给。 */
const SAY = {
  zh: {
    dims: { health: '健康', career: '事业', family: '家庭', finance: '财务', growth: '学习', social: '社交', hobby: '兴趣', self_realization: '自我' },
    noted: (n, { now, year, month }) => `${now ? '这个月' : `${year ? `${year} 年 ` : ''}${month} 月`}你记下 ${n} 件事`,
    mostly: (dim) => `，多半在${dim}上`, most: (dim) => `，${dim}最多`,
    every: '，每天都记了', since: (d) => `，${num(d)} 日以后还没记`, between: (a, b) => `，${num(a)} 日到 ${num(b)} 日没记`, on: (list) => `，${days(list)}没记`, spread: (n) => `，分在 ${n} 天里`,
    join: (noted, dim, gap) => `${noted}${dim}${gap}。`,
  },
  en: {
    dims: { health: 'health', career: 'your career', family: 'family', finance: 'your finances', growth: 'learning', social: 'your social life', hobby: 'hobbies', self_realization: 'yourself' },
    noted: (n, { now, year, start }) => `You noted ${n} thing${n === 1 ? '' : 's'} ${now ? 'this month' : `in ${enMonth(start)}${year ? ` ${year}` : ''}`}`,
    mostly: (dim) => `, mostly about ${dim}`, most: (dim) => `, most often about ${dim}`,
    every: ' Something every day.', since: (d) => ` Nothing noted since ${enMonth(d)} ${num(d)}.`, between: (a, b) => ` Nothing noted ${enMonth(a)} ${num(a)}–${num(b)}.`,
    on: (list) => ` Nothing noted on ${enMonth(list[0])} ${list.map(num).join(', ').replace(/, (\d+)$/, ' or $1')}.`, spread: (n) => ` Spread over ${n} days.`,
    join: (noted, dim, gap) => `${noted}${dim}.${gap}`,
  },
  ja: {
    dims: { health: '健康', career: '仕事', family: '家族', finance: 'お金', growth: '学び', social: '人間関係', hobby: '趣味', self_realization: '自分' },
    noted: (n, { now, year, month }) => `${now ? '今月' : `${year ? `${year} 年 ` : ''}${month} 月`}は ${n} 件を記録しました。`,
    mostly: (dim) => `${dim}のことが中心です。`, most: (dim) => `${dim}のことがいちばん多いです。`,
    every: '毎日記録しています。', since: (d) => `${num(d)} 日のあとは、まだ記録がありません。`, between: (a, b) => `${num(a)} 日から ${num(b)} 日は記録がありません。`, on: (list) => `${days(list)}は記録がありません。`, spread: (n) => `記録した日が ${n} 日あります。`,
    join: (noted, dim, gap) => `${noted}${dim}${gap}`,
  },
};

/** 哪一面最多：每条算它的第一面。只有一条的、并列的，说不出哪面多。 */
function topDimension(episodes) {
  const counts = new Map();
  for (const { dimensions } of episodes) { const id = dimensions?.[0]; if (SAY.zh.dims[id]) counts.set(id, (counts.get(id) || 0) + 1); }
  const [top, next] = [...counts].sort((a, b) => b[1] - a[1]);
  return top && top[1] > 1 && top[1] > (next?.[1] ?? 0) ? { id: top[0], count: top[1] } : null;
}

/** 从 first 到 last 哪几天没记，说成一句。open＝last 之后到现在也还空着；dated＝每条都说得出是哪天。 */
function gapText(c, noted, { first, last, open, dated }) {
  if (!noted.size || shiftDay(first, GAP_DAYS - 1) > last) return '';
  const empty = [];
  for (let d = first; d <= last; d = shiftDay(d, 1)) if (!noted.has(d)) empty.push(d);
  if (!empty.length) return c.every;
  let run = []; let longest = [];
  for (const d of empty) {
    run = run.length && shiftDay(run.at(-1), 1) === d ? [...run, d] : [d];
    if (run.length >= longest.length) longest = run;
  }
  if (longest.length < GAP_DAYS) return empty.length <= GAP_DAYS ? c.on(empty) : dated ? c.spread(noted.size) : '';
  const [from, to] = [longest[0], longest.at(-1)];
  return open && to === last && from > first ? c.since(shiftDay(from, -1)) : c.between(from, to);
}

/**
 * @param {object[]} list  整份碎片，连旧版本、不让 AI 提起的一起
 * @param {{ month: string, timezone: string, lang: 'zh'|'en'|'ja', now?: Date }} opts  month＝2026-12（parsePeriodKey 认得的月）
 */
export function memoryMonth(list, { month: key, timezone, lang, now = new Date() }) {
  const { year, month, start, end } = parsePeriodKey(key);
  const today = dayKeyOf(now, timezone);
  const all = list.map((ep) => ({ ep, when: whenOf(ep, timezone), written: dayKeyOf(ep.created_at, timezone) }));
  const current = all.filter(({ ep }) => ep.status !== 'superseded');
  const cutoff = shiftDay(today, -STALE_UPCOMING_DAYS);
  const happened = current.filter(({ ep, when }) => ep.life_event?.status !== 'upcoming' || (when.at && when.at < cutoff));

  const rows = happened.filter(({ when }) => when.month === key);
  const noted = new Map();
  for (const { when } of rows) if (when.day) noted.set(when.day, (noted.get(when.day) || 0) + 1);
  // 年代（2010s）说不出是哪一年
  const inYear = happened.filter(({ when }) => when.date && !when.date.endsWith('s') && Number(when.date.slice(0, 4)) === year);
  const months = Array(12).fill(0);
  for (const { when } of inYear) if (when.month) months[Number(when.month.slice(5)) - 1] += 1;
  // 从哪天开始记的。改过正文的，旧的那版也看：改一个字不该把开头往后挪
  const since = all.map(({ written }) => written).filter(Boolean).sort()[0] ?? null;

  const dimension = topDimension(rows.map(({ ep }) => ep));
  const isNow = key === today.slice(0, 7);
  const c = SAY[lang];
  const text = rows.length ? c.join(
    c.noted(rows.length, { now: isNow, start, month, year: String(year) === today.slice(0, 4) ? null : year }),
    dimension ? c[dimension.count * 2 > rows.length ? 'mostly' : 'most'](c.dims[dimension.id]) : '',
    // 今天还没过完，空着不算没记；这个月才开始用的，从开始那天看起
    gapText(c, noted, {
      first: since > start ? since : start, last: isNow ? shiftDay(today, -1) : end,
      open: isNow && !noted.has(today), dated: rows.every(({ when }) => when.day),
    }),
  ) : null;

  return {
    month: key, today, timezone,
    count: rows.length,
    days: [...noted].map(([date, count]) => ({ date, count })).sort((a, b) => (a.date < b.date ? -1 : 1)),
    year: { year, count: inYear.length, months },
    total: countEpisodes(list).current,
    recorded: { count: current.filter(({ written }) => written.slice(0, 7) === key).length, ...(since ? { since } : {}) },
    ...(dimension ? { dimension } : {}),
    ...(text ? { text } : {}),
  };
}
