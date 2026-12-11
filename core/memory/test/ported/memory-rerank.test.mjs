// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 检索候选的 LLM listwise 重排（MEMPALACE_COMPARISON_2026-10 §4 第 2 条 b，memory/rerank.mjs）。
 *
 * 钉这些：
 *   ① 只重排前 N 条，模型给的编号顺序生效、漏掉的按原顺序接上、第 N 名之后不动；
 *   ② 超时 / 报错 / 回话不合法 → 原样返回，一条不丢；
 *   ③ 缺省关（MEMORY_RERANK=off）：recallEpisodes 不调模型；env 开或 opts.rerank=true 才调，opts.rerank=false 压过 env；
 *   ④ 任务登记：memory.rerank 路由 claude_fast,cheap,gedo，claude_fast 上有严格 schema。
 * 模型是假的。
 *
 * Run: npx vitest run test/ported/memory-rerank.test.mjs
 */
/*
 * （建账号、设置落在假端口种子上）。其余见文件内各处标注。
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

const calls = [];
let reply = () => ({ json: { order: [] } });
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    runTask: async (task, messages, opts) => { calls.push({ task, messages, opts }); return reply(messages); },
  }),
}));
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedQuery: async () => null, embedTextBatch: async (t) => t.map(() => null), embedEpisode: async () => false };
});

const { rerankCandidates, rerankEnabled } = await import('../../src/memory/rerank.mjs');
const { recallEpisodes } = await import('../../src/memory/recall.mjs');
// 记忆的任务适配器只给 getTask(id)（旧 TASKS 表归内核）；这里要的只是按 id 取定义
const { getTask } = await import('../../src/llm/tasks.mjs');
const TASKS = new Proxy({}, { get: (_t, id) => getTask(id) });
// 旧 llm/strict-schemas.mjs 归内核；记忆的 schema 在 llm-strict.mjs，按任务取哪一份写在 llm-tasks.mjs 每个任务的 strictSchema 上
//（值，或随 MEMORY_ORGANIZER 开关变的函数——与旧 strictSchemaFor 同一份，test/adapters/llm.test.mjs 对拍着）
const { llmTasks: __llmTasks } = await import('../../llm-tasks.mjs');
const __strict = await import('../../llm-strict.mjs');
const strictSchemaFor = (taskId) => { const t = __llmTasks.find((x) => x.id === taskId); return t ? (typeof t.strictSchema === 'function' ? t.strictSchema() : t.strictSchema ?? null) : null; };

const { addEpisode, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const items = (n) => Array.from({ length: n }, (_, i) => ({ id: `e${i}`, content_raw: `item ${i}`, created_at: '2026-10-01T00:00:00Z' }));
const created = [];
afterEach(() => { vi.unstubAllEnvs(); calls.length = 0; reply = () => ({ json: { order: [] } }); });
afterAll(() => { for (const u of created) wipeUserMemory(u); });

describe('① 重排', () => {
  it('前 N 条按模型给的顺序，漏掉的按原顺序接上，后面的不动', async () => {
    reply = () => ({ json: { order: [2, 0] } });
    const out = await rerankCandidates('q', items(5), { topN: 3 });
    expect(out.map((x) => x.id)).toEqual(['e2', 'e0', 'e1', 'e3', 'e4']);
    expect(out.slice(0, 3).map((x) => x.rerank_rank)).toEqual([1, 2, 3]);
    expect(out[3].rerank_rank).toBeUndefined();
    const prompt = calls[0].messages[1].content;
    expect(prompt).toContain('[0] (memory)');
    expect(prompt).not.toContain('item 3');
  });

  it('越界 / 重复 / 字符串编号都能消化', async () => {
    reply = () => ({ json: { order: ['1', 1, 9, -1, 0] } });
    expect((await rerankCandidates('q', items(3), { topN: 3 })).map((x) => x.id)).toEqual(['e1', 'e0', 'e2']);
  });
});

describe('② 失败一律原样', () => {
  it('超时', async () => {
    reply = () => new Promise(() => {});
    const out = await rerankCandidates('q', items(4), { timeoutMs: 20 });
    expect(out.map((x) => x.id)).toEqual(['e0', 'e1', 'e2', 'e3']);
  });
  it('报错 / 没有 order / 全是废编号', async () => {
    for (const r of [() => { throw new Error('boom'); }, () => ({ json: {} }), () => ({ json: { order: [99] } })]) {
      reply = r;
      expect((await rerankCandidates('q', items(3))).map((x) => x.id)).toEqual(['e0', 'e1', 'e2']);
    }
  });
});

describe('③ 开关', () => {
  async function seed() {
    const U = `rr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    created.push(U);
    addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'visa fee was 120 dollars' });
    addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'visa interview on Monday' });
    return U;
  }
  it('缺省不调模型', async () => {
    expect(rerankEnabled({})).toBe(false);
    const U = await seed();
    await recallEpisodes(U, 'visa', { routes: ['episodes'] });
    expect(calls).toHaveLength(0);
  });
  it('MEMORY_RERANK=haiku 开；opts.rerank=false 压过 env；opts.rerank=true 不看 env', async () => {
    const U = await seed();
    reply = () => ({ json: { order: [1, 0] } });
    vi.stubEnv('MEMORY_RERANK', 'haiku');
    const a = await recallEpisodes(U, 'visa', { routes: ['episodes'] });
    expect(calls.map((c) => c.task)).toEqual(['memory.rerank']);
    expect(a[0].rerank_rank).toBe(1);
    await recallEpisodes(U, 'visa', { routes: ['episodes'], rerank: false });
    expect(calls).toHaveLength(1);
    vi.unstubAllEnvs();
    await recallEpisodes(U, 'visa', { routes: ['episodes'], rerank: true });
    expect(calls).toHaveLength(2);
  });
});

describe('④ 任务登记', () => {
  it('memory.rerank：claude_fast 在前、cheap 兜底；严格 schema 只有 order', () => {
    expect(TASKS['memory.rerank'].route).toEqual(['claude_fast', 'cheap', 'gedo']);
    expect(strictSchemaFor('memory.rerank')).toEqual({
      type: 'object', properties: { order: { type: 'array', items: { type: 'integer' } } }, required: ['order'], additionalProperties: false,
    });
  });
});
