// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 候选池随 limit 联动（evals/memory-bench/ASSESSMENT.md §2 B1 / §6.5 P3）。
 *
 * 要防的故障：关键词路只扫最近 500 条、RRF 只留 60 条——AML 要 top_k=100 时，排序之前候选
 * 就已经被截到 60，更早的事关键词路**根本看不见**。LoCoMo 一个人约 300 轮、LongMemEval 一题
 * 245 个用户轮，抽出的碎片越过 500 是常态。
 *
 * 钉三件事：
 *   ① limit=100 时，第 700 新的那一条也能被关键词路捞到；
 *   ② 缺省 limit 下池子与此前一样（第 700 条照旧看不见——缺省行为不变）；
 *   ③ limit 上限 200。
 *
 * 嵌入在这里关掉（只测关键词路，不依赖本机 Ollama）。
 *
 * Run: npx vitest run test/ported/recall-pool-size.test.mjs
 *
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('../../src/memory/embedding.mjs', () => ({ embedQuery: async () => null }));

const { recallEpisodes, recallPoolSizes, RECALL_MAX_LIMIT } = await import('../../src/memory/recall.mjs');
const { addEpisode, searchEpisodes, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const U = `recall-pool-${Date.now()}`;
const TOTAL = 800;
const NEEDLE_RANK = 700; // 按记下时间从新到旧数第 700 条
let needleId = null;

beforeAll(() => {
  const base = Date.parse('2026-09-01T00:00:00Z');
  for (let i = 1; i <= TOTAL; i++) {
    // i = 1 最新；i 越大越旧
    const createdAt = new Date(base - i * 60_000).toISOString();
    const isNeedle = i === NEEDLE_RANK;
    const ep = addEpisode(U, {
      type: 'important_info',
      source: 'text',
      contentRaw: isNeedle ? 'My first car was a zanzibar green hatchback' : `filler note number ${i} about groceries`,
      createdAt,
    });
    if (isNeedle) needleId = ep.id;
  }
});
afterAll(() => wipeUserMemory(U));

describe('P3 候选池参数化', () => {
  it('缺省 limit 下四个数与此前相同（500 / 60 / 80 / 60）', () => {
    expect(recallPoolSizes(8)).toEqual({ pool: 500, keyword: 60, vector: 80, fused: 60 });
    expect(recallPoolSizes(100)).toEqual({ pool: 1000, keyword: 200, vector: 200, fused: 200 });
  });

  it('limit=100：第 700 条也被关键词路捞到', async () => {
    const res = await recallEpisodes(U, 'zanzibar', { limit: 100 });
    expect(res.map((e) => e.id)).toContain(needleId);
  });

  it('缺省 limit：池子仍是最近 500 条，第 700 条照旧看不见（行为不变）', async () => {
    const res = await recallEpisodes(U, 'zanzibar', { limit: 8 });
    expect(res.map((e) => e.id)).not.toContain(needleId);
    // searchEpisodes 不带 pool 的老调用方同样不变
    expect(searchEpisodes(U, 'zanzibar', { limit: 50 }).map((e) => e.id)).not.toContain(needleId);
    expect(searchEpisodes(U, 'zanzibar', { limit: 50, pool: 1000 }).map((e) => e.id)).toContain(needleId);
  });

  it('limit 上限 200', async () => {
    const res = await recallEpisodes(U, 'groceries', { limit: 500 });
    expect(RECALL_MAX_LIMIT).toBe(200);
    expect(res.length).toBe(200);
  });
});
