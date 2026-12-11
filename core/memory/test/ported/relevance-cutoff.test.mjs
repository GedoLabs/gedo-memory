// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 相关度截断（B1，src/memory/relevance-cutoff.mjs）：
 *   ① 规则：绝对下限与相对下限两条都过才留；没有余弦的不砍；豁免谓词不砍；整批没余弦原样；第一名都不过就整批不给；
 *   ② 配置：缺省开（10-27 起）；绝对下限跟嵌入模型走（qwen3 0.3 / bge-m3 0.45 / 其他 0）；env 覆盖；
 *   ③ recallEpisodes：开关开时不装满 limit、问句整句命中的不砍、没有查询向量时不砍、cutoff:false 显式关；
 *      `off` 时与此前逐条相同。
 *
 * Run: npx vitest run test/ported/relevance-cutoff.test.mjs
 *
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

// 第四个概念没有任何条目沾边（假向量里只剩 0.05 那一维的条目彼此余弦是 1，「不沾边」要靠它）
const CONCEPTS = [['puppy', 'dog', 'biscuit'], ['paris', 'france'], ['visa', 'passport'], ['colour', 'color']];
const vec = (t) => { const s = String(t).toLowerCase(); const v = CONCEPTS.map((ws) => (ws.some((w) => s.includes(w)) ? 1 : 0)); v.push(0.05); return v; };
let embedOn = true;
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async (q) => (embedOn ? vec(q) : null),
    embedTextBatch: async (texts) => texts.map(vec),
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: CONCEPTS.length + 1, created_at: new Date().toISOString(), source_hash: null }),
    embedEpisode: async () => false,
    activeEmbeddingModel: () => 'fake-embed',
  };
});

const { relevanceCutoff, relevanceConfig, modelSimFloor } = await import('../../src/memory/relevance-cutoff.mjs');
const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { ingestTurnRaw } = await import('../../src/memory/raw-layer.mjs');
const { wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const created = [];
const uid = (s) => { const u = `relcut-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`; created.push(u); return u; };
afterEach(() => { vi.unstubAllEnvs(); embedOn = true; });
afterAll(() => { for (const u of created) wipeUserMemory(u); });

const it_ = (id, s) => ({ id, ...(s === undefined ? {} : { vector_score: s }) });
const ids = (list) => list.map((x) => x.id);

describe('① 规则', () => {
  const cfg = { floor: 0.3, rel: 0.6 };
  it('两条都过才留，次序不变', () => {
    const out = relevanceCutoff([it_('a', 0.9), it_('b', 0.6), it_('c', 0.5), it_('d', 0.35), it_('e', 0.2)], { cfg });
    expect(ids(out)).toEqual(['a', 'b']); // 0.6×0.9 = 0.54 → c 0.5 砍；d 过了绝对下限但不过相对下限
  });
  it('没有余弦的不砍（只被关键词捞到 / 还没向量）', () => {
    const out = relevanceCutoff([it_('a', 0.9), it_('kw'), it_('c', 0.1)], { cfg });
    expect(ids(out)).toEqual(['a', 'kw']);
  });
  it('豁免谓词不砍', () => {
    const out = relevanceCutoff([it_('a', 0.9), it_('exact', 0.1)], { cfg, exempt: (x) => x.id === 'exact' });
    expect(ids(out)).toEqual(['a', 'exact']);
  });
  it('整批没余弦原样；空表原样', () => {
    const list = [it_('x'), it_('y')];
    expect(relevanceCutoff(list, { cfg })).toBe(list);
    expect(relevanceCutoff([], { cfg })).toEqual([]);
  });
  it('第一名都不过绝对下限：整批不给（关键词那几条除外）', () => {
    expect(ids(relevanceCutoff([it_('a', 0.25), it_('b', 0.2)], { cfg }))).toEqual([]);
    expect(ids(relevanceCutoff([it_('a', 0.25), it_('kw')], { cfg }))).toEqual(['kw']);
  });
});

describe('② 配置', () => {
  it('缺省开、off 关；下限跟模型走；env 覆盖', () => {
    expect(relevanceConfig({}, 'qwen3-embedding:0.6b')).toEqual({ on: true, floor: 0.3, rel: 0.6 });
    expect(relevanceConfig({ MEMORY_RELEVANCE_CUTOFF: 'off' }, 'qwen3-embedding:0.6b').on).toBe(false);
    expect(relevanceConfig({}, 'bge-m3').floor).toBe(0.45);
    expect(modelSimFloor('text-embedding-3-small')).toBe(0);
    expect(modelSimFloor(null)).toBe(0);
    expect(relevanceConfig({ MEMORY_RELEVANCE_CUTOFF: 'on', MEMORY_RELEVANCE_SIM_FLOOR: '0.5', MEMORY_RELEVANCE_REL: '0.8' }, 'bge-m3'))
      .toEqual({ on: true, floor: 0.5, rel: 0.8 });
    expect(relevanceConfig({ MEMORY_RELEVANCE_REL: '3' }, null).rel).toBe(1);
    expect(relevanceConfig({ MEMORY_RELEVANCE_SIM_FLOOR: 'abc' }, 'qwen3-embedding:0.6b').floor).toBe(0.3);
  });
});

describe('③ recallEpisodes', () => {
  async function seed(U) {
    const turns = [
      ['My puppy Biscuit loves the beach', 'Cute!'],
      ['We landed in Paris on Friday', 'Welcome to France.'],
      ['The visa line took two hours', 'Tiring.'],
      ['Groceries were expensive this week', 'Hmm.'],
    ];
    for (const [i, [user, assistant]] of turns.entries()) {
      await ingestTurnRaw(U, { conversationId: 'c1', turnId: `c1-t${i}`, userMessageId: `c1-u${i}`, assistantMessageId: `c1-a${i}`, userText: user, assistantText: assistant });
    }
  }
  const opts = { routes: ['raw'], limit: 10 };

  it('off：装满能找到的全部（与此前相同）', async () => {
    const U = uid('off'); await seed(U);
    vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'off');
    const res = await recallEpisodes(U, 'how is the puppy doing', opts);
    expect(res.length).toBe(4);
  });

  it('开着：只留沾边的', async () => {
    const U = uid('on'); await seed(U);
    vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'on');
    vi.stubEnv('MEMORY_RELEVANCE_SIM_FLOOR', '0.5');
    const res = await recallEpisodes(U, 'how is the puppy doing', opts);
    expect(res.length).toBe(1);
    expect(res[0].content_raw).toContain('Biscuit');
  });

  it('cutoff:true 显式开、cutoff:false 显式关', async () => {
    const U = uid('opt'); await seed(U);
    vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'off');
    vi.stubEnv('MEMORY_RELEVANCE_SIM_FLOOR', '0.5');
    expect((await recallEpisodes(U, 'how is the puppy doing', { ...opts, cutoff: true })).length).toBe(1);
    vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'on');
    expect((await recallEpisodes(U, 'how is the puppy doing', { ...opts, cutoff: false })).length).toBe(4);
  });

  it('没有查询向量（嵌入服务不在）：不砍', async () => {
    const U = uid('noemb'); await seed(U);
    vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'on');
    embedOn = false;
    const res = await recallEpisodes(U, 'groceries', opts);
    expect(res.length).toBeGreaterThan(0);
    expect(res[0].content_raw).toContain('Groceries');
  });

  it('什么都不沾边：一条不给', async () => {
    const U = uid('none'); await seed(U);
    vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'on');
    vi.stubEnv('MEMORY_RELEVANCE_SIM_FLOOR', '0.5');
    const res = await recallEpisodes(U, 'what is my favourite colour', opts);
    expect(res).toEqual([]);
  });
});
