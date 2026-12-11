// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:quota — 旧树：sinceLastReset(events) 转给 host.ports.quota.sinceLastReset(events)。用量账本与运营台「用量重置」标记都是 account 的，「只数最后一条标记之后」的口径也归它；引擎只拿它切自己经 quota.usageEvents 读到的那几行*/
import { port, MemoryPortMissing } from '../_host/binding.mjs';

/**
 * 最后一条重置标记之后的事件（没有标记就原样返回），与旧树同义同形：收一个数组、还一个数组。
 * events 必须是 quota.usageEvents 给的落盘顺序（账期升序、文件内追加序）——「之后」按顺序判，不按 created_at。
 *
 * 引擎唯一的用法是 lib/ingest-budget.mjs 的 `sinceLastReset(store.listUsageEvents(userId, { limit }))`：手里只有行、没有 userId，
 * 所以对不上今天端口上的 quota.usageSince(userId, feature) → number——端口提案：quota.sinceLastReset(events) → events。
 * @param {object[]} events
 * @returns {object[]}
 */
export function sinceLastReset(events) {
  const quota = port('quota');
  if (typeof quota.sinceLastReset !== 'function') throw new MemoryPortMissing('quota.sinceLastReset');
  return quota.sinceLastReset(events);
}
