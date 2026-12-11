// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Ollama 批量嵌入走 /api/embed（evals/memory-bench/ASSESSMENT.md §8.2 P14）。
 *
 * 原文层让嵌入量翻倍，逐条 /api/embeddings 串行是写入侧的瓶颈。钉四件事：
 *   ① 支持时一次请求带一组 input，且记住「支持」；
 *   ② 404（老 Ollama 没这个端点）→ 退回逐条，并记住，下次不再探；
 *   ③ 其余错误 / 形状不对 → 这一次退回逐条，不记；
 *   ④ 空输入不发请求；连不上照常抛（调用方 catch 降级到关键词路）。
 *
 * fetch 是假的，不出网、不依赖本机 Ollama。
 *
 * Run: npx vitest run test/embedding-ollama-batch.test.mjs
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { getEmbeddingProvider, _resetEmbeddingProvider } from '../../src/memory/embedding-providers.mjs';

const KEYS = ['EMBEDDING_PROVIDER', 'EMBEDDING_MODEL', 'EMBEDDING_DIM', 'OLLAMA_BASE_URL'];
afterEach(() => { vi.unstubAllGlobals(); _resetEmbeddingProvider(); });

function provider() {
  for (const k of KEYS) delete process.env[k];
  _resetEmbeddingProvider();
  const p = getEmbeddingProvider();
  expect(p.provider).toBe('ollama');
  return p;
}

function fakeFetch(handler) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ path: new URL(url).pathname, body });
    return handler(new URL(url).pathname, body);
  }));
  return calls;
}
const json = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const vecOf = (t) => [String(t).length, 1];

describe('P14 Ollama embedBatch', () => {
  it('① 支持：一次 /api/embed 带整组 input，记住支持', async () => {
    const p = provider();
    const calls = fakeFetch((path, body) => (path === '/api/embed'
      ? json(200, { embeddings: body.input.map(vecOf) })
      : json(500, {})));
    expect(await p.embedBatch(['a', 'bb', 'ccc'])).toEqual([[1, 1], [2, 1], [3, 1]]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: '/api/embed', body: { model: 'qwen3-embedding:0.6b', input: ['a', 'bb', 'ccc'], keep_alive: -1 } });
    expect(p._batchSupported).toBe(true);
  });

  it('② 404：退回逐条 /api/embeddings，并且下次不再探', async () => {
    const p = provider();
    const calls = fakeFetch((path, body) => (path === '/api/embed'
      ? json(404, { error: 'not found' })
      : json(200, { embedding: vecOf(body.prompt) })));
    expect(await p.embedBatch(['a', 'bb'])).toEqual([[1, 1], [2, 1]]);
    expect(calls.map((c) => c.path)).toEqual(['/api/embed', '/api/embeddings', '/api/embeddings']);
    calls.length = 0;
    expect(await p.embedBatch(['ccc'])).toEqual([[3, 1]]);
    expect(calls.map((c) => c.path)).toEqual(['/api/embeddings']);
  });

  it('③ 别的错误或形状不对：这一次逐条，不记成不支持', async () => {
    const p = provider();
    let embedCalls = 0;
    const calls = fakeFetch((path, body) => {
      if (path === '/api/embed') {
        embedCalls += 1;
        return embedCalls === 1 ? json(500, {}) : json(200, { embeddings: [vecOf('x')] }); // 第二次：条数对不上
      }
      return json(200, { embedding: vecOf(body.prompt) });
    });
    expect(await p.embedBatch(['a'])).toEqual([[1, 1]]);
    expect(p._batchSupported).toBeUndefined();
    expect(await p.embedBatch(['a', 'bb'])).toEqual([[1, 1], [2, 1]]);
    expect(calls.filter((c) => c.path === '/api/embed')).toHaveLength(2);
  });

  it('④ 空输入不发请求；连不上照常抛', async () => {
    const p = provider();
    const calls = fakeFetch(() => { throw new Error('ECONNREFUSED'); });
    expect(await p.embedBatch([])).toEqual([]);
    expect(calls).toHaveLength(0);
    await expect(p.embedBatch(['a'])).rejects.toThrow('ECONNREFUSED');
  });
});
