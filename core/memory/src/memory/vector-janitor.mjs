// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 向量对账器（闲时整理 E1 + E2，MEMORY_ARCHITECTURE §11.3）。
 *
 * 为什么必须有：写入时 `embedText()` 失败是**静默置 null 的非致命路径**
 * （source-pipeline 注释写明，embedEpisode 同理）——Ollama 没起、超时、模型
 * 换维度，都会留下一批「永远查不到」的碎片与档案块：向量路直接跳过它们，
 * 叠加 §8.1（TSS 语义项恒 0）后就只剩关键词整句匹配，检索质量静默降级。
 * 除了闲时补嵌，没有第二条修复路径。
 *
 *   E1 补嵌  episodes 缺向量 / 维度不匹配（换模型后的存量）→ 重新嵌入
 *            档案 chunks.jsonl 里 embedding=null 的块 → 重新嵌入
 *   E2 清孤儿 episode 已删但 embeddings.json 里还留着的向量 → 移除
 *
 * 三条纪律（§11.3）：
 *   1. 零 LLM 成本——只用本地嵌入 provider；provider 不可用时整体跳过（不是失败）
 *   2. 预算 + 断点——每用户每轮封顶，跑不完下一轮续（补嵌天然幂等，无需游标）
 *   3. 不改语义——只补向量、只删孤儿；碎片正文、档案原文一个字都不动
 *
 * `pause_memory` 不豁免本模块：它不读语义、不产生新内容，只对指针；
 * 而暂停期间照常补嵌，用户恢复时检索立刻是完整的。
 */

import { getMemoryStore } from './store/index.mjs';
import { embedText, embedEpisodesBatch, isEmbeddingAvailable, embeddingInfo, isCurrentChunkVector } from './embedding.mjs';
import { getSource, listSources, readChunks, saveChunks, updateSource } from './source-store.mjs';
import { mayProcessWithAI } from './source-privacy.mjs';
import { isEmbedPending } from './embed-backlog.mjs';

/** 每用户每轮的嵌入次数上限（碎片 + 档案块合计）。夜窗跑不完，明晚继续。 */
export const DEFAULT_EMBED_BUDGET = 200;
/** 碎片批量嵌入的批大小（provider 支持 batch 时一次一批）。 */
const EPISODE_BATCH = 32;
/** 档案块串行嵌入的并发（对齐 source-pipeline 的 EMBED_BATCH=4，别把本地 GPU 打满）。 */
const CHUNK_CONCURRENCY = 4;

/**
 * 哪几条记忆还没有向量：缺的，或维度不匹配的（换过模型的存量——searchEpisodesByVector 的 dim guard 会永久跳过它们，
 * 只有重嵌能救；别的模型产出的同维向量清单里本就不算「有」）。对账补的、记忆状态里写的是同一份。
 */
async function episodesWithoutVector(userId, episodes) {
  const activeDim = embeddingInfo()?.dim || null;
  const embedded = await getMemoryStore().listEmbeddedEpisodeIds(userId);
  return episodes.filter((e) => {
    const dim = embedded.get(e.id);
    if (dim === undefined) return true;                     // 缺
    return activeDim != null && dim !== activeDim;          // 维度陈旧
  });
}

/** 记忆状态里「还有 n 条没有向量」的 n。没配向量模型时夜里也补不了，不报这个数。 */
export async function countEpisodesWithoutVector(userId) {
  if (!isEmbeddingAvailable()) return 0;
  return (await episodesWithoutVector(userId, getMemoryStore().listEpisodes(userId, { limit: 100000, includeExcluded: true }) || [])).length;
}

/**
 * 单用户对账。
 * @param {string} userId
 * @param {{budget?: number, dryRun?: boolean}} [opts]
 * @returns {Promise<{episodesEmbedded:number, chunksEmbedded:number, orphansPruned:number,
 *                    episodesPending:number, chunksPending:number, skipped:string|null}>}
 */
export async function reconcileUserVectors(userId, { budget = DEFAULT_EMBED_BUDGET, dryRun = false } = {}) {
  const result = {
    episodesEmbedded: 0, chunksEmbedded: 0, orphansPruned: 0,
    episodesPending: 0, chunksPending: 0, skipped: null,
  };
  const store = getMemoryStore();

  // ── E2 清孤儿：零成本，即使嵌入服务挂了也照跑 ─────────────────────────
  const episodes = store.listEpisodes(userId, { limit: 100000, includeExcluded: true }) || [];
  const liveIds = new Set(episodes.map(e => e.id));
  // v2 D-2：经 store 走，pgvector 后端下是 Promise（清 PG 索引）；文件后端同步
  if (!dryRun) result.orphansPruned = await store.pruneOrphanEmbeddings(userId, liveIds);

  // ── E1 补嵌：需要本地嵌入 provider ───────────────────────────────────
  const info = embeddingInfo();
  const staleEpisodes = await episodesWithoutVector(userId, episodes);

  // 档案块：只扫已完成的来源（跑到一半的交给管线自己）
  const pendingChunkSources = [];
  for (const src of listSources(userId)) {
    if (src.status !== 'done' && src.status !== 'review') continue;
    // 带外补嵌通道正拿着它（T4）：两边都是整文件重写，撞上就有一方的成果被覆盖。
    if (isEmbedPending(userId, src.id)) continue;
    if (!mayProcessWithAI(src)) continue;   // 不发给模型的不送去算向量，也不算欠着
    const chunks = readChunks(userId, src.id);
    if (!chunks.length) continue;
    const missing = chunks.filter(c => !isCurrentChunkVector(c));
    if (missing.length) pendingChunkSources.push({ sourceId: src.id, chunks, missingCount: missing.length });
  }
  const totalChunksMissing = pendingChunkSources.reduce((n, s) => n + s.missingCount, 0);

  if (!isEmbeddingAvailable()) {
    // 未配置嵌入 provider（如 openai 档缺 key）：报告缺口但不算失败——明晚再来。
    // ⚠ 注意 isEmbeddingAvailable() 只查**配置**不查**连通**：Ollama provider 的
    // isAvailable() 无条件 return true，服务没起也算「可用」。真正的不可达由下面
    // 的熔断兜住，别在这里加连通探测（多一次网络往返，且每用户都要付）。
    result.skipped = 'embedder_unconfigured';
    result.episodesPending = staleEpisodes.length;
    result.chunksPending = totalChunksMissing;
    return result;
  }

  if (dryRun) {
    result.episodesPending = staleEpisodes.length;
    result.chunksPending = totalChunksMissing;
    return result;
  }

  // 熔断：嵌入服务不可达时（Ollama 没起/端口不通），embedText 每次都静默返回
  // null——没有熔断就会对着整个预算发 200 次注定失败的请求。第一批颗粒无收即收工。
  let unreachable = false;

  // 碎片优先（检索主体），新的在前——最可能被召回的先补
  let remaining = Math.max(0, budget);
  const ordered = staleEpisodes.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  for (let i = 0; i < ordered.length && remaining > 0; i += EPISODE_BATCH) {
    const slice = ordered.slice(i, i + Math.min(EPISODE_BATCH, remaining));
    const n = await embedEpisodesBatch(userId, slice);
    result.episodesEmbedded += n;
    remaining -= slice.length;
    if (n === 0 && slice.length > 0) { unreachable = true; break; } // 熔断
  }
  result.episodesPending = Math.max(0, staleEpisodes.length - result.episodesEmbedded);

  if (unreachable) {
    result.skipped = 'embedder_unreachable';
    result.chunksPending = totalChunksMissing;
    return result;
  }

  // 档案块：按来源整文件读改写（chunks.jsonl 是整体重写的，逐块写会放大 IO）
  for (const entry of pendingChunkSources) {
    if (remaining <= 0 || unreachable) break;
    const { sourceId, chunks } = entry;
    let touched = 0;
    // 补到一半他关掉了，下一批起不送
    for (let i = 0; i < chunks.length && remaining > 0 && mayProcessWithAI(getSource(userId, sourceId)); i += CHUNK_CONCURRENCY) {
      const window = [];
      for (let j = i; j < Math.min(i + CHUNK_CONCURRENCY, chunks.length) && remaining > 0; j++) {
        const c = chunks[j];
        const needs = !isCurrentChunkVector(c);
        if (!needs || !c.text) continue;
        window.push(j);
        remaining -= 1;
      }
      if (!window.length) continue;
      const vecs = await Promise.all(window.map(j => embedText(chunks[j].text, { owner: userId })));
      let got = 0;
      vecs.forEach((v, k) => {
        if (Array.isArray(v) && v.length) { chunks[window[k]].embedding = v; chunks[window[k]].embedding_model = info?.model || null; touched++; got++; }
      });
      if (got === 0) { unreachable = true; break; } // 熔断（同上）
    }
    if (touched) {
      saveChunks(userId, sourceId, chunks);
      result.chunksEmbedded += touched;
    }
    // 索引态对账（T4）：带外队列是内存态，一次部署就丢。没有这一步，重启时停在
    // 「索引中」的来源会在 UI 上永远转圈——夜里补完了却没人把标记改回来。
    const stillMissing = chunks.filter((c) => !!c.text && !isCurrentChunkVector(c)).length;
    updateSource(userId, sourceId, {
      index_state: stillMissing ? 'partial' : 'ready',
      progress: { embedded: chunks.length - stillMissing },
    });
  }
  result.chunksPending = Math.max(0, totalChunksMissing - result.chunksEmbedded);
  if (unreachable) result.skipped = 'embedder_unreachable';

  return result;
}

/**
 * 全量对账（memory-nightly 调用）。逐用户 best-effort：一个用户失败不阻断其余。
 * @param {Array<{id: string}>} users
 * @param {{budgetPerUser?: number}} [opts]
 */
export async function reconcileAllVectors(users, { budgetPerUser = DEFAULT_EMBED_BUDGET } = {}) {
  const totals = { users: 0, episodesEmbedded: 0, chunksEmbedded: 0, orphansPruned: 0, pending: 0, skipped: 0 };
  for (const u of users) {
    if (!u?.id) continue;
    try {
      const r = await reconcileUserVectors(u.id, { budget: budgetPerUser });
      totals.users += 1;
      totals.episodesEmbedded += r.episodesEmbedded;
      totals.chunksEmbedded += r.chunksEmbedded;
      totals.orphansPruned += r.orphansPruned;
      totals.pending += r.episodesPending + r.chunksPending;
      if (r.skipped) totals.skipped += 1;
    } catch (e) {
      console.error(`[vector-janitor] ${u.id}:`, e?.message);
    }
  }
  return totals;
}

export default { reconcileUserVectors, reconcileAllVectors, DEFAULT_EMBED_BUDGET };
