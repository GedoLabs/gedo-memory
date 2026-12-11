// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../store/data-dir.mjs';

/**
 * Append-only analytics event log (P0 write-amplification fix).
 *
 * The beacon endpoint is public and unauthenticated; when events lived inside
 * store.json every landing-page visit rewrote the ENTIRE store. Events now go
 * to monthly JSONL files under data/analytics/ via appendFileSync — O(row)
 * instead of O(store), and never contended with business writes.
 *
 *   data/analytics/events-YYYY-MM.jsonl
 *
 * Consumers: Store().addAnalyticsEvent / listAnalyticsEventsSince delegate
 * here, so the beacon route and admin-console dashboards are unchanged.
 * A torn final line from a crash mid-append is tolerated (reader skips
 * unparseable lines). Retention matches the old behaviour: 180 days.
 */

const ANALYTICS_DIR = path.join(DATA_DIR, 'analytics');
const RETENTION_DAYS = 180;
const PRUNE_INTERVAL_MS = 6 * 3600 * 1000;

let _lastPrune = 0;

function ensureDir() {
  if (!fs.existsSync(ANALYTICS_DIR)) fs.mkdirSync(ANALYTICS_DIR, { recursive: true });
}

function monthOf(iso) {
  return String(iso).slice(0, 7); // YYYY-MM
}

function fileForMonth(month) {
  return path.join(ANALYTICS_DIR, `events-${month}.jsonl`);
}

/** Drop whole monthly files that end before the retention cutoff. */
function pruneOldFiles(now = Date.now()) {
  if (now - _lastPrune < PRUNE_INTERVAL_MS) return;
  _lastPrune = now;
  const cutoffMonth = monthOf(new Date(now - RETENTION_DAYS * 24 * 3600 * 1000).toISOString());
  let entries;
  try { entries = fs.readdirSync(ANALYTICS_DIR); } catch { return; }
  for (const name of entries) {
    const m = name.match(/^events-(\d{4}-\d{2})\.jsonl$/);
    if (m && m[1] < cutoffMonth) {
      try { fs.unlinkSync(path.join(ANALYTICS_DIR, name)); } catch { /* best effort */ }
    }
  }
}

/** Append one event row. Row must already carry id/ts (Store() builds it). */
export function appendAnalyticsEvent(row) {
  ensureDir();
  fs.appendFileSync(fileForMonth(monthOf(row.ts)), JSON.stringify(row) + '\n', 'utf8');
  pruneOldFiles();
}

/**
 * All events with ts >= sinceIso (or everything in retention when omitted),
 * ascending by insertion order. Dedupes by id — insurance against a re-run
 * of the store.json migration ever double-appending.
 */
export function listAnalyticsEventsSince(sinceIso) {
  let entries;
  try { entries = fs.readdirSync(ANALYTICS_DIR); } catch { return []; }
  const sinceMonth = sinceIso ? monthOf(sinceIso) : null;
  const files = entries
    .map((name) => name.match(/^events-(\d{4}-\d{2})\.jsonl$/))
    .filter(Boolean)
    .map((m) => m[1])
    .filter((month) => !sinceMonth || month >= sinceMonth)
    .sort();

  const rows = [];
  const seen = new Set();
  for (const month of files) {
    let raw;
    try { raw = fs.readFileSync(fileForMonth(month), 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; } // torn/corrupt line
      if (!e || (sinceIso && e.ts < sinceIso)) continue;
      if (e.id) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
      }
      rows.push(e);
    }
  }
  return rows;
}

/**
 * 抹掉某个用户的全部埋点行（账号删除时调用）。
 *
 * 追加式 JSONL 不能就地删行，所以整月重写：读 → 过滤 → 原子替换。
 * 一次账号删除做一遍 O(文件) 是完全可接受的代价 —— 而**不做**的代价是
 * 「用户删了号，行为日志还留着」，那是本仓立过碑的 wipe 漏删红线。
 *
 * `match`（可选）只抹这个人里再满足它的那几行——删掉一个世界的数据时只清那个世界的行（channel 'world'）。
 *
 * @returns {number} 抹掉的行数
 */
export function purgeAnalyticsForUser(userId, match = null) {
  if (!userId) return 0;
  let entries;
  try { entries = fs.readdirSync(ANALYTICS_DIR); } catch { return 0; }
  let removed = 0;

  for (const name of entries) {
    if (!/^events-\d{4}-\d{2}\.jsonl$/.test(name)) continue;
    const file = path.join(ANALYTICS_DIR, name);
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }

    const kept = [];
    let touched = false;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let e;
      // 解析不了的残行原样留着：它可能是崩溃时截断的半行，不该因为读不懂就丢掉
      // 别人的数据；反正它也不含可识别的 user_id。
      try { e = JSON.parse(line); } catch { kept.push(line); continue; }
      if (e?.user_id === userId && (!match || match(e))) { removed++; touched = true; continue; }
      kept.push(line);
    }
    if (!touched) continue;

    // 先写临时文件再 rename：中途崩溃不会留下一个被截断的月度日志。
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    }
  }
  return removed;
}

/**
 * 原始埋点最早从哪天起还在（最早那个月文件的 1 号）；一个文件都没有返回 null。
 * 保留期按整月删，所以留下来的最早一个月是完整的——除非埋点就是从那个月中间开始的，那也只是前几天为零。
 * 运营统计的逐日快照据此决定往前补到哪：更早的日子不是「零访问」，是「没有数据」。
 */
export function earliestRetainedDay() {
  let entries;
  try { entries = fs.readdirSync(ANALYTICS_DIR); } catch { return null; }
  const months = entries.map((n) => n.match(/^events-(\d{4}-\d{2})\.jsonl$/)).filter(Boolean).map((m) => m[1]).sort();
  return months.length ? `${months[0]}-01` : null;
}

/** True once the legacy store.json array has been drained to JSONL. */
export function isMigrated() {
  return fs.existsSync(path.join(ANALYTICS_DIR, '.migrated'));
}

/** One-shot import of the legacy store.json rows; caller clears the array. */
export function migrateLegacyRows(rows) {
  ensureDir();
  let count = 0;
  const byMonth = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.ts) continue;
    const month = monthOf(row.ts);
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push(JSON.stringify(row));
    count += 1;
  }
  for (const [month, lines] of byMonth) {
    fs.appendFileSync(fileForMonth(month), lines.join('\n') + '\n', 'utf8');
  }
  fs.writeFileSync(path.join(ANALYTICS_DIR, '.migrated'), new Date().toISOString(), 'utf8');
  return count;
}

export default { appendAnalyticsEvent, listAnalyticsEventsSince, isMigrated, migrateLegacyRows };
