// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:quota — 旧树：getEntitlementsForTier(tier) 转给 host.ports.quota.entitlementsForTier(tier)。档位表、OSS 那一套不设限的、认不出的档位按 free 算，都是 account 的口径，在端口那边；引擎只拿回那一档的整张上限表*/
import { port, MemoryPortMissing } from '../_host/binding.mjs';

/**
 * 那一档的上限，形状与旧树 TierEntitlements 相同（驼峰字段：extractChunksHourly / extractChunksMonthly / importQueueWeight /
 * importSourcesMonthly / archiveFilesLimit / archiveBytesLimit / memoryItemsLimit …；null＝不限）。
 *
 * 引擎是先定档位、再按档位问上限的（ingest-budget 的 tier 由调用方给，可能是 undefined），所以要按档位问，
 * 不能用今天端口上按 userId 的 quota.entitlements(userId)——端口提案：quota.entitlementsForTier(tier)。
 * @param {unknown} tier 'free' | 'pro' | 'ultra'；缺省或认不出由 account 按 free 处理
 */
export function getEntitlementsForTier(tier) {
  const quota = port('quota');
  if (typeof quota.entitlementsForTier !== 'function') throw new MemoryPortMissing('quota.entitlementsForTier');
  return quota.entitlementsForTier(tier);
}
