// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 5 段式 cron 的「下次触发时刻」求值。
 *
 * ── 为什么要自己写 ────────────────────────────────────────────────────────
 * 仓里只有 `node-cron`，它只暴露 `schedule / validate / getTasks` —— **算不了
 * 下次触发**。而委托要长出周期表达就必须算：`delegation.next_run_at` 是个绝对
 * 时刻，跟 `remind_at` 同一个形状，靠它才能被扫描器捡起来。
 *
 * ── 它修的是一个现存缺陷 ──────────────────────────────────────────────────
 * 改造前 `on:'scheduled'` **只是单次**：`runScheduledForAllUsers` 扫
 * `scheduled_date === today`，执行后不推进。所以方案自己举的招牌例子
 * 「每周五自动发周报」**建一条只会跑一次，之后永远不再触发**。
 *
 * ── 时区 ──────────────────────────────────────────────────────────────────
 * cron 表达式说的是**用户所在时区的墙钟**（「每周五 9 点」是他的 9 点）。
 * 所以求值全程在墙钟域里走，只在最后一步用 `wallClockToUtcIso` 的两遍法换成
 * 绝对时刻 —— DST 的处理交给已经立过碑的那套，不在这里另起一份。
 */

import { wallClockToUtcIso, toWallClock, FALLBACK_TIMEZONE } from '../platform/timezone.mjs';

/** 各字段的取值域（`dow` 允许 7＝周日，与 crontab 惯例一致）。 */
const RANGES = {
  minute: [0, 59], hour: [0, 23], dom: [1, 31], month: [1, 12], dow: [0, 7],
};
const FIELD_ORDER = ['minute', 'hour', 'dom', 'month', 'dow'];

/**
 * 把一个字段解析成命中集合。
 * 支持 `*` / `n` / `a,b` / `a-b` / `*​/n` / `a-b/n`，解析不了返回 null（调用方按非法处理）。
 */
function parseField(raw, field) {
  const [lo, hi] = RANGES[field];
  const out = new Set();
  for (const part of String(raw).split(',')) {
    const [spec, stepRaw] = part.split('/');
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) return null;

    let from, to;
    if (spec === '*') { from = lo; to = hi; }
    else if (spec.includes('-')) {
      const [a, b] = spec.split('-').map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
      from = a; to = b;
    } else {
      const n = Number(spec);
      if (!Number.isInteger(n)) return null;
      from = n; to = n;
    }
    if (from < lo || to > hi || from > to) return null;
    for (let v = from; v <= to; v += step) out.add(v);
  }
  // 周日两种写法归一成 0，免得 `0` 与 `7` 被当成两个日子。
  if (field === 'dow' && out.has(7)) { out.delete(7); out.add(0); }
  return out.size ? out : null;
}

/**
 * 解析整条表达式。
 * @returns {{minute:Set,hour:Set,dom:Set,month:Set,dow:Set,domRestricted:boolean,dowRestricted:boolean}|null}
 */
export function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const out = {};
  for (let i = 0; i < 5; i++) {
    const f = FIELD_ORDER[i];
    const set = parseField(parts[i], f);
    if (!set) return null;
    out[f] = set;
  }
  // crontab 的经典语义：**日与星期都被限定时取「或」不是「与」**
  // （`0 9 1 * 1` ＝ 每月 1 号**或**每周一，不是「1 号且恰好是周一」）。
  // 这条错了会让「每月 1 号发月报」在非周一的月初静默不触发。
  out.domRestricted = parts[2] !== '*';
  out.dowRestricted = parts[4] !== '*';
  return out;
}

/** 表达式合法吗（迁移与表单校验共用）。 */
export function isValidCron(expr) {
  return parseCron(expr) !== null;
}

/** 该墙钟日期是否命中「日/月/星期」三段。 */
function dayMatches(c, y, mo, d) {
  if (!c.month.has(mo)) return false;
  const dowIdx = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const domOk = c.dom.has(d);
  const dowOk = c.dow.has(dowIdx);
  if (c.domRestricted && c.dowRestricted) return domOk || dowOk;   // 见 parseCron 注释
  if (c.domRestricted) return domOk;
  if (c.dowRestricted) return dowOk;
  return true;
}

const DAYS_IN = (y, mo) => new Date(Date.UTC(y, mo, 0)).getUTCDate();

/**
 * 下一次触发的绝对时刻（严格晚于 `from`）。
 *
 * @param {string} expr 5 段式 cron
 * @param {Date|string} from 起点（含），返回值严格大于它
 * @param {string} timeZone 账号时区；cron 说的是这个时区的墙钟
 * @param {{horizonDays?:number}} [opts]
 * @returns {string|null} ISO 绝对时刻；表达式非法或视野内无解返回 null
 */
export function nextCronOccurrence(expr, from, timeZone = FALLBACK_TIMEZONE, opts = {}) {
  const c = parseCron(expr);
  if (!c) return null;
  const start = from instanceof Date ? from : new Date(from);
  if (!Number.isFinite(start.getTime())) return null;

  // 起点换成用户时区的墙钟，之后整段推演都在墙钟域里 —— 跨 DST 时「每天 9 点」
  // 仍然是 9 点，而不是被偏移拖成 8 点或 10 点。
  const wall = toWallClock(timeZone, start);
  if (!wall) return null;
  let [y, mo, d] = wall.slice(0, 10).split('-').map(Number);
  const [h0, mi0] = wall.slice(11, 16).split(':').map(Number);

  // 视野：默认 366 天。周期性表达式的最长间隔是「每年某天」，一年足够；
  // 无解（如 `0 0 30 2 *` 二月三十号）时诚实返回 null，不空转。
  const horizon = Number.isInteger(opts.horizonDays) ? opts.horizonDays : 366;
  let firstDay = true;

  for (let day = 0; day <= horizon; day++) {
    if (day > 0) {
      d += 1;
      if (d > DAYS_IN(y, mo)) { d = 1; mo += 1; }
      if (mo > 12) { mo = 1; y += 1; }
      firstDay = false;
    }
    if (!dayMatches(c, y, mo, d)) continue;

    for (const hh of [...c.hour].sort((a, b) => a - b)) {
      // 起点当天只看「晚于此刻」的时刻 —— 返回值必须严格大于 from，
      // 否则推进 next_run_at 时会原地踏步、同一分钟被反复触发。
      if (firstDay && hh < h0) continue;
      for (const mm of [...c.minute].sort((a, b) => a - b)) {
        if (firstDay && hh === h0 && mm <= mi0) continue;
        const iso = wallClockToUtcIso(
          `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
          + `T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
          timeZone,
        );
        // DST「春跳」当天那一小时不存在，换算会落到别的时刻上；只接受严格前进的解。
        if (iso && new Date(iso).getTime() > start.getTime()) return iso;
      }
    }
  }
  return null;
}

/**
 * 委托的排期规则 → 下一次触发的绝对时刻。
 *
 * 形状与 `user-cron-task` 的 `schedule_rule` 一致，**为的就是迁移时零映射**。
 */
export function nextRunAt(schedule, from = new Date(), timeZone = FALLBACK_TIMEZONE) {
  if (!schedule || typeof schedule !== 'object') return null;
  if (schedule.type === 'once') {
    const t = new Date(schedule.once_at);
    if (!Number.isFinite(t.getTime())) return null;
    // 一次性排期过了就没有下一次 —— 返回 null 让调用方把委托收尾，
    // 而不是让它永远挂在「已排期」上。
    return t.getTime() > new Date(from).getTime() ? t.toISOString() : null;
  }
  if (schedule.type === 'cron') {
    return nextCronOccurrence(schedule.cron_expr, from, schedule.timezone || timeZone);
  }
  return null;
}

export default { parseCron, isValidCron, nextCronOccurrence, nextRunAt };
