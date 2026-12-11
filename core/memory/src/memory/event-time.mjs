// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Conservative "when did this happen" parser for the life timeline.
 *
 * This is a *best-effort* helper (see PHASE_2026-08_自我管理改版 §2.1): it only
 * fires on an EXPLICIT past-year reference in the text so that ordinary "today"
 * notes never get mislabeled with a wrong event time. When in doubt it returns
 * null and the timeline falls back to `created_at`.
 *
 * It intentionally does NOT call an LLM — deterministic and cheap so it can run
 * on every capture without cost. Richer extraction can be layered on later via
 * the LLM extract pipeline populating `event_time` on candidates directly.
 */

const MONTH_ZH = { '春': '02', '夏': '05', '秋': '08', '冬': '11' };

/**
 * @param {string} text
 * @param {object} [opts]
 * @param {Date}   [opts.now] – reference "now" (defaults to current time).
 * @returns {null | { value: string, precision: string, label: string|null, approximate: boolean }}
 */
export function parseEventTimeFromText(text, { now = new Date() } = {}) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const t = text.trim();
  const curYear = now.getFullYear();
  // Guard: only accept plausible life-history years so stray 4-digit numbers
  // (amounts, ids) don't masquerade as dates.
  const inRange = (y) => y >= 1900 && y <= curYear;

  // 1) Full ISO date: 2015-07-03 / 2015/7/3
  let m = t.match(/\b(19|20)\d{2}[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (m) {
    const y = Number(m[0].slice(0, 4));
    const mo = String(Number(m[2])).padStart(2, '0');
    const d = String(Number(m[3])).padStart(2, '0');
    if (inRange(y) && Number(mo) >= 1 && Number(mo) <= 12 && Number(d) >= 1 && Number(d) <= 31) {
      return { value: `${y}-${mo}-${d}`, precision: 'day', label: null, approximate: false };
    }
  }

  // 2) 年 + 月：2015年7月 / 2015-07
  m = t.match(/\b((?:19|20)\d{2})\s*[-年]\s*(\d{1,2})\s*月?/);
  if (m && inRange(Number(m[1])) && Number(m[2]) >= 1 && Number(m[2]) <= 12) {
    const y = Number(m[1]);
    const mo = String(Number(m[2])).padStart(2, '0');
    return { value: `${y}-${mo}`, precision: 'month', label: null, approximate: true };
  }

  // 3) 年 + 季节：2015年夏天
  m = t.match(/\b((?:19|20)\d{2})\s*年?\s*(春|夏|秋|冬)/);
  if (m && inRange(Number(m[1]))) {
    const y = Number(m[1]);
    return { value: `${y}-${MONTH_ZH[m[2]]}`, precision: 'month', label: `${y}年${m[2]}天`, approximate: true };
  }

  // 4) 十年代：1990s / 90年代 → decade (coarse)
  m = t.match(/\b((?:19|20)\d0)\s*s\b/i) || t.match(/\b((?:19|20)\d0)\s*年代/);
  if (m && inRange(Number(m[1]))) {
    return { value: `${m[1]}s`, precision: 'decade', label: null, approximate: true };
  }

  // 5) 纯年份：2015年 / 在 2015
  m = t.match(/\b((?:19|20)\d{2})\s*年/) || t.match(/(?:在|于)\s*((?:19|20)\d{2})\b/);
  if (m && inRange(Number(m[1]))) {
    return { value: m[1], precision: 'year', label: null, approximate: true };
  }

  return null;
}

export default { parseEventTimeFromText };
