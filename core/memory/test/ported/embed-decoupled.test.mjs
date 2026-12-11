// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * T4 提取/嵌入解耦（AI_PLATFORM_MEMORY_INTEROP §11 第 10 项）。
 *
 * 钉死的四件事：
 *   1. **分块落盘即返回**——管线走到终态时块向量还一个都没有，补嵌在带外跑。
 *      这条是解耦本身：把嵌入循环搬回 stageTransform，它立刻红。
 *   2. 熔断——嵌入服务不可达时只打第一批就停，不对剩下的块发注定失败的请求。
 *   3. 没配嵌入 provider 时标 `unavailable` 而**不是** `indexing`：一个永远不会
 *      完成的进度条比不显示更糟。
 *   4. vector-janitor 避开带外通道正拿着的来源——两边都是 chunks.jsonl 整文件
 *      重写，撞上就有一方的成果被静默覆盖。
 *
 * 嵌入 provider 由 env + `_resetEmbeddingProvider()` 换成 openai-compatible，再
 * stub 掉 fetch：不依赖开发机上 Ollama 起没起（那会让这套断言时红时绿）。
 *
 * Run: npx vitest run test/ported/embed-decoupled.test.mjs
 *
 */

import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';

import * as SourceStore from '../../src/memory/source-store.mjs';
import * as CollectionStore from '../../src/memory/collection-store.mjs';
import { _resetEmbeddingProvider } from '../../src/memory/embedding-providers.mjs';
import { runSourceIngest } from '../../src/services/source-pipeline.service.mjs';
import { reconcileUserVectors } from '../../src/memory/vector-janitor.mjs';
import {
  embedSourceChunks, drainEmbedBacklog, enqueueSourceEmbed, isEmbedPending,
} from '../../src/memory/embed-backlog.mjs';

const uid = (s) => `t4-${s}-${process.pid}`;
/** 假向量维度。必须与 EMBEDDING_DIM 一致，否则 needs() 认成"维度陈旧"会无限重嵌。 */
const DIM = 8;

const ENV_KEYS = ['EMBEDDING_PROVIDER', 'EMBEDDING_BASE_URL', 'EMBEDDING_DIM', 'EMBEDDING_API_KEY'];
const ENV_BACKUP = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let embedCalls = 0;

/**
 * @param {{ available?: boolean }} opts available=false → apiKey 空 → isAvailable() false
 */
function useFakeEmbedder({ available = true } = {}) {
  process.env.EMBEDDING_PROVIDER = 'openai-compatible';
  process.env.EMBEDDING_BASE_URL = 'http://127.0.0.1:9/v1';   // 永不连通；fetch 被 stub 掉
  process.env.EMBEDDING_DIM = String(DIM);
  if (available) process.env.EMBEDDING_API_KEY = 'test-key';
  else delete process.env.EMBEDDING_API_KEY;
  _resetEmbeddingProvider();
}

/**
 * @param {{ fail?: boolean, delayMs?: number }} opts
 *   delayMs>0 让每次嵌入落到**宏任务**之后——这是「ingest 返回时向量还没落盘」
 *   那条断言的确定性来源（微任务级的 stub 会和 await 链抢先后）。
 */
function stubEmbedFetch({ fail = false, delayMs = 0 } = {}) {
  embedCalls = 0;
  vi.stubGlobal('fetch', async (url, init) => {
    embedCalls += 1;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (fail) return { ok: false, status: 503, json: async () => ({}) };
    const inputs = [].concat(JSON.parse(init.body).input);
    return { ok: true, json: async () => ({ data: inputs.map(() => ({ embedding: Array(DIM).fill(0.125) })) }) };
  });
}

/** 足够分出多块的正文（chunkDocument 目标 1800 字/块）。 */
function longText(paras = 12) {
  return Array.from({ length: paras }, (_, i) =>
    `# 第 ${i + 1} 节\n\n${`这是第 ${i + 1} 节的正文内容，用来把文档撑到多块。`.repeat(30)}`).join('\n\n');
}

function archiveSource(userId, text = longText()) {
  const col = CollectionStore.createCollection(userId, { name: 'kb' });
  return SourceStore.createSource(userId, {
    type: 'text', title: 'doc', origin: { chars: text.length },
    collection_id: col.id, purposes: { extract: false },
  }, Buffer.from(text, 'utf8'));
}

afterEach(() => { vi.unstubAllGlobals(); });
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (ENV_BACKUP[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_BACKUP[k];
  }
  _resetEmbeddingProvider();
});

describe('T4 提取/嵌入解耦', () => {
  it('管线走到终态时块向量还是空的——补嵌在带外，不在主路径上', async () => {
    useFakeEmbedder();
    stubEmbedFetch({ delayMs: 20 });
    const userId = uid('decouple');
    const src = archiveSource(userId);

    await runSourceIngest({ id: 'job-t4-a', user_id: userId, source_id: src.id }, { isCanceled: () => false });

    // 这一组就是「解耦」本身：档案已经落地可用，向量一个都还没来。
    const mid = SourceStore.getSource(userId, src.id);
    expect(mid.status).toBe('done');
    expect(mid.stats.chunk_count).toBeGreaterThan(1);
    expect(mid.index_state).toBe('indexing');            // 带外通道已接手（≠ pending）
    expect(SourceStore.readChunks(userId, src.id).every((c) => c.embedding === null)).toBe(true);

    // 带外跑完 → 向量齐、索引态 ready、进度对得上
    await drainEmbedBacklog();
    const done = SourceStore.getSource(userId, src.id);
    expect(done.index_state).toBe('ready');
    expect(done.progress.embedded).toBe(done.stats.chunk_count);
    const chunks = SourceStore.readChunks(userId, src.id);
    expect(chunks.every((c) => Array.isArray(c.embedding) && c.embedding.length === DIM)).toBe(true);
    expect(embedCalls).toBe(chunks.length);
  });

  it('补嵌幂等：跑第二遍无事可做，不重复调嵌入', async () => {
    useFakeEmbedder();
    stubEmbedFetch();
    const userId = uid('idem');
    const src = archiveSource(userId, longText(4));
    await runSourceIngest({ id: 'job-t4-b', user_id: userId, source_id: src.id }, { isCanceled: () => false });
    await drainEmbedBacklog();

    const first = embedCalls;
    expect(first).toBeGreaterThan(0);
    const again = await embedSourceChunks(userId, src.id);
    expect(again.embedded).toBe(0);
    expect(again.state).toBe('ready');
    expect(embedCalls).toBe(first);
  });

  it('嵌入服务不可达：一整批颗粒无收即熔断，剩下的块不再白打', async () => {
    useFakeEmbedder();
    stubEmbedFetch({ fail: true });
    const userId = uid('breaker');
    const src = archiveSource(userId, longText(12));
    SourceStore.saveChunks(userId, src.id, Array.from({ length: 12 }, (_, i) => ({
      i, text: `第 ${i} 块的内容`, embedding: null,
    })));

    const r = await embedSourceChunks(userId, src.id);
    expect(r.unreachable).toBe(true);
    expect(r.embedded).toBe(0);
    expect(r.pending).toBe(12);
    // 熔断的证据：12 块只打了第一批（并发 4），不是 12 次注定失败的请求
    expect(embedCalls).toBeLessThanOrEqual(4);
    expect(SourceStore.getSource(userId, src.id).index_state).toBe('partial');
  });

  it('没配嵌入 provider → unavailable，绝不标「索引中」', async () => {
    useFakeEmbedder({ available: false });
    stubEmbedFetch();
    const userId = uid('noembed');
    const src = archiveSource(userId, longText(3));
    SourceStore.saveChunks(userId, src.id, [{ i: 0, text: '一段正文', embedding: null }]);

    const r = await embedSourceChunks(userId, src.id);
    expect(r.state).toBe('unavailable');
    expect(SourceStore.getSource(userId, src.id).index_state).toBe('unavailable');
    expect(embedCalls).toBe(0);   // 连试都不该试
  });

  it('vector-janitor 避开带外通道正拿着的来源（避免整文件重写互相覆盖）', async () => {
    useFakeEmbedder();
    stubEmbedFetch({ delayMs: 30 });
    const userId = uid('janitor');
    const src = archiveSource(userId, longText(4));
    SourceStore.saveChunks(userId, src.id, Array.from({ length: 6 }, (_, i) => ({
      i, text: `第 ${i} 块`, embedding: null,
    })));
    SourceStore.updateSource(userId, src.id, { status: 'done', index_state: 'pending' });

    enqueueSourceEmbed(userId, src.id);
    expect(isEmbedPending(userId, src.id)).toBe(true);

    // 不 await 补嵌就让 janitor 跑：它的来源筛选是同步段，此刻必须看见"有人拿着"。
    const r = await reconcileUserVectors(userId, { budget: 100 });
    expect(r.chunksEmbedded).toBe(0);   // 摘掉 isEmbedPending 守卫 → 变 6，红

    // 而块最终确实补上了——只是由正确的一方补的
    await drainEmbedBacklog();
    expect(SourceStore.readChunks(userId, src.id).every((c) => c.embedding?.length === DIM)).toBe(true);
    expect(SourceStore.getSource(userId, src.id).index_state).toBe('ready');
  });
});
