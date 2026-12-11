// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 按用户分文件的向量旁路（JSONL）——原文层（raw-layer.mjs）与记录路（record-recall.mjs）共用。
 *
 * 每行一条：`{ id, v, provider, model, dim, created_at, source_hash }`，与 episodes 的
 * embeddings.json 里每条向量的记录同形（memory-file.service.mjs `saveEpisodeEmbedding`），
 * 只是外层从「一个大 JSON 对象」换成逐行追加：原文层每轮都要写，整文件重写一次是
 * O(全量) 的写放大，追加是 O(本轮)。同一个 id 写两次以后者为准；删除与覆盖时整文件重写一次
 * （顺带压实）。
 *
 * 读侧与 episodes 的向量矩阵是同一套做法（memory-file.service.mjs 的 getMatrix 注释）：
 * 解析一次、打平成 Float32Array、按 mtime+size 缓存，写后显式失效。模型守卫同源：
 * 维度不同、或不是当前模型产出的向量一律不比（isActiveEmbeddingModel）。
 */

// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import path from 'node:path';
import { writeFileAtomic } from '../lib/vault-fs.mjs';
import { nowIso } from '../lib/crypto.mjs';
import { isActiveEmbeddingModel } from './embedding-providers.mjs';

const CACHE_MAX = 200;

/**
 * @param {(userId: string) => string} filePathOf  该用户的向量文件路径
 */
export function createFileVectorIndex(filePathOf) {
  /** @type {Map<string, {mtimeMs:number,size:number,ids:string[],rows:Map<string,object>,flat:Float32Array,offsets:Int32Array,dims:Int32Array,norms:Float64Array,models:(string|null)[],at:Map<string,number>}>} */
  const cache = new Map();

  function parse(p) {
    const rows = new Map();
    let text = '';
    try { text = fs.readFileSync(p, 'utf8'); } catch { return rows; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (!r?.id) continue;
        if (r.deleted) { rows.delete(r.id); continue; }
        if (Array.isArray(r.v) && r.v.length) rows.set(r.id, r);
      } catch { /* 坏行跳过 */ }
    }
    return rows;
  }

  /**
   * 行 → 可增长的矩阵（W8：BEAM 级用户一个向量文件几百 MB，Add 后不能整文件重解析）。
   * flat / offsets / dims / norms 按容量翻倍预留，`len` 是实际条数、`floats` 是实际占用的浮点数；
   * 追加（extend）只拷贝新行，均摊 O(新增)。
   */
  function build(rows) {
    const mx = { ids: [], rows, flat: new Float32Array(0), offsets: new Int32Array(0), dims: new Int32Array(0), norms: new Float64Array(0), models: [], at: new Map(), len: 0, floats: 0 };
    extend(mx, rows);
    return mx;
  }

  function grow(arr, Ctor, need) {
    if (need <= arr.length) return arr;
    const next = new Ctor(Math.max(need, Math.ceil(arr.length * 1.5) + 1024));
    next.set(arr.subarray(0, arr.length));
    return next;
  }

  /** 把 newRows 接到矩阵末尾（已有的 id 跳过；调用方保证 rows 里也有这些行）。 */
  function extend(mx, newRows) {
    let addFloats = 0;
    let addRows = 0;
    for (const [id, r] of newRows) { if (!mx.at.has(id) && Array.isArray(r?.v) && r.v.length) { addFloats += r.v.length; addRows += 1; } }
    if (!addRows) return mx;
    mx.flat = grow(mx.flat, Float32Array, mx.floats + addFloats);
    mx.offsets = grow(mx.offsets, Int32Array, mx.len + addRows);
    mx.dims = grow(mx.dims, Int32Array, mx.len + addRows);
    mx.norms = grow(mx.norms, Float64Array, mx.len + addRows);
    for (const [id, r] of newRows) {
      if (mx.at.has(id) || !Array.isArray(r?.v) || !r.v.length) continue;
      const { v, model } = r;
      const i = mx.len;
      mx.offsets[i] = mx.floats; mx.dims[i] = v.length; mx.at.set(id, i);
      let sq = 0;
      for (let k = 0; k < v.length; k++) { mx.flat[mx.floats + k] = v[k]; sq += v[k] * v[k]; }
      mx.norms[i] = Math.sqrt(sq);
      mx.models.push(model || null);
      mx.ids.push(id);
      mx.rows.set(id, r);
      mx.floats += v.length;
      mx.len += 1;
    }
    return mx;
  }

  /** 只解析文件从 from 字节起的尾巴（追加的行）；尾巴不从一行开头起（文件被重写过）→ null，调用方整文件重解析。 */
  function parseTail(p, from) {
    let fd = null;
    try {
      fd = fs.openSync(p, 'r');
      const st = fs.fstatSync(fd);
      if (st.size <= from) return new Map();
      const buf = Buffer.alloc(st.size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      const text = buf.toString('utf8');
      if (!/^\s*\{/.test(text)) return null;
      const rows = new Map();
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          if (!r?.id) continue;
          if (r.deleted) return null; // 删除行只会出现在重写后的文件里：整文件重解析
          if (Array.isArray(r.v) && r.v.length) rows.set(r.id, r);
        } catch { return null; }
      }
      return rows;
    } catch { return null; } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* 忽略 */ } } }
  }

  function load(userId) {
    const p = filePathOf(userId);
    let st;
    try { st = fs.statSync(p); } catch { cache.delete(userId); return null; }
    const hit = cache.get(userId);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      cache.delete(userId); cache.set(userId, hit);   // LRU 触碰
      return hit;
    }
    // 文件只是变长了（别的写者追加过，例如回填脚本）：只解析尾巴接到矩阵后面；接不上就整文件重来
    if (hit && st.size > hit.size) {
      const tail = parseTail(p, hit.size);
      if (tail) {
        extend(hit, tail);
        hit.mtimeMs = st.mtimeMs; hit.size = st.size;
        cache.delete(userId); cache.set(userId, hit);
        return hit;
      }
    }
    const built = { mtimeMs: st.mtimeMs, size: st.size, ...build(parse(p)) };
    try {
      const after = fs.statSync(p);
      if (after.mtimeMs !== st.mtimeMs || after.size !== st.size) return built;   // 解析期间被改过：不缓存
    } catch { return built; }
    cache.set(userId, built);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return built;
  }

  function lineOf(id, vector, meta = {}) {
    return JSON.stringify({
      id,
      v: vector,
      provider: meta.provider || null,
      model: meta.model || null,
      dim: meta.dim || vector.length,
      created_at: meta.created_at || nowIso(),
      source_hash: meta.source_hash || null,
    });
  }

  function rewrite(userId, rows) {
    const p = filePathOf(userId);
    const body = [...rows.values()].map((r) => JSON.stringify(r)).join('\n');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    writeFileAtomic(p, body ? `${body}\n` : '');
    cache.delete(userId);
  }

  /** 空向量 / 零模长的查询直接不比。 */
  function queryNorm(q) {
    if (!Array.isArray(q) || !q.length) return 0;
    let s = 0;
    for (let k = 0; k < q.length; k++) s += q[k] * q[k];
    return Math.sqrt(s);
  }

  function cosineAt(mx, i, q, qn) {
    if (mx.dims[i] !== q.length || mx.norms[i] === 0 || !isActiveEmbeddingModel(mx.models[i])) return null;
    const off = mx.offsets[i];
    let dot = 0;
    for (let k = 0; k < q.length; k++) dot += q[k] * mx.flat[off + k];
    return dot / (qn * mx.norms[i]);
  }

  const api = {
    /**
     * 写入若干条（id 已存在的覆盖）。全是新 id 时追加，否则整文件重写一次。
     *
     * `assumeNew`：调用方保证这批 id 都是新的（原文层按条目表去过重）→ 直接追加，不为了查「有没有重 id」
     * 去解析整个向量文件。原文层每轮都写，这一步不省的话每轮都要把几十 MB 的浮点 JSON 解析一遍。
     *
     * @param {Array<{ id: string, vector: number[], meta?: object }>} entries
     * @param {{ assumeNew?: boolean }} [opts]
     * @returns {number} 写入条数
     */
    save(userId, entries, { assumeNew = false } = {}) {
      const valid = (entries || []).filter((e) => e?.id && Array.isArray(e.vector) && e.vector.length);
      if (!valid.length) return 0;
      const p = filePathOf(userId);
      const existing = assumeNew ? null : load(userId);
      const overwrite = existing && valid.some((e) => existing.rows.has(e.id));
      if (overwrite) {
        const rows = new Map(existing.rows);
        for (const e of valid) rows.set(e.id, JSON.parse(lineOf(e.id, e.vector, e.meta)));
        rewrite(userId, rows);
      } else {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        // 追加前看缓存是否与盘上一致：一致就把新行直接接到矩阵后面（W8：不为每一轮写入重解析几百 MB 的向量文件）
        let hit = cache.get(userId) || null;
        if (hit) {
          try { const st = fs.statSync(p); if (st.mtimeMs !== hit.mtimeMs || st.size !== hit.size) hit = null; } catch { hit = null; }
        }
        fs.appendFileSync(p, `${valid.map((e) => lineOf(e.id, e.vector, e.meta)).join('\n')}\n`, 'utf8');
        if (hit) {
          const rows = new Map(valid.map((e) => [e.id, JSON.parse(lineOf(e.id, e.vector, e.meta))]));
          extend(hit, rows);
          try { const st = fs.statSync(p); hit.mtimeMs = st.mtimeMs; hit.size = st.size; } catch { cache.delete(userId); }
        } else {
          cache.delete(userId);
        }
      }
      return valid.length;
    },

    /** 删除若干 id；返回实际删掉几条。 */
    remove(userId, ids) {
      const drop = new Set((ids || []).filter(Boolean));
      if (!drop.size) return 0;
      const mx = load(userId);
      if (!mx) return 0;
      const rows = new Map(mx.rows);
      let n = 0;
      for (const id of drop) if (rows.delete(id)) n += 1;
      if (n) rewrite(userId, rows);
      return n;
    },

    /** 按条件删除（如「这段对话的全部原文」）。 */
    removeWhere(userId, pred) {
      const mx = load(userId);
      if (!mx) return 0;
      const ids = mx.ids.filter((id) => pred(id, mx.rows.get(id)));
      return api.remove(userId, ids);
    },

    /** 文件里全部向量的 id（不分模型）——清孤儿用：换过模型留下的旧向量也算在内。 */
    ids(userId) {
      const mx = load(userId);
      return mx ? [...mx.ids] : [];
    },

    /** 已有向量的 id → 该条的 source_hash（对账 / 跳过重嵌用）。只算当前模型的。 */
    hashes(userId) {
      const out = new Map();
      const mx = load(userId);
      if (!mx) return out;
      mx.ids.forEach((id, i) => { if (isActiveEmbeddingModel(mx.models[i])) out.set(id, mx.rows.get(id).source_hash || null); });
      return out;
    },

    /**
     * 余弦排序。`allow` 是 id 级的过滤（例如只看用户轮），挡下的不占名额。
     * @returns {Array<{ id: string, vector_score: number }>}
     */
    search(userId, queryVector, { topK = 20, allow = null } = {}) {
      const qn = queryNorm(queryVector);
      if (!qn) return [];
      const mx = load(userId);
      if (!mx || !mx.ids.length) return [];
      const scored = [];
      for (let i = 0; i < mx.ids.length; i++) {
        if (allow && !allow(mx.ids[i])) continue;
        const s = cosineAt(mx, i, queryVector, qn);
        if (s !== null) scored.push({ id: mx.ids[i], vector_score: s });
      }
      scored.sort((a, b) => b.vector_score - a.vector_score);
      return scored.slice(0, Math.max(0, topK));
    },

    /**
     * 给定 id 与查询的余弦（TSS 的语义项要对每个候选都有值，见 recall.mjs）。没有向量的不出现在结果里。
     * @returns {Map<string, number>}
     */
    score(userId, queryVector, ids) {
      const out = new Map();
      const qn = queryNorm(queryVector);
      if (!qn) return out;
      const mx = load(userId);
      if (!mx) return out;
      for (const id of ids || []) {
        const i = mx.at.get(id);
        if (i === undefined) continue;
        const s = cosineAt(mx, i, queryVector, qn);
        if (s !== null) out.set(id, s);
      }
      return out;
    },

    /** 测试 / 运维：丢弃缓存（不传 userId 全清）。 */
    invalidate(userId) {
      if (userId) cache.delete(userId);
      else cache.clear();
    },
  };
  return api;
}

export default { createFileVectorIndex };
