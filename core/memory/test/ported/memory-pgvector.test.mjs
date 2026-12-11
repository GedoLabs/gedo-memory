// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * v2 D-2 真库契约：PgVectorIndex 对着真 pgvector 跑。
 * 只在 STORE_BACKEND=postgres 的整套（CI store-pg job，镜像 pgvector/pgvector:pg16）且 vector 扩展在时启用；
 * 本地无 PG 直接跳过（零依赖）。先跑 db/migrate.mjs --only 2026_09_memory_vectors。
 *
 * 断言：写读往返 / 余弦排序与文件轨一致（同一组向量两边 top-k 相同）/ 维度守卫 / 清单 / 清孤儿 / 清用户 /
 * HybridMemoryStore(pgvector) 端到端 / 删除不留向量（删除路径、删除时还在路上的嵌入、注销、孤儿盘点脚本）。
 *
 * Run: npx vitest run test/ported/memory-pgvector.test.mjs
 *
 * 先 import ../helpers/ported-host.mjs 绑上测试宿主。STORE_BACKEND=postgres 的闸原样留着（本机无 PG 整份跳过）。
 * 孤儿盘点脚本那条标 it.skip：脚本还在旧树 scripts/、data-dir 适配器没有 BACKEND_ROOT。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import '../helpers/ported-host.mjs';
import { searchEpisodesByVector as fileSearch, saveEpisodeEmbeddingsBatch as fileSaveBatch, addEpisode, scoreEpisodesByVector as fileScore } from '../../src/memory/memory-file.service.mjs';

const ON_PG = String(process.env.STORE_BACKEND || '').toLowerCase() === 'postgres';
let ready = false;
import { getEmbeddingProvider } from '../../src/memory/embedding-providers.mjs';

let PgVectorIndex, HybridMemoryStore, getPool, index;

beforeAll(async () => {
  if (!ON_PG) return;
  ({ getPool } = await import('../../src/db/connection.mjs'));
  ({ PgVectorIndex } = await import('../../src/memory/store/PgVectorIndex.mjs'));
  ({ HybridMemoryStore } = await import('../../src/memory/store/HybridMemoryStore.mjs'));
  try {
    const { rows } = await getPool().query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
    const { rows: t } = await getPool().query("SELECT to_regclass('memory_episode_embeddings') AS t");
    ready = rows.length > 0 && !!t[0]?.t;
  } catch { ready = false; }
  if (ready) index = new PgVectorIndex({ getPool });
});

const ACTIVE_MODEL = getEmbeddingProvider().model;
const uid = () => `pgv-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const rnd = (seed) => { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >> 17; x ^= x << 5; x >>>= 0; return x / 0xffffffff - 0.5; }; };
const randVec = (seed) => { const r = rnd(seed); return Array.from({ length: 1024 }, () => r()); };

describe.runIf(ON_PG)('PgVectorIndex（真 pgvector）', () => {
  it('扩展与表就绪（否则本文件其余用例无意义）', () => { expect(ready).toBe(true); });

  it('upsert / listIds / remove / count 往返；维度不符的向量被拒', async () => {
    if (!ready) return;
    const u = uid();
    expect(await index.upsertBatch(u, [
      { episodeId: 'a', vector: randVec(1), meta: { provider: 'test', model: ACTIVE_MODEL, source_hash: 'h' } },
      { episodeId: 'bad', vector: [1, 2, 3] },
    ])).toBe(1);
    expect((await index.listIds(u)).get('a')).toBe(1024);
    expect(await index.count(u)).toBe(1);
    expect(await index.upsert(u, 'a', randVec(2))).toBe(true);   // 覆盖
    expect(await index.remove(u, 'a')).toBe(true);
    expect(await index.count(u)).toBe(0);
  });

  it('换过嵌入模型：旧模型的同维行不进 top-k、不算已嵌（对账会重嵌）；没标记的放行', async () => {
    if (!ready) return;
    const u = uid();
    const v = randVec(7);
    await index.upsertBatch(u, [
      { episodeId: 'cur', vector: v, meta: { provider: 'test', model: ACTIVE_MODEL } },
      { episodeId: 'old', vector: v, meta: { provider: 'test', model: 'bge-m3' } },
      { episodeId: 'untagged', vector: v },
    ]);
    expect((await index.search(u, v, { topK: 10 })).map(r => r.id).sort()).toEqual(['cur', 'untagged']);
    expect([...(await index.listIds(u)).keys()].sort()).toEqual(['cur', 'untagged']);
    await index.upsert(u, 'old', v, { provider: 'test', model: ACTIVE_MODEL });
    expect((await index.search(u, v, { topK: 10 })).map(r => r.id).sort()).toEqual(['cur', 'old', 'untagged']);
  });

  it('top-k 排序与文件轨余弦一致（同一组 60 条随机向量、5 个查询）', async () => {
    if (!ready) return;
    const u = uid();
    const entries = Array.from({ length: 60 }, (_, i) => ({ episodeId: `e${i}`, vector: randVec(100 + i) }));
    // 文件轨需要真实 episode 才能 join：建 60 条并用它们的 id
    const ids = entries.map((e) => addEpisode(u, { type: 'important_info', contentRaw: `ep ${e.episodeId}` }).id);
    const fileEntries = entries.map((e, i) => ({ episodeId: ids[i], vector: e.vector }));
    fileSaveBatch(u, fileEntries);
    await index.upsertBatch(u, fileEntries);
    for (let q = 0; q < 5; q++) {
      const query = randVec(900 + q);
      const a = fileSearch(u, query, { topK: 10 }).map((e) => e.id);
      const b = (await index.search(u, query, { topK: 10 })).map((r) => r.id);
      const overlap = a.filter((id) => b.includes(id)).length / 10;
      expect(overlap).toBeGreaterThanOrEqual(0.9);
      expect(a[0]).toBe(b[0]);
    }
  });

  it('score：给定 id 的余弦与文件轨一致；别人的、没有的、维度不符的不回', async () => {
    if (!ready) return;
    const u = uid(); const other = uid();
    const ids = Array.from({ length: 12 }, (_, i) => addEpisode(u, { type: 'important_info', contentRaw: `s ${i}` }).id);
    const entries = ids.map((id, i) => ({ episodeId: id, vector: randVec(300 + i) }));
    fileSaveBatch(u, entries);
    await index.upsertBatch(u, entries);
    await index.upsert(other, 'theirs', randVec(1));
    const query = randVec(777);
    const want = ids.slice(0, 5);
    const got = await index.score(u, query, [...want, 'theirs', 'no-such']);
    const file = fileScore(u, query, want);
    expect([...got.keys()].sort()).toEqual([...want].sort());
    for (const id of want) expect(got.get(id)).toBeCloseTo(file.get(id), 4);
    expect((await index.score(u, [1, 2, 3], want)).size).toBe(0);
    expect((await index.score(u, query, [])).size).toBe(0);
  });

  it('prune / wipeUser', async () => {
    if (!ready) return;
    const u = uid();
    await index.upsertBatch(u, [{ episodeId: 'k', vector: randVec(7) }, { episodeId: 'gone', vector: randVec(8) }]);
    expect(await index.prune(u, new Set(['k']))).toBe(1);
    expect(await index.count(u)).toBe(1);
    expect(await index.wipeUser(u)).toBe(1);
    expect(await index.count(u)).toBe(0);
  });

  it('HybridMemoryStore(pgvector) 端到端：写 → 搜 → 完整 episode 回来', async () => {
    if (!ready) return;
    const store = new HybridMemoryStore({ index, mode: 'pgvector', mirrorFile: false });
    const u = uid();
    const a = store.addEpisode(u, { type: 'important_info', contentRaw: 'alpha' });
    const b = store.addEpisode(u, { type: 'important_info', contentRaw: 'beta' });
    const va = randVec(11), vb = randVec(12);
    await store.saveEpisodeEmbeddingsBatch(u, [{ episodeId: a.id, vector: va }, { episodeId: b.id, vector: vb }]);
    const hits = await store.searchEpisodesByVector(u, va, { topK: 2 });
    expect(hits[0].id).toBe(a.id);
    expect(hits[0].content_raw).toBe('alpha');
    expect(hits[0].vector_score).toBeGreaterThan(0.99);
    expect((await store.getEpisodesMissingEmbedding(u)).length).toBe(0);
    await store.wipeUserMemory(u);
  });
});

/**
 * 删除不留向量（10-23 生产盘点出 episode 已删、PG 行还在的孤儿）：用户删除走真路径（deleteEpisodeWithHistory
 * → getMemoryStore().removeEpisode），删除那一刻还在路上的嵌入在真库上也不留行，盘点脚本能找出并清掉存量孤儿。
 */
describe.runIf(ON_PG)('删除不留向量（真 pgvector）', () => {
  const META = { provider: 'test', model: ACTIVE_MODEL };
  const waitFor = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await pred()) return true; await new Promise((r) => setTimeout(r, 20)); }
    return pred();
  };
  /** INSERT 卡在闸门上（还没落库）；remove / wipeUser 直通真库——删除那边的 DELETE 先到。 */
  const gated = () => {
    let open;
    const gate = new Promise((r) => { open = r; });
    const idx = Object.create(index);
    idx.upsertBatch = async (...a) => { await gate; return index.upsertBatch(...a); };
    return { idx, open: () => open() };
  };

  it('用户删一条（deleteEpisodeWithHistory，连同它的旧版本）→ 这几行都没了，别人的不动', async () => {
    if (!ready) return;
    const { deleteEpisodeWithHistory } = await import('../../src/memory/capture.mjs');
    const { _setMemoryStore } = await import('../../src/memory/store/index.mjs');
    const store = new HybridMemoryStore({ index, mode: 'pgvector' });
    _setMemoryStore(store);
    try {
      const u = uid();
      const v1 = store.addEpisode(u, { type: 'important_info', contentRaw: 'lives in Beijing' });
      const v2 = store.addEpisode(u, { type: 'important_info', contentRaw: 'lives in Singapore', supersedes: [v1.id] });
      store.setEpisodeFlag(u, v1.id, { status: 'superseded', superseded_by: v2.id });
      const keep = store.addEpisode(u, { type: 'important_info', contentRaw: 'likes tea' });
      await store.saveEpisodeEmbeddingsBatch(u, [v1, v2, keep].map((e, i) => ({ episodeId: e.id, vector: randVec(30 + i), meta: META })));
      expect(await index.count(u)).toBe(3);
      const r = deleteEpisodeWithHistory({ store: { deleteMemoryItem: () => false }, userId: u, episodeId: v2.id });
      expect(r.removed).toBe(true);
      expect(await waitFor(async () => (await index.count(u)) === 1)).toBe(true);
      expect((await index.listRows(u)).map((row) => row.episode_id)).toEqual([keep.id]);
      await store.wipeUserMemory(u);
    } finally {
      _setMemoryStore(null);
    }
  });

  it('INSERT 在路上时删掉 episode（删除那边的 DELETE 先落库）→ 落库后补删，不留行', async () => {
    if (!ready) return;
    const { idx, open } = gated();
    const store = new HybridMemoryStore({ index: idx, mode: 'pgvector' });
    const u = uid();
    const ep = store.addEpisode(u, { type: 'important_info', contentRaw: 'said it, took it back' });
    const saving = store.saveEpisodeEmbedding(u, ep.id, randVec(40), META);
    expect(store.deleteEpisode(u, ep.id)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));   // 级联的 DELETE 先执行完（那时还没有行）
    open();
    expect(await saving).toBe(false);
    expect(await index.count(u)).toBe(0);
  });

  it('注销：wipeUserMemory 等 PG 删完；注销时还在路上的嵌入也不留行', async () => {
    if (!ready) return;
    const { idx, open } = gated();
    const store = new HybridMemoryStore({ index: idx, mode: 'pgvector' });
    const u = uid();
    const a = store.addEpisode(u, { type: 'important_info', contentRaw: 'A' });
    const b = store.addEpisode(u, { type: 'important_info', contentRaw: 'B' });
    await index.upsert(u, a.id, randVec(50), META);   // 早就嵌好的
    const saving = store.saveEpisodeEmbedding(u, b.id, randVec(51), META);   // 还在路上的
    expect(await store.wipeUserMemory(u)).toBe(true);
    expect(await index.count(u)).toBe(0);
    open();
    expect(await saving).toBe(false);
    expect(await index.count(u)).toBe(0);
  });

  it('scripts/prune-orphan-embeddings.mjs：干跑只列不删；--apply 只删孤儿（含换模型前的旧行）', async () => { // 待修（适配器）：脚本还在旧树，src/lib/data-dir.mjs 不导出 BACKEND_ROOT
    if (!ready) return;
    const { spawnSync } = await import('node:child_process');
    const { BACKEND_ROOT } = await import('../../src/lib/data-dir.mjs');
    const u = uid();
    const live = [1, 2, 3].map((i) => addEpisode(u, { type: 'important_info', contentRaw: `live ${i}` }));
    await index.upsertBatch(u, [
      ...live.map((e, i) => ({ episodeId: e.id, vector: randVec(60 + i), meta: META })),
      { episodeId: 'b1028e2e-deleted-long-ago', vector: randVec(70), meta: { provider: 'test', model: 'bge-m3' } },
    ]);
    const run = (...args) => spawnSync(process.execPath, ['scripts/prune-orphan-embeddings.mjs', '--user', u, ...args], {
      cwd: BACKEND_ROOT, env: process.env, encoding: 'utf8', timeout: 30_000,
    });
    const dry = run();
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('b1028e2e-deleted-long-ago');
    expect(dry.stdout).toContain('model=bge-m3');
    expect(dry.stdout).toMatch(/孤儿 1 行/);
    expect(await index.count(u)).toBe(4);   // 干跑没删
    const applied = run('--apply');
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stdout).toContain('已删 1 行');
    expect((await index.listRows(u)).map((r) => r.episode_id).sort()).toEqual(live.map((e) => e.id).sort());
    await index.wipeUser(u);
  });
});
