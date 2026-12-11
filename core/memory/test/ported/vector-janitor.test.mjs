// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 闲时整理 E1/E2 + 档案线扫护栏 O3 的冒烟（MEMORY_ARCHITECTURE §10.3/§11.3）。
 *
 * 嵌入服务（Ollama）在 CI 上不一定在——用例分两类：
 *   - 不依赖嵌入的（孤儿清理、干跑盘点、护栏截断、provider 缺席的降级）→ always
 *   - 依赖嵌入的（真补嵌）→ 探测不到嵌入服务时跳过，不让 CI 因环境红
 *
 * ⚠ 守卫**不能**用 isEmbeddingAvailable()：那是**配置**检查不是**连通**检查——
 * Ollama provider 的 isAvailable() 无条件 return true，CI 上没有 Ollama 它照样
 * 报 available，skipIf 不会跳，测试直接红（08-02 实际踩过）。必须真发一次 embed。
 *
 * Run: npx vitest run test/ported/vector-janitor.test.mjs
 *
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { addEpisode, saveEpisodeEmbedding, listEmbeddedEpisodeIds, pruneOrphanEmbeddings, deleteEpisode } from '../../src/memory/memory-file.service.mjs';
import { reconcileUserVectors } from '../../src/memory/vector-janitor.mjs';
import { archiveSearch } from '../../src/memory/archive-search.mjs';
import { embedText, embeddingInfo } from '../../src/memory/embedding.mjs';
import * as CollectionStore from '../../src/memory/collection-store.mjs';
import * as SourceStore from '../../src/memory/source-store.mjs';

const uid = (s) => `vj-test-${s}-${process.pid}`;
const vec = (dim, fill = 0.1) => Array.from({ length: dim }, () => fill);

/** 真实连通性探测（一次 embed 往返），beforeAll 里跑一次供各用例判断。 */
let embedderReachable = false;
beforeAll(async () => {
  const v = await embedText('probe').catch(() => null);
  embedderReachable = Array.isArray(v) && v.length > 0;
});

describe('E2 孤儿向量清理', () => {
  it('episode 删除后残留的向量被清掉，存活的保留', () => {
    const userId = uid('orphan');
    const a = addEpisode(userId, { type: 'important_info', contentRaw: '活着的碎片' });
    const b = addEpisode(userId, { type: 'important_info', contentRaw: '将被删除的碎片' });
    saveEpisodeEmbedding(userId, a.id, vec(1024), { dim: 1024 });
    saveEpisodeEmbedding(userId, b.id, vec(1024), { dim: 1024 });
    expect(listEmbeddedEpisodeIds(userId).size).toBe(2);

    deleteEpisode(userId, b.id);
    // deleteEpisode 走的是自己的 removeEpisodeEmbedding；这里手工造一个真孤儿
    saveEpisodeEmbedding(userId, 'ep_ghost_never_existed', vec(1024), { dim: 1024 });
    expect(listEmbeddedEpisodeIds(userId).has('ep_ghost_never_existed')).toBe(true);

    const removed = pruneOrphanEmbeddings(userId, new Set([a.id]));
    expect(removed).toBeGreaterThanOrEqual(1);
    const left = listEmbeddedEpisodeIds(userId);
    expect(left.has(a.id)).toBe(true);
    expect(left.has('ep_ghost_never_existed')).toBe(false);
  });

  it('reconcile 顺带清孤儿（即使嵌入服务缺席也执行——零成本档）', async () => {
    const userId = uid('reconcile-orphan');
    const ep = addEpisode(userId, { type: 'important_info', contentRaw: '保留的碎片' });
    saveEpisodeEmbedding(userId, ep.id, vec(1024), { dim: 1024 });
    saveEpisodeEmbedding(userId, 'ep_orphan_x', vec(1024), { dim: 1024 });

    const r = await reconcileUserVectors(userId, { budget: 0 });
    expect(r.orphansPruned).toBe(1);
    expect(listEmbeddedEpisodeIds(userId).has(ep.id)).toBe(true);
  });
});

describe('E1 补嵌盘点', () => {
  it('干跑只盘点不写：缺向量 + 维度陈旧都算待补', async () => {
    const userId = uid('dry');
    const fresh = addEpisode(userId, { type: 'important_info', contentRaw: '没有向量的碎片' });
    const stale = addEpisode(userId, { type: 'important_info', contentRaw: '维度过时的碎片' });
    saveEpisodeEmbedding(userId, stale.id, vec(384), { dim: 384 }); // 旧模型维度

    const r = await reconcileUserVectors(userId, { dryRun: true });
    const activeDim = embeddingInfo()?.dim;
    // fresh 必然待补；stale 仅当活动维度 ≠384 时算待补（默认 bge-m3 1024）
    const expected = activeDim && activeDim !== 384 ? 2 : 1;
    expect(r.episodesPending).toBe(expected);
    expect(r.episodesEmbedded).toBe(0);
    expect(listEmbeddedEpisodeIds(userId).has(fresh.id)).toBe(false); // 干跑没写
  });

  it('预算为 0 时不嵌入，但仍报告缺口', async () => {
    const userId = uid('budget0');
    addEpisode(userId, { type: 'important_info', contentRaw: '缺口一' });
    addEpisode(userId, { type: 'important_info', contentRaw: '缺口二' });
    const r = await reconcileUserVectors(userId, { budget: 0 });
    expect(r.episodesEmbedded).toBe(0);
    expect(r.episodesPending).toBe(2);
  });

  it('真补嵌：碎片与档案块的 null 向量都被填上', async (ctx) => {
    if (!embedderReachable) return ctx.skip(); // 无本地嵌入服务（CI）→ 跳过
    const userId = uid('backfill');
    const ep = addEpisode(userId, { type: 'important_info', contentRaw: '我在上海工作，做后端开发。' });
    const col = CollectionStore.createCollection(userId, { name: 'kb' });
    const src = SourceStore.createSource(userId, {
      type: 'text', title: 'doc', origin: {}, collection_id: col.id, purposes: { extract: false },
    }, Buffer.from('x'));
    SourceStore.updateSource(userId, src.id, { status: 'done' });
    SourceStore.saveChunks(userId, src.id, [
      { i: 0, text: '第一段内容，用于测试补嵌。', embedding: null },
      { i: 1, text: '第二段内容。', embedding: null },
    ]);

    const r = await reconcileUserVectors(userId, { budget: 50 });
    expect(r.episodesEmbedded).toBe(1);
    expect(r.chunksEmbedded).toBe(2);
    expect(listEmbeddedEpisodeIds(userId).has(ep.id)).toBe(true);
    expect(SourceStore.readChunks(userId, src.id).every(c => Array.isArray(c.embedding) && c.embedding.length)).toBe(true);

    // 幂等：再跑一次没有新增
    const again = await reconcileUserVectors(userId, { budget: 50 });
    expect(again.episodesEmbedded).toBe(0);
    expect(again.chunksEmbedded).toBe(0);
  });
});

describe('嵌入服务不可达时的熔断', () => {
  it('连不上时第一批即收工，报 embedder_unreachable 并保留缺口数', async (ctx) => {
    if (embedderReachable) return ctx.skip(); // 本机有 Ollama → 无法制造不可达，跳过
    const userId = uid('breaker');
    for (let i = 0; i < 5; i++) addEpisode(userId, { type: 'important_info', contentRaw: `碎片 ${i}` });
    const r = await reconcileUserVectors(userId, { budget: 200 });
    expect(r.episodesEmbedded).toBe(0);
    expect(r.skipped).toBe('embedder_unreachable');
    expect(r.episodesPending).toBe(5); // 缺口如实回报，明晚再来
  });
});

describe('O3 档案线扫预算护栏', () => {
  it('来源数超预算 → 截断标记，且只扫预算内的来源', async () => {
    const userId = uid('o3-src');
    const col = CollectionStore.createCollection(userId, { name: 'big' });
    for (let i = 0; i < 4; i++) {
      const s = SourceStore.createSource(userId, {
        type: 'text', title: `f${i}`, origin: {}, collection_id: col.id, purposes: { extract: false },
      }, Buffer.from('x'));
      SourceStore.saveChunks(userId, s.id, [{ i: 0, text: `锁表诊断资料 ${i}`, embedding: null }]);
    }
    const limited = await archiveSearch(userId, { q: '锁表诊断', collectionId: col.id, maxSources: 2 });
    expect(limited.truncated).toBe(true);
    expect(limited.length).toBeLessThanOrEqual(2);

    const full = await archiveSearch(userId, { q: '锁表诊断', collectionId: col.id });
    expect(full.truncated).toBeUndefined();
    expect(full.length).toBe(4);
  });

  it('块数超预算 → 提前终止，已扫部分照常返回', async () => {
    const userId = uid('o3-chunk');
    const col = CollectionStore.createCollection(userId, { name: 'chunky' });
    const s = SourceStore.createSource(userId, {
      type: 'text', title: 'long', origin: {}, collection_id: col.id, purposes: { extract: false },
    }, Buffer.from('x'));
    SourceStore.saveChunks(userId, s.id, Array.from({ length: 10 }, (_, i) => ({
      i, text: `锁表诊断段落 ${i}`, embedding: null,
    })));

    const r = await archiveSearch(userId, { q: '锁表诊断', collectionId: col.id, maxChunks: 3, limit: 20 });
    expect(r.truncated).toBe(true);
    expect(r.length).toBeGreaterThan(0);
    expect(r.length).toBeLessThanOrEqual(3);
  });
});
