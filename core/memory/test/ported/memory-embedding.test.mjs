// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Episode embedding / vector-recall tests (P1).
 *
 * Covers the file-layer vector index (saveEpisodeEmbedding /
 * searchEpisodesByVector / getEpisodesMissingEmbedding) with synthetic vectors —
 * no LLM required. Verifies cosine ranking, the episode join, ai_excluded
 * filtering, backfill detection, and embedding cleanup on delete.
 *
 * Run: npx vitest run test/ported/memory-embedding.test.mjs
 *
 * （data-dir 适配器只导出引擎在用的 dataPath，同一个数据根）。
 */

import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  addEpisode,
  saveEpisodeEmbedding,
  searchEpisodesByVector,
  getEpisodesMissingEmbedding,
  removeEpisodeEmbedding,
  countEpisodes,
  listEpisodes,
  setEpisodeFlag,
  listEmbeddedEpisodeIds,
  deleteEpisode,
  wipeUserMemory,
} from '../../src/memory/memory-file.service.mjs';
import { dataPath } from '../../src/lib/data-dir.mjs';

// 适配器只导出引擎在用的 dataPath（每次现算数据根），旧树那个装载期定死的 DATA_DIR 常量不在了：同一个根，这里现取。
const DATA_DIR = dataPath();

const U = `embed-test-${Date.now()}`;
afterAll(() => wipeUserMemory(U));

describe('P1 episode embeddings — cosine vector recall', () => {
  it('ranks episodes by cosine similarity to the query vector', () => {
    const a = addEpisode(U, { type: 'important_info', contentRaw: 'apple red fruit', source: 'text' });
    const b = addEpisode(U, { type: 'important_info', contentRaw: 'bicycle commute', source: 'text' });
    const c = addEpisode(U, { type: 'important_info', contentRaw: 'apple orchard harvest', source: 'text' });

    saveEpisodeEmbedding(U, a.id, [1, 0, 0]);
    saveEpisodeEmbedding(U, b.id, [0, 1, 0]);
    saveEpisodeEmbedding(U, c.id, [0.9, 0.1, 0]); // close to `a`

    const res = searchEpisodesByVector(U, [1, 0, 0], { topK: 2 });
    expect(res.map(r => r.id)).toEqual([a.id, c.id]); // b (orthogonal) excluded
    expect(res[0].vector_score).toBeGreaterThan(res[1].vector_score);
    expect(res[0].vector_score).toBeCloseTo(1, 5);
    // returns full episode objects, not just ids
    expect(res[0].content_raw).toBe('apple red fruit');
  });

  it('skips dimension-mismatched vectors instead of throwing', () => {
    const res = searchEpisodesByVector(U, [1, 0, 0, 0], { topK: 5 }); // wrong dim
    expect(res).toEqual([]);
  });

  it('excludes ai_excluded episodes by default, includes them on request', () => {
    const muted = addEpisode(U, { type: 'important_info', contentRaw: 'muted apple note', source: 'text', aiExcluded: true });
    saveEpisodeEmbedding(U, muted.id, [1, 0, 0]);

    const aiView = searchEpisodesByVector(U, [1, 0, 0], { topK: 10 });
    expect(aiView.find(r => r.id === muted.id)).toBeUndefined();

    const ownerView = searchEpisodesByVector(U, [1, 0, 0], { topK: 10, includeExcluded: true });
    expect(ownerView.find(r => r.id === muted.id)).toBeTruthy();
  });

  it('reports episodes missing an embedding (backfill target)', () => {
    const noVec = addEpisode(U, { type: 'important_info', contentRaw: 'no embedding yet', source: 'text' });
    const missing = getEpisodesMissingEmbedding(U, { limit: 100 });
    expect(missing.find(e => e.id === noVec.id)).toBeTruthy();
  });

  it('drops the embedding when the episode is hard-deleted', () => {
    const tmp = addEpisode(U, { type: 'important_info', contentRaw: 'temp apple', source: 'text' });
    saveEpisodeEmbedding(U, tmp.id, [1, 0, 0]);
    expect(searchEpisodesByVector(U, [1, 0, 0], { topK: 50 }).some(r => r.id === tmp.id)).toBe(true);

    deleteEpisode(U, tmp.id);
    expect(searchEpisodesByVector(U, [1, 0, 0], { topK: 50 }).some(r => r.id === tmp.id)).toBe(false);
  });
});

// ── §4.3 Step 1：向量矩阵缓存 ────────────────────────────────────────────────
// 原实现每次检索都同步 JSON.parse 整个 embeddings.json（3000×1024 维实测 89MB /
// 620ms，且整段阻塞事件循环，聊天每轮走一次）。缓存解析后的打平矩阵后热路径
// 11.3ms（55×），top-20 顺序不变、分数偏差 3e-10（Float32 存储的舍入）。
//
// 缓存最怕的不是慢，是**读到旧的**。下面几条守的全是失效。
describe('向量矩阵缓存的失效（§4.3 Step 1）', () => {
  const CU = `matrix-${Date.now()}`;

  it('写入新向量后立刻可检索到（同进程显式失效）', () => {
    const ep = addEpisode(CU, { type: 'key_event', content: 'first', importance: 0.5 });
    saveEpisodeEmbedding(CU, ep.id, [1, 0, 0], { dim: 3 });
    expect(searchEpisodesByVector(CU, [1, 0, 0], { topK: 5 }).map(r => r.id)).toEqual([ep.id]);

    const ep2 = addEpisode(CU, { type: 'key_event', content: 'second', importance: 0.5 });
    saveEpisodeEmbedding(CU, ep2.id, [0, 1, 0], { dim: 3 });
    const hits = searchEpisodesByVector(CU, [0, 1, 0], { topK: 5 });
    expect(hits[0].id).toBe(ep2.id);
  });

  it('覆盖同维向量后能看到新值', () => {
    const ep = addEpisode(CU, { type: 'key_event', content: 'overwrite', importance: 0.5 });
    saveEpisodeEmbedding(CU, ep.id, [0, 0, 1], { dim: 3 });
    expect(searchEpisodesByVector(CU, [0, 0, 1], { topK: 1 })[0].id).toBe(ep.id);
    saveEpisodeEmbedding(CU, ep.id, [0, 0, -1], { dim: 3 });
    expect(searchEpisodesByVector(CU, [0, 0, 1], { topK: 1 })[0].id).not.toBe(ep.id);
  });

  it('mtime 与 size 都没变时，靠写侧显式失效兜住（本机 mtime 有亚毫秒精度，'
    + '所以这一条要把时间戳钉死才测得到——粗粒度时间戳的文件系统上它是常态）', () => {
    const u = `matrix-pinned-${Date.now()}`;
    const a = addEpisode(u, { type: 'key_event', content: 'pinned-a', importance: 0.5 });
    const p = path.join(DATA_DIR, 'memories', u, 'embeddings.json');
    const PINNED = new Date('2030-01-01T00:00:00.000Z');   // 整毫秒：utimes 往返不丢精度

    saveEpisodeEmbedding(u, a.id, [1, 0, 0], { dim: 3 });
    fs.utimesSync(p, PINNED, PINNED);
    const first = fs.statSync(p);
    expect(searchEpisodesByVector(u, [1, 0, 0], { topK: 1 })[0].id).toBe(a.id);   // 建好缓存

    // 换成正交方向而不是取反：`[0,1,0]` 与 `[1,0,0]` 序列化后**字节数相同**，
    // 这样 size 校验才真的看不出差别（取反会多一个负号，size 就变了）。
    saveEpisodeEmbedding(u, a.id, [0, 1, 0], { dim: 3 });
    fs.utimesSync(p, PINNED, PINNED);
    const second = fs.statSync(p);
    // 前提：stat 的两个校验位完全一样。不成立的话下面测的就不是这件事了。
    expect(second.size).toBe(first.size);
    expect(second.mtimeMs).toBe(first.mtimeMs);

    // 到这里 stat 校验已经完全看不出文件变过；能拿到新值只可能是写侧那行显式失效。
    expect(searchEpisodesByVector(u, [0, 1, 0], { topK: 1 })[0].vector_score).toBeCloseTo(1, 5);
    expect(searchEpisodesByVector(u, [1, 0, 0], { topK: 1 })[0].vector_score).toBeCloseTo(0, 5);
  });

  it('删除向量后不再出现在结果里', () => {
    const ep = addEpisode(CU, { type: 'key_event', content: 'to-remove', importance: 0.5 });
    saveEpisodeEmbedding(CU, ep.id, [0.9, 0.1, 0], { dim: 3 });
    expect(searchEpisodesByVector(CU, [1, 0, 0], { topK: 50 }).some(r => r.id === ep.id)).toBe(true);
    removeEpisodeEmbedding(CU, ep.id);
    expect(searchEpisodesByVector(CU, [1, 0, 0], { topK: 50 }).some(r => r.id === ep.id)).toBe(false);
  });

  it('外部进程改了文件也能看见（mtime+size 校验，共卷双进程的那道）', () => {
    const u = `matrix-ext-${Date.now()}`;
    const ep = addEpisode(u, { type: 'key_event', content: 'ext', importance: 0.5 });
    saveEpisodeEmbedding(u, ep.id, [1, 0, 0], { dim: 3 });
    expect(searchEpisodesByVector(u, [1, 0, 0], { topK: 5 })).toHaveLength(1);

    const ep2 = addEpisode(u, { type: 'key_event', content: 'ext2', importance: 0.5 });
    const p = path.join(DATA_DIR, 'memories', u, 'embeddings.json');
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    raw.vectors[ep2.id] = { v: [0, 1, 0], dim: 3, created_at: new Date().toISOString() };
    fs.writeFileSync(p, JSON.stringify(raw));      // 绕开本模块，模拟另一个进程
    expect(searchEpisodesByVector(u, [0, 1, 0], { topK: 5 })[0].id).toBe(ep2.id);
  });

  it('混维向量仍被守卫挡住（矩阵按行记 dim，不是整表一个 dim）', () => {
    const u = `matrix-dim-${Date.now()}`;
    const a = addEpisode(u, { type: 'key_event', content: 'dim3', importance: 0.5 });
    const b = addEpisode(u, { type: 'key_event', content: 'dim4', importance: 0.5 });
    saveEpisodeEmbedding(u, a.id, [1, 0, 0], { dim: 3 });
    saveEpisodeEmbedding(u, b.id, [1, 0, 0, 0], { dim: 4 });
    expect(searchEpisodesByVector(u, [1, 0, 0], { topK: 10 }).map(r => r.id)).toEqual([a.id]);
    expect(searchEpisodesByVector(u, [1, 0, 0, 0], { topK: 10 }).map(r => r.id)).toEqual([b.id]);
  });

  it('零向量不参与打分（除以 0 会得到 NaN，NaN 进排序就是随机顺序）', () => {
    const u = `matrix-zero-${Date.now()}`;
    const z = addEpisode(u, { type: 'key_event', content: 'zero', importance: 0.5 });
    const n = addEpisode(u, { type: 'key_event', content: 'normal', importance: 0.5 });
    saveEpisodeEmbedding(u, z.id, [0, 0, 0], { dim: 3 });
    saveEpisodeEmbedding(u, n.id, [1, 0, 0], { dim: 3 });
    const res = searchEpisodesByVector(u, [1, 0, 0], { topK: 10 });
    expect(res.map(r => r.id)).toEqual([n.id]);
    expect(res.every(r => Number.isFinite(r.vector_score))).toBe(true);
  });

  it('listEmbeddedEpisodeIds 与检索共用同一份矩阵，返回 id→dim', () => {
    const u = `matrix-list-${Date.now()}`;
    const a = addEpisode(u, { type: 'key_event', content: 'x', importance: 0.5 });
    saveEpisodeEmbedding(u, a.id, [1, 2, 3, 4], { dim: 4 });
    const m = listEmbeddedEpisodeIds(u);
    expect(m.get(a.id)).toBe(4);
  });
});

// ── countEpisodes：只数条数，不构造对象（§4.3 Step 3 / M3）────────────────────
// 计费闸与额度面板要的从来只是一个数字，原先却走 `listEpisodes(…, {limit:100000})
// .length`——为了得到一个整数，把上万个 episode 全量 parse 成对象、推进数组、
// 再按时间排序。而这条在**写路径**上（每次配额校验都过）。5000 条实测 3.6×。
//
// 这里守的是「两条路数出来的必须永远一样」：不一致会表现为额度忽然多出或少了
// 一截，且没有任何报错。
describe('countEpisodes 与 listEpisodes 计数一致', () => {
  const CU = `count-${Date.now()}`;
  const mk = (over) => addEpisode(CU, { type: 'key_event', content: 'x', importance: 0.5, ...over });

  it('空用户为 0（目录都还没建）', () => {
    expect(countEpisodes(`count-empty-${Date.now()}`, { includeExcluded: true })).toBe(0);
  });

  it('无过滤条件时（快路径，连 parse 都省）与 listEpisodes 一致', () => {
    for (let i = 0; i < 7; i++) mk({});
    expect(countEpisodes(CU, { includeExcluded: true }))
      .toBe(listEpisodes(CU, { limit: 100000, includeExcluded: true }).length);
  });

  it('ai_excluded 过滤一致（默认口径，走 parse 路径）', () => {
    const ex = mk({});
    setEpisodeFlag(CU, ex.id, { ai_excluded: true });
    expect(countEpisodes(CU, {}))
      .toBe(listEpisodes(CU, { limit: 100000 }).length);
    expect(countEpisodes(CU, {})).toBeLessThan(countEpisodes(CU, { includeExcluded: true }));
  });

  it('type / since 过滤一致', () => {
    mk({ type: 'milestone' });
    expect(countEpisodes(CU, { type: 'milestone', includeExcluded: true }))
      .toBe(listEpisodes(CU, { type: 'milestone', limit: 100000, includeExcluded: true }).length);
    const future = new Date(Date.now() + 86400_000).toISOString();
    expect(countEpisodes(CU, { since: future, includeExcluded: true })).toBe(0);
  });

  it('计费闸走的就是这条：memStore.countEpisodes 与直接调用同值', async () => {
    const { getMemoryStore } = await import('../../src/memory/store/index.mjs');
    expect(getMemoryStore().countEpisodes(CU, { includeExcluded: true }))
      .toBe(countEpisodes(CU, { includeExcluded: true }));
  });

  it('vectors from a previous embedding model are skipped by search and count as missing', () => {
    const U2 = `${U}-model`;
    const cur = addEpisode(U2, { type: 'important_info', contentRaw: 'current model vec', source: 'text' });
    const old = addEpisode(U2, { type: 'important_info', contentRaw: 'old model vec', source: 'text' });
    saveEpisodeEmbedding(U2, cur.id, [1, 0, 0], { model: 'qwen3-embedding:0.6b' });
    saveEpisodeEmbedding(U2, old.id, [1, 0, 0], { model: 'bge-m3' });
    expect(searchEpisodesByVector(U2, [1, 0, 0], { topK: 5 }).map(r => r.id)).toEqual([cur.id]);
    expect([...listEmbeddedEpisodeIds(U2).keys()]).toEqual([cur.id]);
    expect(getEpisodesMissingEmbedding(U2).map(e => e.id)).toEqual([old.id]);
    saveEpisodeEmbedding(U2, old.id, [0.9, 0.1, 0], { model: 'qwen3-embedding:0.6b' });
    expect(searchEpisodesByVector(U2, [1, 0, 0], { topK: 5 }).map(r => r.id)).toEqual([cur.id, old.id]);
    expect(getEpisodesMissingEmbedding(U2)).toEqual([]);
    wipeUserMemory(U2);
  });
});
