// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 档案块嵌入的**带外通道**（T4 提取/嵌入解耦，AI_PLATFORM_MEMORY_INTEROP §11 第 10 项）。
 *
 * 为什么能解耦：`extractFromChunk` 只吃 `chunk.text`，一次都不读 `chunk.embedding`
 * ——**现在的先后是顺序，不是依赖**。而嵌入原先同步跑在 stageTransform 里，400 块
 * 的文档要把 400 次本地嵌入等完才开始提取，那段时间用户什么产出都看不到。
 *
 * 为什么**不进 job-queue**：`IMPORT_QUEUE_CONCURRENCY` 默认 1，全系统同时只跑一个
 * 任务（T1 判定「每用户并发闸空转」是同一个根因）。补嵌若入同一队列，就会和别人的
 * 导入抢那唯一的 worker——提取快了、嵌入排得更后，解耦的收益原地被队列吃回去。所以
 * 这里是一条独立的进程内串行通道：零 API 成本、不计费、可丢。
 *
 * 凭什么敢「可丢」：`embedText` 失败本就静默置 null（非致命路径），而
 * `vector-janitor` 每晚扫 done/review 来源里缺向量的块补齐——**兜底网早就在那儿**，
 * 本模块只是把补嵌从「今晚」提前到「几秒后」。进程重启丢掉内存队列，最坏也只是
 * 退化回夜间补嵌（`resumePendingEmbeds` 还会在启动时把它捞回来）。
 *
 * 窗口期的代价（决策 10 已认）：补完之前档案检索只有关键词路——`archive-search` 的
 * 余弦项在 embedding 缺失时自动降级、不报错。所以 `index_state` 必须让用户看得见
 * 「索引中」，别让人以为东西丢了。
 */

import { embedText, isEmbeddingAvailable, activeEmbeddingModel, isCurrentChunkVector } from './embedding.mjs';
import { getSource, updateSource, readChunks, saveChunks, listSources } from './source-store.mjs';
import { mayProcessWithAI } from './source-privacy.mjs';

/** 单批并发（对齐 vector-janitor 的 CHUNK_CONCURRENCY，别把本地 GPU 打满）。 */
const EMBED_BATCH = 4;
/** 每补够这么多块落一次盘。chunks.jsonl 是整文件重写，太勤放大 IO、太稀重启丢得多。 */
const FLUSH_EVERY = 32;

/** @type {Map<string, {userId:string, sourceId:string}>} 待补嵌来源（内存态，可丢） */
const backlog = new Map();
/** 正在处理的 key——vector-janitor 要连它一起避开（两边都是整文件重写）。 */
let inFlight = null;
let drainPromise = null;

const keyOf = (userId, sourceId) => `${userId}\u0000${sourceId}`;

/** 该来源是否在本通道手上（排队中或正在处理）。 */
export function isEmbedPending(userId, sourceId) {
  const k = keyOf(userId, sourceId);
  return backlog.has(k) || inFlight === k;
}

export function embedBacklogSize() {
  return backlog.size + (inFlight ? 1 : 0);
}

/** 入队并叫醒 worker。调用方**不要 await**——await 就又把它串回主路径了。 */
export function enqueueSourceEmbed(userId, sourceId) {
  if (!userId || !sourceId) return false;
  backlog.set(keyOf(userId, sourceId), { userId, sourceId });
  void drainEmbedBacklog().catch((e) => console.warn('[embed-backlog] drain failed:', e?.message || e));
  return true;
}

/** 把队列跑空。并发调用共用同一个 promise（测试 await 它即可拿到确定性）。 */
export function drainEmbedBacklog() {
  if (!drainPromise) drainPromise = drain().finally(() => { drainPromise = null; });
  return drainPromise;
}

async function drain() {
  while (backlog.size) {
    const [key, item] = backlog.entries().next().value;
    backlog.delete(key);
    inFlight = key;
    try {
      const r = await embedSourceChunks(item.userId, item.sourceId);
      if (r.unreachable) {
        // 嵌入服务不可达：这一轮别再试队列里的其他来源了（每块都会静默返回 null，
        // 白烧一遍全部块）。剩下的标 partial，交给夜间 janitor——补嵌天然幂等。
        markRemainingPartial();
        return;
      }
    } catch (e) {
      console.warn(`[embed-backlog] ${item.sourceId}:`, e?.message || e);
    } finally {
      inFlight = null;
    }
  }
}

function markRemainingPartial() {
  for (const { userId, sourceId } of backlog.values()) {
    try { updateSource(userId, sourceId, { index_state: 'partial' }); } catch { /* 来源可能已删 */ }
  }
  backlog.clear();
}

/**
 * 给单个来源补齐缺失 / 维度陈旧的块向量。幂等：跑第二遍无事可做。
 * 关着的（标了敏感、关掉了「发给模型」）一块都不送，算到一半关掉的下一批起不送：向量服务可以是外面的，
 * 这份向量也只给「按内容搜」用，那条路本来就不收它。放开的时候接着补（PATCH /v1/memory/sources/:id）。
 * @returns {Promise<{embedded:number, pending:number, state:string, unreachable:boolean}>}
 */
export async function embedSourceChunks(userId, sourceId) {
  const noop = { embedded: 0, pending: 0, state: 'ready', unreachable: false };
  const meta = getSource(userId, sourceId);
  if (!meta) return noop;   // 排队期间来源已被删

  if (!isEmbeddingAvailable() || !mayProcessWithAI(meta)) {
    // 未配置嵌入 provider（自托管常态），或者这份不发给模型。这里绝不能标「索引中」——那是一个永远
    // 不会完成的进度条，比不显示更糟。
    updateSource(userId, sourceId, { index_state: 'unavailable' });
    return { ...noop, state: 'unavailable' };
  }

  const chunks = readChunks(userId, sourceId);
  if (!chunks.length) return noop;

  const model = activeEmbeddingModel();
  const needs = (c) => !!c.text && !isCurrentChunkVector(c);
  const todo = chunks.reduce((acc, c, i) => (needs(c) ? (acc.push(i), acc) : acc), []);
  if (!todo.length) {
    updateSource(userId, sourceId, { index_state: 'ready', progress: { embedded: chunks.length } });
    return noop;
  }

  const already = chunks.length - todo.length;
  updateSource(userId, sourceId, { index_state: 'indexing', progress: { embedded: already } });

  let embedded = 0;
  let unreachable = false;
  let sinceFlush = 0;
  const flush = () => {
    saveChunks(userId, sourceId, chunks);
    updateSource(userId, sourceId, { progress: { embedded: already + embedded } });
    sinceFlush = 0;
  };

  for (let i = 0; i < todo.length && mayProcessWithAI(getSource(userId, sourceId)); i += EMBED_BATCH) {
    const window = todo.slice(i, i + EMBED_BATCH);
    const vecs = await Promise.all(window.map((j) => embedText(chunks[j].text, { owner: userId })));
    let got = 0;
    vecs.forEach((v, k) => {
      if (Array.isArray(v) && v.length) { chunks[window[k]].embedding = v; chunks[window[k]].embedding_model = model; embedded += 1; got += 1; }
    });
    sinceFlush += window.length;
    // 熔断：一整批颗粒无收 = 服务不可达（Ollama 没起 / 端口不通），别再对剩下的块
    // 发注定失败的请求（与 vector-janitor 同一条纪律）。
    if (got === 0) { unreachable = true; break; }
    if (sinceFlush >= FLUSH_EVERY) flush();
  }
  if (embedded) flush();

  const pending = todo.length - embedded;
  const state = pending > 0 ? 'partial' : 'ready';
  updateSource(userId, sourceId, { index_state: state, progress: { embedded: chunks.length - pending } });
  return { embedded, pending, state, unreachable };
}

/**
 * 重启后把索引态停在 pending / indexing 的来源重新入队。
 *
 * 内存队列本就可丢，但「索引中」这个徽标不该活过一次部署——没有这一步它会在 UI 上
 * 一直转圈，直到夜间 janitor 才对上账。
 * @param {Array<{id:string}>} users
 */
export function resumePendingEmbeds(users) {
  let queued = 0;
  for (const u of users || []) {
    if (!u?.id) continue;
    let sources = [];
    try { sources = listSources(u.id); } catch { continue; }
    for (const s of sources) {
      if (s.index_state !== 'pending' && s.index_state !== 'indexing') continue;
      enqueueSourceEmbed(u.id, s.id);
      queued += 1;
    }
  }
  return queued;
}

export default {
  enqueueSourceEmbed, drainEmbedBacklog, embedSourceChunks,
  isEmbedPending, embedBacklogSize, resumePendingEmbeds,
};
