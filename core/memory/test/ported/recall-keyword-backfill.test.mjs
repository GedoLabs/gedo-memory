// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 关键词命中保底（recall.mjs recallEpisodes 末尾的前置回填）只救排序没法公平对待的两种命中。
 *
 * 要防的故障（10-21 开发集，evals/memory-bench/reports/dev-1021 §5）：缺省档此前不检查任何条件，
 * 排序名单装不下的关键词命中整段塞到最前（最多 limit/3 条）。碎片多了以后，被 TSS 排在后面的弱命中
 * 反而占了前几名——同 30 题 any@5 76.7% → 23.3%。记忆越多越糟。
 *
 * 钉这些：
 *   ① 有向量、只是排在 limit 之外的关键词命中**不前置**：结果按相关度排；
 *   ② 没有向量的关键词命中照旧前置（刚写入、嵌入还在路上——此前这条路存在的理由）；
 *   ③ 整句问句是条目子串的照旧前置，即使有向量、余弦很低；
 *   ④ 不在融合候选里的命中先补余弦再判断，不因为「没补过分」被当成没有向量；
 *   ⑤ 嵌入服务不在（问句向量拿不到）时，等于旧行为：关键词命中前置；
 *   ⑥ 校准档与缺省档同一规则（10-22 起；此前校准档只收整句命中）；
 *   ⑦ 10-22 起校准档缺省开：刚写入、还没有向量、真的说的是这件事的碎片，不靠前置也排得进前几名（RRF 混合给关键词路记分）。
 * ①–⑤ 测的是不开校准时的规则（MEMORY_RANK_CALIBRATION=off 显式关掉）。
 *
 * Run: npx vitest run test/ported/recall-keyword-backfill.test.mjs
 *
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';

const Q = [1, 0, 0];
const embed = { query: Q };
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async () => embed.query,
    embedTextBatch: async (texts) => texts.map(() => null),
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: 3, created_at: new Date().toISOString(), source_hash: null }),
    embedEpisode: async () => false,
  };
});

const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { addEpisode, saveEpisodeEmbeddingsBatch, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const created = [];
const uid = (s) => { const u = `kwbf-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`; created.push(u); return u; };
// ①–⑤：不开校准时的前置规则（10-22 起校准缺省开，这里显式关掉）
// 相关度截断（B1，10-27 起缺省开）另有专门的测试；这里钉保底规则，关掉它免得造出来的弱命中先被砍
beforeEach(() => { vi.stubEnv('MEMORY_RANK_CALIBRATION', 'off'); vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'off'); });
afterEach(() => { vi.unstubAllEnvs(); embed.query = Q; });
afterAll(() => { for (const u of created) wipeUserMemory(u); });

const NEAR = [0.99, 0.14, 0];   // 与问句余弦 0.99
const FAR = [0, 0, 1];          // 余弦 0

/** 6 条相关（向量近、不含问句里的字）+ 8 条弱关键词命中（含 "plans"、有向量但余弦 0）。 */
function seed(U, { farEmbedded = true } = {}) {
  const near = [];
  for (let i = 0; i < 6; i++) near.push(addEpisode(U, { type: 'important_info', source: 'text', contentRaw: `trip to Kyoto day ${i}` }));
  const weak = [];
  for (let i = 0; i < 8; i++) weak.push(addEpisode(U, { type: 'important_info', source: 'text', contentRaw: `dinner plans with a friend ${i}` }));
  saveEpisodeEmbeddingsBatch(U, [
    ...near.map((ep) => ({ episodeId: ep.id, vector: NEAR })),
    ...(farEmbedded ? weak.map((ep) => ({ episodeId: ep.id, vector: FAR })) : []),
  ]);
  return { near, weak };
}

describe('关键词命中保底', () => {
  it('① 有向量、排在后面的弱关键词命中不前置：前几名是相关的', async () => {
    const U = uid('ranked');
    const { near, weak } = seed(U);
    const res = await recallEpisodes(U, 'travel plans', { routes: ['episodes'], limit: 3 });
    const nearIds = new Set(near.map((e) => e.id));
    expect(res).toHaveLength(3);
    expect(res.every((e) => nearIds.has(e.id))).toBe(true);
    expect(res.some((e) => weak.some((w) => w.id === e.id))).toBe(false);
  });

  it('② 没有向量的关键词命中照旧前置（刚写入、嵌入还没到）', async () => {
    const U = uid('unembedded');
    const { weak } = seed(U, { farEmbedded: false });
    const res = await recallEpisodes(U, 'travel plans', { routes: ['episodes'], limit: 3 });
    expect(weak.map((w) => w.id)).toContain(res[0].id);
  });

  it('③ 整句命中照旧前置，即使有向量、余弦为 0', async () => {
    const U = uid('exact');
    seed(U);
    const exact = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'my travel plans for next spring' });
    saveEpisodeEmbeddingsBatch(U, [{ episodeId: exact.id, vector: FAR }]);
    const res = await recallEpisodes(U, 'travel plans', { routes: ['episodes'], limit: 3 });
    expect(res[0].id).toBe(exact.id);
  });

  it('④ 不在融合候选里的命中先补余弦：有向量就不当成「没有向量」前置', async () => {
    const U = uid('outside-fused');
    // limit 3 → 融合候选上限 60、关键词上限 60；70 条弱命中（有向量）里有一批落在融合候选之外、没补过余弦。
    // 旧写法把它们当排序漏掉的整段前置（不经 TSS，没有 tss_raw）；现在先补余弦，有向量就不前置。
    const weak = [];
    for (let i = 0; i < 70; i++) weak.push(addEpisode(U, { type: 'important_info', source: 'text', contentRaw: `plans ${i}` }));
    saveEpisodeEmbeddingsBatch(U, weak.map((ep) => ({ episodeId: ep.id, vector: FAR })));
    const res = await recallEpisodes(U, 'travel plans', { routes: ['episodes'], limit: 3 });
    expect(res).toHaveLength(3);
    // 每一条都是排序排出来的（带 TSS 分），没有一条是被保底塞进来的
    expect(res.every((e) => e.tss_raw)).toBe(true);
  });

  it('⑤ 嵌入服务不在：关键词命中前置（等于旧行为）', async () => {
    embed.query = null;
    const U = uid('no-embedder');
    const { weak } = seed(U);
    const res = await recallEpisodes(U, 'travel plans', { routes: ['episodes'], limit: 3 });
    expect(weak.map((w) => w.id)).toContain(res[0].id);
  });

  it('⑥ 校准档与缺省档同一规则：有向量的弱命中不前置，没有向量的照旧前置', async () => {
    vi.stubEnv('MEMORY_RANK_CALIBRATION', 'on');
    const U1 = uid('calibrated-embedded');
    const a = seed(U1);
    const res1 = await recallEpisodes(U1, 'travel plans', { routes: ['episodes'], limit: 3 });
    expect(res1.some((e) => a.weak.some((w) => w.id === e.id))).toBe(false);
    const U2 = uid('calibrated-unembedded');
    const b = seed(U2, { farEmbedded: false });
    const res2 = await recallEpisodes(U2, 'travel plans', { routes: ['episodes'], limit: 3 });
    expect(b.weak.map((w) => w.id)).toContain(res2[0].id);
  });

  it('⑦ 缺省（校准开）：刚写入、没有向量的那条正主不靠前置也进前 3', async () => {
    vi.unstubAllEnvs(); // 用缺省
    const U = uid('fresh-default');
    const near = [];
    for (let i = 0; i < 6; i++) near.push(addEpisode(U, { type: 'important_info', source: 'text', contentRaw: `ordinary note about the weekend ${i}` }));
    saveEpisodeEmbeddingsBatch(U, near.map((ep) => ({ episodeId: ep.id, vector: NEAR })));
    const fresh = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'I bought a zebra print sofa' });
    const res = await recallEpisodes(U, 'zebra sofa', { routes: ['episodes'], limit: 3 });
    expect(res.map((e) => e.id)).toContain(fresh.id);
  });
});
