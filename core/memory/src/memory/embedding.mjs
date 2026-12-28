// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Embedding Engine (P1) — local-first (Ollama / qwen3-embedding:0.6b, 1024-dim) by default.
 *
 * Turns episode text into vectors via the configured embedding provider
 * (see ./embedding-providers.mjs). The default keeps sensitive memory on-device;
 * cloud providers (openai / qwen3 on Alibaba Cloud Singapore) are opt-in via env and require a
 * full backfill re-compute (no mixing dims).
 *
 * Every stored vector carries embedding_metadata { provider, model, dim,
 * created_at, source_hash } so we can audit which model produced it, detect
 * stale embeddings when the source text changes, and enforce the dim guard.
 *
 * Best-effort and NEVER throws to callers: if the provider is unavailable or
 * fails (e.g. Ollama not running), embedText returns null and recall falls back
 * to keyword search — the chat path is never blocked.
 *
 * 成本记在谁名下（12-18，运营台 4c）：每次嵌入请求由 embedding-providers 记一行成本。写入与回填是在替某个人的记忆算向量——
 * 调用方给 `{ owner: userId }`（embedEpisode / embedEpisodesBatch 自己给），那一行记在这条记忆的主人名下；
 * 检索的查询向量不给 owner，记在发请求的人名下（请求上下文 / 外层 withUsageUser）；两样都没有才记平台。
 */

import crypto from 'node:crypto';
import { nowIso } from '../lib/crypto.mjs';
import { getEmbeddingProvider, formatEmbeddingQuery, isActiveEmbeddingModel, LEGACY_EMBED_MODEL } from './embedding-providers.mjs';
import { getMemoryStore } from './store/index.mjs';
import { withUsageUser } from '../lib/usage-user.mjs';

const MAX_EMBED_CHARS = 8000; // episodes are short; stay well under token limits

/** Active embedding config (for backfill logging / diagnostics). */
export function embeddingInfo() {
  try {
    const p = getEmbeddingProvider();
    return { id: p.id, provider: p.provider, model: p.model, dim: p.dim, available: p.isAvailable() };
  } catch {
    return { id: 'none', provider: null, model: null, dim: null, available: false };
  }
}

export function isEmbeddingAvailable() {
  try { return getEmbeddingProvider().isAvailable(); } catch { return false; }
}

function sourceHash(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function episodeText(ep) {
  return ep?.content_raw || ep?.content_struct?.summary || '';
}

function buildMeta(provider, text, vec) {
  return {
    provider: provider.provider,
    model: provider.model,
    dim: vec.length,
    created_at: nowIso(),
    source_hash: sourceHash(text),
  };
}

/**
 * Embed a single string. Returns a vector or null (never throws).
 * @param {string} text
 * @param {{ owner?: string|null }} [opts]  owner：这条记忆的主人（写入 / 回填），嵌入的成本行记在他名下
 * @returns {Promise<number[]|null>}
 */
export async function embedText(text, { owner = null } = {}) {
  const clean = (text || '').trim();
  if (!clean) return null;
  let provider;
  try { provider = getEmbeddingProvider(); } catch { return null; }
  if (!provider.isAvailable()) return null;
  try {
    const vec = await withUsageUser(owner, () => provider.embed(clean.slice(0, MAX_EMBED_CHARS)));
    return Array.isArray(vec) && vec.length ? vec : null;
  } catch (err) {
    console.warn('[embedding] embedText failed:', err?.message?.slice(0, 80));
    return null;
  }
}

/**
 * Embed a search query (never stored). Same contract as embedText; the input
 * gets the model's query-side instruction where the model expects one.
 * @param {string} text
 * @returns {Promise<number[]|null>}
 */
export async function embedQuery(text) {
  const clean = (text || '').trim();
  if (!clean) return null;
  let model = null;
  try { model = getEmbeddingProvider().model; } catch { /* embedText returns null below */ }
  return embedText(formatEmbeddingQuery(clean, model));
}

/**
 * Embed several search queries in one provider call (Ollama: /api/embed, falling back to one by one).
 * Returns an array aligned with `texts` — null where a text was empty or the call
 * failed. Never throws.
 * @param {string[]} texts
 * @param {{ owner?: string|null }} [opts]  owner：替某个人的记忆算的（夜间引擎），成本记在他名下；不给记发请求的人
 * @returns {Promise<Array<number[]|null>>}
 */
export async function embedQueryBatch(texts, { owner = null } = {}) {
  const out = (texts || []).map(() => null);
  let provider;
  try { provider = getEmbeddingProvider(); } catch { return out; }
  if (!provider.isAvailable()) return out;
  const at = [];
  const inputs = [];
  (texts || []).forEach((t, i) => {
    const clean = String(t || '').trim();
    if (!clean) return;
    at.push(i);
    inputs.push(formatEmbeddingQuery(clean, provider.model).slice(0, MAX_EMBED_CHARS));
  });
  if (!inputs.length) return out;
  try {
    const vecs = await withUsageUser(owner, () => provider.embedBatch(inputs));
    at.forEach((i, k) => {
      const v = vecs?.[k];
      if (Array.isArray(v) && v.length) out[i] = v;
    });
  } catch (err) {
    console.warn('[embedding] embedQueryBatch failed:', err?.message?.slice(0, 80));
  }
  return out;
}

/**
 * 文档侧批量嵌入（原文层 / 记录路落库时用；查询侧走 embedQueryBatch）。
 * 返回与 `texts` 对齐的数组：空串或失败处为 null。永不抛错。
 * @param {string[]} texts
 * @param {{ owner?: string|null }} [opts]  owner：这批文字是谁的记忆，嵌入的成本行记在他名下（一批一行）
 * @returns {Promise<Array<number[]|null>>}
 */
export async function embedTextBatch(texts, { owner = null } = {}) {
  const out = (texts || []).map(() => null);
  let provider;
  try { provider = getEmbeddingProvider(); } catch { return out; }
  if (!provider.isAvailable()) return out;
  const at = [];
  const inputs = [];
  (texts || []).forEach((t, i) => {
    const clean = String(t || '').trim();
    if (!clean) return;
    at.push(i);
    inputs.push(clean.slice(0, MAX_EMBED_CHARS));
  });
  if (!inputs.length) return out;
  try {
    const vecs = await withUsageUser(owner, () => provider.embedBatch(inputs));
    at.forEach((i, k) => {
      const v = vecs?.[k];
      if (Array.isArray(v) && v.length) out[i] = v;
    });
  } catch (err) {
    console.warn('[embedding] embedTextBatch failed:', err?.message?.slice(0, 80));
  }
  return out;
}

/**
 * 一条向量的元数据（provider / model / dim / created_at / source_hash），与 episodes 的同形。
 * 给不经 embedEpisode 的旁路（原文层、记录路）用。
 */
export function embeddingMeta(text, vec) {
  let provider;
  try { provider = getEmbeddingProvider(); } catch { provider = { provider: null, model: null }; }
  return buildMeta(provider, String(text || '').trim(), vec);
}

/** Active embedding model name (what new vectors are tagged with). */
export function activeEmbeddingModel() {
  try { return getEmbeddingProvider().model || null; } catch { return null; }
}

/**
 * 档案块的向量还能不能用：有、维度对、且出自当前模型。档案块的模型标记是
 * 2026-10 才加的；没标记的默认放行，`strictLegacy` 时按 bge-m3 算（在那之前只用过它）
 * ——换模型后由 backfill 脚本带这个开关把旧块一次重嵌掉。
 */
export function isCurrentChunkVector(chunk, { strictLegacy = false } = {}) {
  const v = chunk?.embedding;
  if (!Array.isArray(v) || v.length === 0) return false;
  const dim = embeddingInfo()?.dim;
  if (dim && v.length !== dim) return false;
  const model = chunk.embedding_model || (strictLegacy ? LEGACY_EMBED_MODEL : null);
  return isActiveEmbeddingModel(model);
}

/**
 * Embed one episode and persist its vector + metadata. Fire-and-forget friendly.
 * @returns {Promise<boolean>}
 */
export async function embedEpisode(userId, episode) {
  if (!episode?.id) return false;
  const text = episodeText(episode).trim();
  if (!text) return false;
  const vec = await embedText(text, { owner: userId });
  if (!vec) return false;
  const provider = getEmbeddingProvider();
  if (provider.dim && vec.length !== provider.dim) {
    console.warn(`[embedding] dim mismatch: got ${vec.length}, expected ${provider.dim} (${provider.id})`);
  }
  try {
    // v2 D-2：pgvector 后端返回 Promise（await 对文件版的同步布尔同样成立）
    return await getMemoryStore().saveEpisodeEmbedding(userId, episode.id, vec, buildMeta(provider, text, vec));
  } catch {
    return false;
  }
}

/**
 * Embed many episodes (batch where the provider supports it) for backfill.
 * @returns {Promise<number>} vectors stored
 */
export async function embedEpisodesBatch(userId, episodes) {
  if (!episodes?.length || !isEmbeddingAvailable()) return 0;
  const provider = getEmbeddingProvider();
  const store = getMemoryStore();
  const items = episodes
    .map(ep => ({ ep, text: episodeText(ep).trim() }))
    .filter(x => x.ep?.id && x.text);
  if (!items.length) return 0;

  let stored = 0;
  try {
    const vectors = await withUsageUser(userId, () => provider.embedBatch(items.map(x => x.text.slice(0, MAX_EMBED_CHARS))));
    // P0-C6（架构文档 H13）：收集后一次批量落盘，替代逐条 saveEpisodeEmbedding
    // 的 O(batch×文件) 全量重写（夜间回填单用户可达 200 次整文件重写）。
    const entries = [];
    for (let i = 0; i < items.length; i++) {
      const vec = vectors?.[i];
      if (Array.isArray(vec) && vec.length) {
        entries.push({ episodeId: items[i].ep.id, vector: vec, meta: buildMeta(provider, items[i].text, vec) });
      }
    }
    if (entries.length) {
      if (typeof store.saveEpisodeEmbeddingsBatch === 'function') {
        stored = await store.saveEpisodeEmbeddingsBatch(userId, entries);
      } else {
        for (const e of entries) { await store.saveEpisodeEmbedding(userId, e.episodeId, e.vector, e.meta); stored++; }
      }
    }
  } catch (err) {
    console.warn('[embedding] embedEpisodesBatch failed:', err?.message?.slice(0, 80));
  }
  return stored;
}

export default { embeddingInfo, isEmbeddingAvailable, embedText, embedTextBatch, embeddingMeta, embedQuery, embedQueryBatch, activeEmbeddingModel, isCurrentChunkVector, embedEpisode, embedEpisodesBatch };
