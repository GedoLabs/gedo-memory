// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * TSS 修正（evals/memory-bench/ASSESSMENT.md §8.1 / §6.5 P4）。
 *
 * (a) 语义项对每个融合候选都有值：此前 `vector_score` 只在向量路捞到、且 RRF 恰好留下带分那份的候选上才有，
 *     其余一律算 0——只被关键词路捞到的碎片（向量路 topK 之外）、关键词列表排在向量列表前面的原文条目，
 *     语义项全是 0。查询向量和它们的向量都在手上，补一次余弦就公平了。
 * (b) `intentType`：缺省 'lookup'；新增 'factual'（β 0.05 / α 0.6），事实型问句不再让新近度把几个月前的原话压下去。
 *     10-22 起 'lookup' 缺省按 factual 档打分（MEMORY_RANK_LOOKUP_PROFILE，=lookup 回到旧档）。
 *
 * 嵌入是假的（查询向量写死），不依赖本机 Ollama。
 *
 * Run: npx vitest run test/ported/recall-tss-fix.test.mjs
 *
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

const Q = [1, 0, 0];
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async () => Q,
    // 原文层的文档向量：带 zebra 的那条与查询的余弦 0.6
    embedTextBatch: async (texts) => texts.map((t) => (/zebra/i.test(t) ? [0.6, 0.8, 0] : [0, 0, 1])),
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: 3, created_at: new Date().toISOString(), source_hash: null }),
  };
});

const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { TSS_WEIGHTS } = await import('../../src/memory/types.mjs');
const { getMemoryStore } = await import('../../src/memory/store/index.mjs');
const { ingestTurnRaw } = await import('../../src/memory/raw-layer.mjs');
const {
  addEpisode, saveEpisodeEmbeddingsBatch, scoreEpisodesByVector, wipeUserMemory,
} = await import('../../src/memory/memory-file.service.mjs');

const created = [];
const uid = (s) => { const u = `tssfix-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`; created.push(u); return u; };
afterAll(() => { for (const u of created) wipeUserMemory(u); });
afterEach(() => { vi.unstubAllEnvs(); });

const DAY = 86_400_000;

describe('P4a 语义项补分', () => {
  it('scoreEpisodesByVector：按 id 取余弦，没向量的不出现；门面同一个实现', () => {
    const U = uid('score');
    const a = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'a' });
    const b = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'b' });
    saveEpisodeEmbeddingsBatch(U, [{ episodeId: a.id, vector: [0.6, 0.8, 0] }]);
    const m = scoreEpisodesByVector(U, Q, [a.id, b.id, 'nope']);
    expect([...m.keys()]).toEqual([a.id]);
    expect(m.get(a.id)).toBeCloseTo(0.6, 5);
    expect(getMemoryStore().scoreEpisodesByVector(U, Q, [a.id]).get(a.id)).toBeCloseTo(0.6, 5);
  });

  it('向量路 topK 之外、只被关键词路捞到的碎片：语义项拿到真实余弦而不是 0', async () => {
    const U = uid('kwonly');
    const near = [];
    for (let i = 0; i < 85; i++) near.push(addEpisode(U, { type: 'important_info', source: 'text', contentRaw: `ordinary note ${i}`, impactScore: 0 }));
    // 重要度拉满：语义项拿到真实的 0.6 时它排第一；拿到 0（修之前）时排在 85 条近邻之后，
    // 只能从「整串命中保底」回来——那条路不打分，tss_raw 是空的，下面的断言就红
    const target = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'my zebra print sofa', impactScore: 1 });
    saveEpisodeEmbeddingsBatch(U, [
      ...near.map((ep) => ({ episodeId: ep.id, vector: [0.99, 0.14, 0] })),
      { episodeId: target.id, vector: [0.6, 0.8, 0] },   // 第 86 名，排在向量路 topK=80 之外
    ]);
    // 前提是旧 lookup 档的权重与重要度先验（target 拉满）让它在拿到真实余弦时排第一；10-22 起缺省换成 factual 档 + 校准
    // （中性先验会抹平重要度），这里显式回到旧档测补分本身
    vi.stubEnv('MEMORY_RANK_CALIBRATION', 'off'); vi.stubEnv('MEMORY_RANK_LOOKUP_PROFILE', 'lookup');
    const res = await recallEpisodes(U, 'zebra', { routes: ['episodes'], limit: 3 });
    const hit = res.find((e) => e.id === target.id);
    expect(hit).toBeTruthy();
    expect(hit.tss_raw).toBeTruthy();
    expect(hit.tss_raw.semantic).toBeCloseTo(0.6, 2);
    expect(hit.vector_score).toBeCloseTo(0.6, 5);
  });

  it('原文条目：关键词列表排在向量列表前面，RRF 留下的是不带分那份——照样补上', async () => {
    // 逐条消息单元（一问一答的补分见 test/recall-raw-window.test.mjs）
    vi.stubEnv('MEMORY_RAW_WINDOW', 'message');
    const U = uid('raw');
    await ingestTurnRaw(U, { conversationId: 'c', userMessageId: 'u1', userText: 'the zebra crossing near my office' });
    const [hit] = await recallEpisodes(U, 'zebra', { routes: ['raw'], limit: 1 });
    expect(hit.id).toBe('raw:u1#0');
    expect(hit.tss_raw.semantic).toBeCloseTo(0.6, 2);
  });
});

describe('P4b intentType', () => {
  function seedOldVsNew(U) {
    const old = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'my first car was a Volvo', createdAt: new Date(Date.now() - 300 * DAY).toISOString() });
    const fresh = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'thinking about a car wash today' });
    saveEpisodeEmbeddingsBatch(U, [
      { episodeId: old.id, vector: [0.9, Math.sqrt(1 - 0.81), 0] },   // 余弦 0.9，但 300 天前
      { episodeId: fresh.id, vector: [0.6, 0.8, 0] },                  // 余弦 0.6，今天
    ]);
    return { old, fresh };
  }

  it('factual 档：β 0.05、α 0.6，且四项和为 1', () => {
    expect(TSS_WEIGHTS.factual).toEqual({ alpha: 0.6, beta: 0.05, gamma: 0.2, delta: 0.15 });
    expect(TSS_WEIGHTS.lookup).toEqual(TSS_WEIGHTS.default);
  });

  it('旧 lookup 档（MEMORY_RANK_LOOKUP_PROFILE=lookup）新近度把旧事压下去；factual 让语义更近的旧事排第一', async () => {
    const U = uid('intent');
    const { old, fresh } = seedOldVsNew(U);
    vi.stubEnv('MEMORY_RANK_CALIBRATION', 'off'); vi.stubEnv('MEMORY_RANK_LOOKUP_PROFILE', 'lookup');
    const lookup = await recallEpisodes(U, 'car', { routes: ['episodes'], limit: 2 });
    expect(lookup.map((e) => e.id)).toEqual([fresh.id, old.id]);
    const factual = await recallEpisodes(U, 'car', { routes: ['episodes'], limit: 2, intentType: 'factual' });
    expect(factual.map((e) => e.id)).toEqual([old.id, fresh.id]);
  });

  it('缺省（10-22 起）：查东西按 factual 档打分——语义更近的旧事排第一', async () => {
    const U = uid('intent-default');
    const { old, fresh } = seedOldVsNew(U);
    const res = await recallEpisodes(U, 'car', { routes: ['episodes'], limit: 2 });
    expect(res.map((e) => e.id)).toEqual([old.id, fresh.id]);
  });

  it('认不出的档回落到 lookup（再按 lookupProfile 打分，与缺省同）', async () => {
    const U = uid('bogus');
    const { old, fresh } = seedOldVsNew(U);
    expect((await recallEpisodes(U, 'car', { routes: ['episodes'], limit: 2, intentType: 'no-such-intent' })).map((e) => e.id)).toEqual([old.id, fresh.id]);
    vi.stubEnv('MEMORY_RANK_CALIBRATION', 'off'); vi.stubEnv('MEMORY_RANK_LOOKUP_PROFILE', 'lookup');
    expect((await recallEpisodes(U, 'car', { routes: ['episodes'], limit: 2, intentType: 'no-such-intent' })).map((e) => e.id)).toEqual([fresh.id, old.id]);
  });
});
