// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 删号前组合根逐模块调的收尾：按 ownerKey 删行做不到的那几样。
 * 记忆的 7 个集合由内核按 ownerKey 删；引擎自己的存储（manifest.ownStorage）在这里清——旧注销路由（domains/me/routes.mjs 的
 * eraseAccountData）亲手做的三步，原样：
 *   dir         data/memories/<uid>/ 整个目录（画像、情节、原文层、来源、知识、变更流水、资料槽位……）
 *   vectors     pgvector 后端下 memory_episode_embeddings 里这个人的行——要等它删完：夜间对账只走现存账号，漏下的行以后没人清
 *   legacy_kb   退役的旧知识库目录 data/knowledge-base/<uid>/ 的开发期残留
 * 自己兜错、不抛：哪一步失败记进 { failed: [步名] }（组合根记成 residue['memory.<步名>']），不拦别的模块、也不拦内核删行。
 * 经得起重跑（目录不在、行不在都算成功）。
 */
import { bindHost } from './src/_host/binding.mjs';
import { getMemoryStore } from './src/memory/store/index.mjs';
import { wipeLegacyKnowledgeBase } from './src/memory/collection-store.mjs';

export function createWipe(host) {
  if (!host) throw new TypeError('memory createWipe(host): host is required');
  bindHost(host);
  const log = host.kernel?.log ?? console;
  const fail = (failed, step, userId, e) => {
    failed.push(step);
    try { log.error?.('memory.wipe_step_failed', { step, userId, error: String(e?.message || e) }); } catch { /* 日志不该拦删号 */ }
  };
  return async (userId) => {
    if (!userId) return { failed: [] };
    const failed = [];
    let vectors = null;
    // pgvector 后端下返回 Promise（PG 里的向量行）；文件后端是同步布尔——目录同步删、向量行另等
    try { vectors = getMemoryStore().wipeUserMemory(userId); } catch (e) { fail(failed, 'dir', userId, e); }
    try { await vectors; } catch (e) { fail(failed, 'vectors', userId, e); }
    try { wipeLegacyKnowledgeBase(userId); } catch (e) { fail(failed, 'legacy_kb', userId, e); }
    return { failed };
  };
}

export default { createWipe };
