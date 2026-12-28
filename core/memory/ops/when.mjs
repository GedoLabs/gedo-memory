// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一条记忆算哪天：写了发生的日子的算那天，只写到月、季、年的只到那一级，没写的算记下的那天（账号时区）。
 * 和两端经历页排的是同一条规矩（mobile components/v2/memory/eventTime.ts 的 resolveEpisodeTime，web 同名）。纯函数。
 */
import { episodeSpan } from '../src/memory/time-intent.mjs';
import { dayKeyOf } from '../../kernel/platform/index.mjs';

const NOWHEN = Object.freeze({ date: null, day: null, month: null, from: '', to: '', at: '' });
const key = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * @returns {{ date: string|null, day: string|null, month: string|null, from: string, to: string, at: string }}
 *   date   说得到哪一级就给到哪一级（2026-12-21、2026-12、2026-Q4、2026、2010s）；只有「大学时期」这种说法、没有年份的是 null
 *   day / month  说得到那一级才有
 *   from / to    盖住的是哪几天，按日子筛用
 *   at     排先后用：只到月、季、年的排在那一段的中间，没有年份的排最后
 */
export function whenOf(ep, timezone) {
  const et = ep?.event_time;
  if (!et?.value && !et?.label) {
    const day = dayKeyOf(ep?.created_at, timezone);
    return day ? { date: day, day, month: day.slice(0, 7), from: day, to: day, at: day } : NOWHEN;
  }
  const span = et.value ? episodeSpan(ep) : null;
  if (span?.basis !== 'event') return NOWHEN;
  const value = String(et.value).trim();
  const [from, to, at] = [key(span.from), key(span.to), key((span.from + span.to) / 2)];
  const day = et.precision === 'day' && from === to ? from : null;
  const month = day || (et.precision === 'month' && /^\d{4}-\d{2}/.test(value)) ? from.slice(0, 7) : null;
  // 季节、学期存的是那一段开头的月，说不出是几月：只给年
  const rough = /^\d{4}-\d{2}/.test(value) ? value.slice(0, 4) : value;
  return { date: day ?? month ?? rough, day, month, from, to, at };
}
