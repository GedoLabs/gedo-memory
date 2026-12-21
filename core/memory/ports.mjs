// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆给下层模块的端口（manifest.providePorts；与 host/ports.mjs 相反的方向——那一份是记忆**要**的）。
 *   createPorts(host) → { account: { usageCounts: { memoryItems }, activitySources: { memChanges, noteEvents, slots }, dataExport: { build } } }
 * account 在记忆之下、不能 import 记忆；它在 manifest.ports 里声明要什么，组合根把这里的实现注入它的 host.ports。
 *   usageCounts.memoryItems(userId)      → number   记忆条数，含被排除的（旧 billing 额度摘要：memStore.countEpisodes(…, { includeExcluded: true })）
 *   activitySources.memChanges(userId)   → 记忆变更流水行[]（旧 jobs/activity-daily：listChanges(uid, { limit: MAX_SAFE_INTEGER })）
 *   activitySources.noteEvents(userId)   → 知识笔记事件元数据[]（旧 listNoteEventMeta(uid)）
 *   activitySources.slots(userId)        → 资料槽位状态 { slots: {…} }（旧 readSlotFills(uid)，不是数组）
 *   dataExport.build(userId, opts)       → buildPack 的回值 { buffer, filename, asciiFilename, manifest, integrity, warnings }：代为导出（12-13）的导出包，
 *                                          与本人导出 GET /v1/memory/export.gmp 同一个 buildPack；opts＝{ displayName?, conversations?, tz? }（account 按账号行与设置给）
 * 这两个端口是几家合交的（usageCounts 还有 tasks 的 activeGoals、records 的 records；activitySources 九路）：记忆只交自己那几个方法，
 * 组合根要按方法名合并。
 */
import { bindHost } from './src/_host/binding.mjs';
import { getMemoryStore } from './src/memory/store/index.mjs';
import { listChanges } from './src/memory/change-log.mjs';
import { listNoteEventMeta } from './src/memory/knowledge-store.mjs';
import { readSlotFills } from './src/memory/slot-fills.mjs';

export const ACCOUNT_USAGE_METHODS = Object.freeze(['memoryItems']);
export const ACCOUNT_ACTIVITY_METHODS = Object.freeze(['memChanges', 'noteEvents', 'slots']);

export function createPorts(host) {
  if (!host) throw new TypeError('memory createPorts(host): host is required');
  bindHost(host);
  return {
    account: {
      usageCounts: {
        memoryItems: (userId) => getMemoryStore().countEpisodes(userId, { includeExcluded: true }),
      },
      activitySources: {
        memChanges: (userId) => listChanges(userId, { limit: Number.MAX_SAFE_INTEGER }),
        noteEvents: (userId) => listNoteEventMeta(userId),
        slots: (userId) => readSlotFills(userId),
      },
      // 用到才加载导出器（它拉着 schema 校验与各层读取，别在起动时就装进来）
      dataExport: {
        build: async (userId, opts = {}) => (await import('./src/gmp/exporter.mjs')).buildPack(userId, opts),
      },
    },
  };
}

export default { createPorts };
