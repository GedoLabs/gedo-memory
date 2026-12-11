// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 检索链调记忆存储时带着 `this`。
 *
 * HybridMemoryStore（MEMORY_STORE=pgvector）的 searchEpisodesByVector 要用 this.mode / this._searchPg。
 * 把方法从实例上解构下来再调，this 就丢了，调用一抛，向量路被 catch 静默吞掉，只剩关键词——
 * 换到 pgvector 的那一天，语义召回会无声无息地消失。这里用一个依赖 this 的假存储钉住。
 *
 * Run: npx vitest run test/ported/recall-store-binding.test.mjs
 *
 */
import { describe, it, expect, vi } from 'vitest';

class ThisBoundStore {
  constructor() {
    this.episodes = [
      { id: 'kw', content_raw: '关键词命中的那条', created_at: '2026-10-01T00:00:00Z' },
      { id: 'vec', content_raw: '只有向量找得到的那条', created_at: '2026-10-01T00:00:00Z' },
    ];
  }
  searchEpisodes(_userId, query) { return this.episodes.filter((e) => e.content_raw.includes(query)); }
  async searchEpisodesByVector() { return [{ ...this.episodes[1], vector_score: 0.9 }]; }
  listEpisodes() { return this.episodes; }
}

vi.mock('../../src/memory/store/index.mjs', () => {
  const inst = new ThisBoundStore();
  return { getMemoryStore: () => inst };
});
vi.mock('../../src/memory/embedding.mjs', () => ({ embedQuery: async () => [0.1, 0.2, 0.3] }));
vi.mock('../../src/memory/context-builder.mjs', () => ({ isMemoryPaused: () => false }));

const { recallEpisodes } = await import('../../src/memory/recall.mjs');

describe('recallEpisodes', () => {
  it('依赖 this 的存储：向量路照样有结果', async () => {
    const ids = (await recallEpisodes('u1', '关键词', { limit: 5 })).map((e) => e.id);
    expect(ids).toContain('kw');
    expect(ids).toContain('vec');
  });
});
