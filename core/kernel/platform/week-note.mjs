// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「## 当前时间」里周的口径。
 *
 * 为什么要写明：12-06（周日）跑自检集，模型把「下周五」算成 12-18——它把周日当成一周的头一天，「下周」就往后推了一整周。
 * 用例与产品的口径是周一到周日（scripts/eval/agent/lib/clock.mjs 的 next_weekday 也按这个算），
 * 所以在当前时间下面直接给出本周、下周各是哪几天，模型照着日期取，不再自己推。
 *
 * 纯函数、只依赖同目录的 timezone.mjs；旧树 conversation.service 与新树 tasks 的 timeSection 用同一份，两树逐字一致。
 */
import { toWallClock } from './timezone.mjs';

const DAY_MS = 86_400_000;

/** 'YYYY-MM-DD' 加 n 天（按日历算，不碰时区）。 */
function plusDays(ymd, n) {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/**
 * 本周、下周的起止（周一到周日），按账号时区的今天算。
 * @param {string} tz
 * @param {Date} [now]
 * @returns {{ thisWeek: [string, string], nextWeek: [string, string] } | null}
 */
export function weekRanges(tz, now = new Date()) {
  const wall = toWallClock(tz, now);
  if (!wall) return null;
  const today = wall.slice(0, 10);
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();   // 0＝周日
  const monday = plusDays(today, -((dow + 6) % 7));
  return {
    thisWeek: [monday, plusDays(monday, 6)],
    nextWeek: [plusDays(monday, 7), plusDays(monday, 13)],
  };
}

/** 接在「## 当前时间」那一行下面的一句。算不出来（时刻非法）回空串。 */
export function weekNote(tz, now = new Date()) {
  const r = weekRanges(tz, now);
  if (!r) return '';
  return `一周从周一算起：本周是 ${r.thisWeek[0]} 到 ${r.thisWeek[1]}，下周是 ${r.nextWeek[0]} 到 ${r.nextWeek[1]}；「下周五」这类说法取下周那几天里的那一天。`;
}

export default { weekRanges, weekNote };
