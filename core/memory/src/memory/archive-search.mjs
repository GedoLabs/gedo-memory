// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 档案检索。
 *
 * 检索面 = 入集来源的 chunks.jsonl（source-pipeline 已在摄取时做本地 bge-m3
 * 嵌入——检索全程零 LLM 调用，这是档案层「容量分级、不耗智能点」的物质基础）。
 *
 * 打分双路合成：
 *   - 向量路：query 过 embedQuery → 与块嵌入余弦（嵌入缺失的块自动落空）
 *   - 关键词路：中文 2-4 字片段 + 英文词在块文本内的出现次数（归一化）
 *   score = 0.7*cos + 0.3*kwNorm；Ollama 缺席（embedQuery 返 null）整体降级纯关键词。
 *
 * 规模：DOC_MAX_CHUNKS 400/源封顶 × 容量分级的文件数上限 → 线扫可控（文件态
 * 与 episodes 向量检索同哲学：brute-force cosine，pgvector 的文件类比）。
 *
 * O3 预算护栏（MEMORY_ARCHITECTURE §10.3）：ultra 满配是 2000 文件 × 400 块，
 * 全档案面（不带 collectionId）线扫会读上千个 chunks.jsonl——聊天热路径吃不起。
 * 故设来源数/块数双预算 + 提前终止：**宁可少扫，不可拖慢对话**。截断时回传
 * `truncated` 供调用方判断（UI 可提示「结果基于最近 N 个文件」）。
 */

import { embedQuery, isCurrentChunkVector } from './embedding.mjs';
import { closedToAi, getSource, listSources, readChunks } from './source-store.mjs';

/** 单次检索最多读几个来源的 chunks.jsonl（按最近更新优先）。 */
const MAX_SOURCES_SCANNED = 60;
/** 单次检索最多打分几个块（跨来源累计）。 */
const MAX_CHUNKS_SCANNED = 4000;
/** 只在一份里挑时，他这句话最多取这么多个词去对：贴了一大段再问的，不为它把主线程占住。 */
const MAX_QUERY_WORDS = 120;

/** 中英分词（与 query/块共用；轻量、无依赖）。 */
function segments(text) {
  return String(text || '').toLowerCase().match(/[一-鿿]{2,4}|[a-zA-Z0-9]{2,}/g) || [];
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return null;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return null;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 关键词命中计数（片段在块文本中的出现次数之和）。 */
function keywordHits(querySegs, chunkLower) {
  let hits = 0;
  for (const seg of querySegs) {
    let pos = 0;
    while ((pos = chunkLower.indexOf(seg, pos)) !== -1) {
      hits += 1;
      pos += seg.length;
    }
  }
  return hits;
}

/**
 * 只在一份里挑段落时的切法：中文、假名两个字一切。整句连着写的，按上面那样切出来的几乎对不上原文。
 * 他这句话里的字，在这一份里越少见的越算数：「合同」一份合同里到处都是，「押金」只在那一条。
 * @returns {(text: string) => number} 一段文字对上了多少，0–1
 */
function matcherIn(query, chunks) {
  const words = new Set();
  for (const run of query.toLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+|[\p{Script=Latin}\p{N}]{2,}/gu) || []) {
    if (/[\p{Script=Latin}\p{N}]/u.test(run)) words.add(run);
    else for (let i = 0; i + 2 <= run.length; i += 1) words.add(run.slice(i, i + 2));
  }
  const texts = chunks.map((c) => String(c.text || '').toLowerCase());
  const weights = [...words].slice(0, MAX_QUERY_WORDS).map((w) => [w, texts.filter((t) => t.includes(w)).length])
    .filter(([, n]) => n > 0).map(([w, n]) => [w, Math.log(1 + texts.length / n)]);
  const all = weights.reduce((sum, [, x]) => sum + x, 0);
  return (text) => {
    const low = text.toLowerCase();
    return all ? weights.reduce((sum, [w, x]) => sum + (low.includes(w) ? x : 0), 0) / all : 0;
  };
}

/**
 * @param {string} userId
 * @param {{ q: string, collectionId?: string|null, sourceId?: string|null, limit?: number,
 *           maxSources?: number, maxChunks?: number }} opts
 *   collectionId 给定 → 只搜该资料集；缺省 → 搜全部入集来源（档案层整体）。
 *   sourceId 给定 → 只在这一份里挑（用户指着它问），归没归主题都行；这时每条多给 `i`（第几块）。敏感的、编程会话照样挡。
 * @returns {Promise<Array<{source_id, title, text, score, collection_id}> & {truncated?: boolean}>}
 *   数组上挂 `truncated` 标记（命中预算护栏时为 true）。
 */
export async function archiveSearch(userId, {
  q, collectionId = null, sourceId = null, limit = 8,
  maxSources = MAX_SOURCES_SCANNED, maxChunks = MAX_CHUNKS_SCANNED,
} = {}) {
  const query = String(q || '').trim();
  if (!query) return [];

  const all = (sourceId ? [getSource(userId, sourceId)].filter(Boolean)
    : listSources(userId).filter((s) => (collectionId ? s.collection_id === collectionId : !!s.collection_id)))
    // 关着的不进档案检索（信任面 V3 §7 K-1）：这条通道是**模型主动查档**，命中即注入。用户仍然可以在知识库里
    // 自己搜到它、打开它——「存下来」与「给 AI 看」是两件事，这里守的是后一件。
    // 导入的编程会话上传时已不许入资料集（AI_CODING_SESSIONS_IMPORT_SPEC §7 第 2 条），这里一并挡着。
    .filter((s) => !closedToAi(s));
  if (!all.length) return [];

  // O3 护栏①：来源数封顶。listSources 已按 created_at 倒序，取最近的——
  // 大库场景下新资料通常更相关，且这条排序是确定的（结果可复现）。
  const sources = all.slice(0, Math.max(1, maxSources));
  let truncated = sources.length < all.length;

  // 向量路：查询嵌入失败（本地嵌入服务缺席）→ null，整体降级关键词
  const queryVec = await embedQuery(query).catch(() => null);
  const querySegs = segments(query);

  const scored = [];
  let chunksScanned = 0;
  outer:
  for (const src of sources) {
    const chunks = readChunks(userId, src.id);
    const matched = sourceId ? matcherIn(query, chunks) : null;
    for (const chunk of chunks) {
      // O3 护栏②：跨来源累计块数封顶，超预算立刻收工（已扫部分照常返回）
      if (chunksScanned >= maxChunks) { truncated = true; break outer; }
      chunksScanned += 1;
      const text = String(chunk.text || '');
      if (!text) continue;
      const cos = queryVec && isCurrentChunkVector(chunk) ? cosine(queryVec, chunk.embedding) : null;
      const hits = !matched && querySegs.length ? keywordHits(querySegs, text.toLowerCase()) : 0;
      // 关键词归一：3 次命中记满分（长查询不至于压过向量路）
      const kwNorm = matched ? matched(text) : Math.min(1, hits / 3);
      const score = cos != null ? 0.7 * cos + 0.3 * kwNorm : kwNorm;
      if (score > 0) {
        scored.push({
          source_id: src.id,
          title: src.title || src.origin?.filename || src.type,
          text,
          score,
          collection_id: src.collection_id || null,
          // 第几页 / 第几张幻灯片 / 哪张表（chunking 的 loc；老来源的块没有）
          ...(chunk.meta?.loc ? { loc: chunk.meta.loc } : {}),
          ...(sourceId ? { i: chunk.i } : {}),
        });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const out = scored.slice(0, Math.max(1, Math.min(50, limit)));
  if (truncated) Object.defineProperty(out, 'truncated', { value: true, enumerable: false });
  return out;
}
