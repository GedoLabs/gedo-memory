// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:context — 旧树：deliverableBytes(userId) 转给 host.ports.context.deliverableBytes(userId)。交付物归 skills；记忆只在算档案容量（memory/collection-store.mjs archiveUsage）时要它们占了多少字节*/
import { port } from '../_host/binding.mjs';

/**
 * 交付物占用的字节，与旧树同：一个数，没有就是 0。
 * 端口签名提案：context.deliverableBytes(userId) → number——host/ports.mjs 今天写的是 (userId, deliverableId) → Buffer | null，
 * 那是「取一份交付物的原件」，引擎从没要过。端口给 null / undefined / 非数 → 0（调用方做加法）。
 * @param {string} userId
 * @returns {number}
 */
export function deliverableBytes(userId) {
  return Number(port('context').deliverableBytes(userId)) || 0;
}
