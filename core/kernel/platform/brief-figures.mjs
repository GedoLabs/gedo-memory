// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 简报卡的图块数据：数字、日期、序列**全部服务端填**。
 *
 * 这一层是纯函数：喂进来的是已经算好的事实（待办列表、每日完成数、记忆数……），
 * 吐出去的是 `BriefFigure`（形状见 packages/genui-schema 的 cards.ts，镜像校验在 contract.mjs）。
 * 探测器（observation.service）、简报信号层（signals.mjs）、复盘详情的周带（review shape）共用它——
 * 同一张周带在三处长得一样，是「屏上每个数字都能指回一个字段」的前提。
 */
import { shiftDay, weekdayOf } from './brief-period.mjs';

const WEEKDAY = {
  zh: ['一', '二', '三', '四', '五', '六', '日'],
  en: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  ja: ['月', '火', '水', '木', '金', '土', '日'],
};

/** `M/D`（9/25）：卡上的日期统一写法，不带年、不补零。 */
export function shortDate(key) {
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(String(key || ''));
  return m ? `${Number(m[1])}/${Number(m[2])}` : String(key || '');
}

/** 一段日子（今天卡逾期那一行的「10/10–10/11」）：同一天只写一次。 */
export function shortDateRange(fromKey, toKey) {
  const a = shortDate(fromKey);
  const b = shortDate(toKey);
  return !b || a === b ? a : `${a}–${b}`;
}

/** 一周七天：每天完成 / 计划，标 star（当天全完成）/ gap（有计划一件没做）/ reflection / highlight。 */
export function weekFigure({ weekStart, todayKey, dailyCompletion = {}, reflectionDays = [], highlightDays = [], lang = 'en' }) {
  const names = WEEKDAY[lang] || WEEKDAY.en;
  const refl = new Set(reflectionDays);
  const high = new Set(highlightDays);
  const days = [];
  for (let i = 0; i < 7; i++) {
    const date = shiftDay(weekStart, i);
    const row = dailyCompletion[date] || { total: 0, done: 0 };
    const future = !!todayKey && date > todayKey;
    const marks = [];
    if (!future && row.total > 0 && row.done === row.total) marks.push('star');
    if (!future && date !== todayKey && row.total > 0 && row.done === 0) marks.push('gap');
    if (refl.has(date)) marks.push('reflection');
    if (high.has(date)) marks.push('highlight');
    days.push({
      label: names[(weekdayOf(date) - 1)],
      date, done: row.done || 0, planned: row.total || 0,
      ...(marks.length ? { marks } : {}),
      ...(date === todayKey ? { today: true } : {}),
      ...(future ? { future: true } : {}),
    });
  }
  return { kind: 'week', days };
}

/** 完成时刻的 24 小时分布（下标是账号时区的小时）。window = 最密的连续 3 小时。 */
export function hoursFigure(hours) {
  const counts = new Array(24).fill(0);
  for (const h of hours) if (Number.isInteger(h) && h >= 0 && h < 24) counts[h]++;
  const total = counts.reduce((a, b) => a + b, 0);
  let best = { from: 0, count: -1 };
  for (let from = 0; from < 24; from++) {
    let c = 0;
    for (let k = 0; k < 3; k++) c += counts[(from + k) % 24];
    if (c > best.count) best = { from, count: c };
  }
  return { kind: 'hours', counts, total, window: { from: best.from, to: (best.from + 3) % 24 } };
}

/**
 * 挪期轨迹：origin → moved… → now。history 是 store.updateTask 记的 `reschedule_history`
 *（{from,to,at}，最近 5 次）；没有历史（老数据）返回 null，调用方就不画这块图。
 *
 * count 是 `reschedule_count`。它比留下的轨迹多（轨迹只留最近 5 次；10-01 之前挪的那几次只计了数、
 * 没留日子）时，第一格是某一次挪到的日子，不是原定——否则卡上写「改期 5 次」，图上却从「原定」只挪了 3 次。
 */
export function trailFigure(history, currentDate, count = 0) {
  const hist = Array.isArray(history) ? history.filter(h => h && h.from && h.to) : [];
  if (!hist.length || !currentDate) return null;
  const first = (Number(count) || 0) > hist.length ? 'moved' : 'origin';
  const nodes = [{ date: String(hist[0].from).slice(0, 10), state: first }];
  for (let i = 0; i < hist.length; i++) {
    const to = String(hist[i].to).slice(0, 10);
    const last = i === hist.length - 1;
    nodes.push({ date: to, state: last && to === String(currentDate).slice(0, 10) ? 'now' : 'moved' });
  }
  if (nodes[nodes.length - 1].state !== 'now') nodes.push({ date: String(currentDate).slice(0, 10), state: 'now' });
  return { kind: 'trail', nodes: nodes.slice(-5) };
}

/** 挪期发生在一天的哪一段（所有几次都同一段才返回，否则 null）。 */
export function rescheduleDaypart(history, hourOf) {
  const parts = (Array.isArray(history) ? history : [])
    .map(h => hourOf(h?.at))
    .filter(h => Number.isInteger(h))
    .map(h => (h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening'));
  if (parts.length < 2) return null;
  return parts.every(p => p === parts[0]) ? parts[0] : null;
}

export function progressFigure(percent, lastDate = null) {
  const p = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  return { kind: 'progress', percent: p, ...(lastDate ? { last: String(lastDate).slice(0, 10) } : {}) };
}

/** 序列小线：至少两个点才画。direction 看首尾。 */
export function sparkFigure(series, { fromLabel, toLabel } = {}) {
  const points = (Array.isArray(series) ? series : [])
    .filter(p => p && p.at && typeof p.score === 'number')
    .map(p => ({ at: String(p.at).slice(0, 10), value: p.score }));
  if (points.length < 2) return null;
  const d = points[points.length - 1].value - points[0].value;
  return {
    kind: 'spark', points,
    direction: Math.abs(d) < 0.3 ? 'flat' : d > 0 ? 'up' : 'down',
    ...(fromLabel ? { from_label: fromLabel } : {}),
    ...(toLabel ? { to_label: toLabel } : {}),
  };
}

export function compareFigure(rows) {
  return { kind: 'compare', rows: rows.map(r => ({ label: r.label, value: Number(r.value) || 0, display: r.display ?? String(r.value ?? 0), ...(r.strong ? { strong: true } : {}) })) };
}

export function statFigure({ value, delta = null, direction = null, prev = null, caption = null }) {
  return {
    kind: 'stat', value: String(value),
    ...(caption ? { caption } : {}),
    ...(delta ? { delta } : {}),
    ...(direction ? { direction } : {}),
    ...(prev ? { prev: String(prev) } : {}),
  };
}

export function quoteFigure(text, source = null) {
  const t = String(text || '').trim();
  return t ? { kind: 'quote', text: t.slice(0, 200), ...(source ? { source: String(source).slice(0, 80) } : {}) } : null;
}

export function listFigure(style, items) {
  const rows = (items || []).filter(i => i && i.title);
  return rows.length ? { kind: 'list', style, items: rows.slice(0, 6) } : null;
}

export function timelineFigure(items) {
  const rows = (items || []).filter(i => i && i.title);
  return rows.length ? { kind: 'timeline', items: rows.slice(0, 8) } : null;
}

export default {
  shortDate, shortDateRange, weekFigure, hoursFigure, trailFigure, rescheduleDaypart, progressFigure, sparkFigure,
  compareFigure, statFigure, quoteFigure, listFigure, timelineFigure,
};
