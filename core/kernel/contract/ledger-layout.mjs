// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 账本集合的落盘布局（内核 store/ledger.mjs 写、sovereignty 的文件轨认）：
 *   DATA_DIR/ledgers/<集合名>/<分区第 1 段>/…/<分区最后一段>.jsonl
 * 集合名原样（manifest 的键，只有字母数字下划线）；分区各段经 encodeSegment（URI 编码，`.` 也编，空串记 `_`），
 * 所以任何一段都不会是 `.` / `..`、不会带 `/`。第一段约定是持有者（ownerKey）。
 *
 * 放进合同是因为两边要一字不差：内核按它写，sovereignty 按它从路径认出集合与持有者（不 import 内核内部）。
 */
export const LEDGER_DIR = 'ledgers';
export const LEDGER_EXT = '.jsonl';
export const encodeSegment = (v) => encodeURIComponent(String(v)).replace(/\./g, '%2E') || '_';
export const decodeSegment = (s) => decodeURIComponent(s);

/**
 * 相对数据根的路径段（已按 / 拆开）→ { collection, ownerId, partition } | null。
 * 只认形状：段数 = 2 + 分区段数、最后一段带 .jsonl；分区段数由调用方按集合给（arityOf(collection)，不认识的集合回 null）。
 */
export function parseLedgerPath(segments, arityOf) {
  if (!Array.isArray(segments) || segments[0] !== LEDGER_DIR || segments.length < 3) return null;
  const collection = segments[1];
  const arity = arityOf(collection);
  if (!Number.isInteger(arity) || arity < 1 || segments.length !== 2 + arity) return null;
  const last = segments[segments.length - 1];
  if (!last.endsWith(LEDGER_EXT) || last.length === LEDGER_EXT.length) return null;
  const raw = [...segments.slice(2, -1), last.slice(0, -LEDGER_EXT.length)];
  let partition;
  try { partition = raw.map(decodeSegment); } catch { return null; }
  if (partition.some((p) => !p)) return null;
  return { collection, ownerId: partition[0], partition };
}
