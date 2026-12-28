// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * v2 D-2 HybridMemoryStore 的契约（假索引，不需要 PG）：
 *   - shadow 模式：读文件、写双份，PG 失败不外溢；
 *   - pgvector 模式：top-k 来自索引、再回文件轨 join 出完整 episode（孤儿 / ai_excluded 被丢掉）；
 *   - removeEpisode / wipeUserMemory 级联到索引；镜像开关生效；
 *   - 删除那一刻还在路上的嵌入不留孤儿（写前 / 写后各对一次文件轨）；
 *   - 工厂按 MEMORY_STORE / MEMORY_VECTOR_SHADOW 选实现，拼错抛错。
 * 真 pgvector 的行为在 test/memory-pgvector.test.mjs（需要 PG + vector 扩展）。
 *
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../src/lib/data-dir.mjs';
import { HybridMemoryStore } from '../../src/memory/store/HybridMemoryStore.mjs';
import { memoryStoreBackendName, memoryVectorShadowEnabled } from '../../src/memory/store/index.mjs';
import * as svc from '../../src/memory/memory-file.service.mjs';

const uid = () => `hyb-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const vec = (a, b, c) => [a, b, c, ...Array(1021).fill(0)];   // 维度凑 1024，与 EMBEDDING_DIM 缺省一致

/** 假索引：内存 Map + 调用记录；search 按余弦排序。 */
function fakeIndex({ failWrites = false } = {}) {
  const rows = new Map();   // `${uid}|${id}` -> vector
  const calls = [];
  const cos = (a, b) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / Math.sqrt(na * nb); };
  return {
    rows, calls, dim: 1024,
    async upsert(u, id, v) { calls.push(['upsert', id]); if (failWrites) throw new Error('pg down'); rows.set(`${u}|${id}`, v); return true; },
    async upsertBatch(u, entries) { calls.push(['upsertBatch', entries.length]); if (failWrites) throw new Error('pg down'); for (const e of entries) rows.set(`${u}|${e.episodeId}`, e.vector); return entries.length; },
    async remove(u, id) { calls.push(['remove', id]); return rows.delete(`${u}|${id}`); },
    async search(u, q, { topK }) {
      calls.push(['search', topK]);
      return [...rows].filter(([k]) => k.startsWith(`${u}|`)).map(([k, v]) => ({ id: k.split('|')[1], vector_score: cos(q, v) }))
        .sort((a, b) => b.vector_score - a.vector_score).slice(0, topK);
    },
    async score(u, q, ids) {
      calls.push(['score', ids.length]);
      if (failWrites) throw new Error('pg down');
      return new Map(ids.filter((id) => rows.has(`${u}|${id}`)).map((id) => [id, cos(q, rows.get(`${u}|${id}`))]));
    },
    async listIds(u) { return new Map([...rows].filter(([k]) => k.startsWith(`${u}|`)).map(([k, v]) => [k.split('|')[1], v.length])); },
    async prune(u, keep) { let n = 0; for (const k of [...rows.keys()]) { if (k.startsWith(`${u}|`) && !keep.has(k.split('|')[1])) { rows.delete(k); n++; } } return n; },
    async wipeUser(u) { let n = 0; for (const k of [...rows.keys()]) if (k.startsWith(`${u}|`)) { rows.delete(k); n++; } return n; },
    async count(u) { return [...rows.keys()].filter((k) => k.startsWith(`${u}|`)).length; },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('HybridMemoryStore（shadow）', () => {
  let idx, store, u;
  beforeEach(() => { idx = fakeIndex(); store = new HybridMemoryStore({ index: idx, mode: 'shadow' }); u = uid(); });

  it('写双份：文件轨与索引都有；读走文件轨（同步返回数组）', async () => {
    const ep = store.addEpisode(u, { type: 'important_info', contentRaw: 'shadow me' });
    expect(store.saveEpisodeEmbedding(u, ep.id, vec(1, 0, 0))).toBe(true);
    await tick();
    expect(idx.rows.size).toBe(1);
    const hits = store.searchEpisodesByVector(u, vec(1, 0, 0), { topK: 5 });
    expect(Array.isArray(hits)).toBe(true);            // 不是 Promise
    expect(hits[0].id).toBe(ep.id);
    expect(svc.listEmbeddedEpisodeIds(u).has(ep.id)).toBe(true);
  });

  it('PG 挂了：文件轨照常返回 true，错误不外溢', async () => {
    const bad = fakeIndex({ failWrites: true });
    const s2 = new HybridMemoryStore({ index: bad, mode: 'shadow', log: { warn() {} } });
    const ep = s2.addEpisode(u, { type: 'important_info', contentRaw: 'x' });
    expect(s2.saveEpisodeEmbedding(u, ep.id, vec(1, 0, 0))).toBe(true);
    await tick();
    expect(s2.searchEpisodesByVector(u, vec(1, 0, 0), { topK: 5 })[0]?.id).toBe(ep.id);
  });
});

describe('HybridMemoryStore（pgvector）', () => {
  let idx, store, u;
  beforeEach(() => { idx = fakeIndex(); store = new HybridMemoryStore({ index: idx, mode: 'pgvector' }); u = uid(); });

  it('top-k 来自索引、回文件轨 join：排序按余弦、带 vector_score、孤儿与 ai_excluded 被丢掉', async () => {
    const a = store.addEpisode(u, { type: 'important_info', contentRaw: 'A' });
    const b = store.addEpisode(u, { type: 'important_info', contentRaw: 'B' });
    const c = store.addEpisode(u, { type: 'important_info', contentRaw: 'C (excluded)' });
    store.setEpisodeFlag(u, c.id, { ai_excluded: true });
    await store.saveEpisodeEmbeddingsBatch(u, [
      { episodeId: a.id, vector: vec(1, 0, 0) }, { episodeId: b.id, vector: vec(0.7, 0.7, 0) }, { episodeId: c.id, vector: vec(0.99, 0.1, 0) },
    ]);
    idx.rows.set(`${u}|orphan-gone`, vec(1, 0, 0));   // 存量孤儿（写入侧已经拦得住，直接塞进索引）
    const hits = await store.searchEpisodesByVector(u, vec(1, 0, 0), { topK: 5 });
    expect(hits.map((h) => h.id)).toEqual([a.id, b.id]);   // orphan 与 excluded 都不在
    expect(hits[0].vector_score).toBeCloseTo(1, 5);
    expect(hits[0].content_raw).toBe('A');                      // 完整 episode
    const incl = await store.searchEpisodesByVector(u, vec(1, 0, 0), { topK: 5, includeExcluded: true });
    expect(incl.map((h) => h.id)).toContain(c.id);
  });

  it('镜像 on：文件轨也写；镜像 off：文件轨不写', async () => {
    const ep = store.addEpisode(u, { type: 'important_info', contentRaw: 'm' });
    await store.saveEpisodeEmbedding(u, ep.id, vec(1, 0, 0));
    expect(svc.listEmbeddedEpisodeIds(u).has(ep.id)).toBe(true);
    const off = new HybridMemoryStore({ index: fakeIndex(), mode: 'pgvector', mirrorFile: false });
    const u2 = uid(); const ep2 = off.addEpisode(u2, { type: 'important_info', contentRaw: 'n' });
    await off.saveEpisodeEmbedding(u2, ep2.id, vec(1, 0, 0));
    expect(svc.listEmbeddedEpisodeIds(u2).has(ep2.id)).toBe(false);
  });

  it('scoreEpisodesByVector 走索引、不读文件镜像（镜像开着也一样）；镜像关着照样有分；索引问不到回空表', async () => {
    for (const mirrorFile of [true, false]) {
      const idx = fakeIndex();
      const st = new HybridMemoryStore({ index: idx, mode: 'pgvector', mirrorFile });
      const uu = uid();
      const a = st.addEpisode(uu, { type: 'important_info', contentRaw: 'a' });
      const b = st.addEpisode(uu, { type: 'important_info', contentRaw: 'b' });
      await st.saveEpisodeEmbedding(uu, a.id, vec(1, 0, 0));
      await st.saveEpisodeEmbedding(uu, b.id, vec(0, 1, 0));
      const { scoreEpisodesByVector } = st;   // 解构调用不丢 this
      const m = await scoreEpisodesByVector(uu, vec(1, 0, 0), [a.id, b.id, 'no-such']);
      expect(m.get(a.id)).toBeCloseTo(1, 6);
      expect(m.get(b.id)).toBeCloseTo(0, 6);
      expect(m.has('no-such')).toBe(false);
      expect(idx.calls.filter((c) => c[0] === 'score')).toEqual([['score', 3]]);
    }
    const down = new HybridMemoryStore({ index: fakeIndex({ failWrites: true }), mode: 'pgvector', mirrorFile: false, log: { warn() {} } });
    const got = await down.scoreEpisodesByVector(uid(), vec(1, 0, 0), ['x']);
    expect(got).toBeInstanceOf(Map);
    expect(got.size).toBe(0);
  });

  it('shadow：scoreEpisodesByVector 仍读文件轨（同步返回 Map），不问索引', async () => {
    const idx = fakeIndex();
    const st = new HybridMemoryStore({ index: idx, mode: 'shadow' });
    const uu = uid();
    const a = st.addEpisode(uu, { type: 'important_info', contentRaw: 'a' });
    st.saveEpisodeEmbedding(uu, a.id, vec(1, 0, 0));
    await tick();
    const m = st.scoreEpisodesByVector(uu, vec(1, 0, 0), [a.id]);
    expect(m).toBeInstanceOf(Map);
    expect(m.get(a.id)).toBeCloseTo(1, 6);
    expect(idx.calls.some((c) => c[0] === 'score')).toBe(false);
  });

  it('getEpisodesMissingEmbedding / listEmbeddedEpisodeIds / pruneOrphanEmbeddings 走索引', async () => {
    const a = store.addEpisode(u, { type: 'important_info', contentRaw: 'A' });
    const b = store.addEpisode(u, { type: 'important_info', contentRaw: 'B' });
    await store.saveEpisodeEmbedding(u, a.id, vec(1, 0, 0));
    expect((await store.getEpisodesMissingEmbedding(u)).map((e) => e.id)).toEqual([b.id]);
    expect((await store.listEmbeddedEpisodeIds(u)).get(a.id)).toBe(1024);
    idx.rows.set(`${u}|ghost`, vec(0, 1, 0));
    expect(await store.pruneOrphanEmbeddings(u, new Set([a.id, b.id]))).toBe(1);
    expect(idx.rows.has(`${u}|ghost`)).toBe(false);
  });

  it('removeEpisode / wipeUserMemory 级联到索引（返回值仍同步）', async () => {
    const a = store.addEpisode(u, { type: 'important_info', contentRaw: 'A' });
    await store.saveEpisodeEmbedding(u, a.id, vec(1, 0, 0));
    expect(store.deleteEpisode(u, a.id)).toBe(true);
    await tick();
    expect(idx.rows.size).toBe(0);
    const b = store.addEpisode(u, { type: 'important_info', contentRaw: 'B' });
    await store.saveEpisodeEmbedding(u, b.id, vec(1, 0, 0));
    store.wipeUserMemory(u);
    await tick();
    expect(await idx.count(u)).toBe(0);
  });

  it('wipeUserMemory 返回 Promise：PG 删完才 resolve，删不掉就 reject（注销路由据此记 residue）', async () => {
    const a = store.addEpisode(u, { type: 'important_info', contentRaw: 'A' });
    await store.saveEpisodeEmbedding(u, a.id, vec(1, 0, 0));
    const p = store.wipeUserMemory(u);
    expect(typeof p?.then).toBe('function');
    expect(await p).toBe(true);
    expect(await idx.count(u)).toBe(0);
    const bad = { ...fakeIndex(), async wipeUser() { throw new Error('pg down'); } };
    const s2 = new HybridMemoryStore({ index: bad, mode: 'pgvector' });
    const u2 = uid();
    s2.addEpisode(u2, { type: 'important_info', contentRaw: 'B' });
    await expect(s2.wipeUserMemory(u2)).rejects.toThrow('pg down');
    expect(svc.listEpisodes(u2)).toEqual([]);   // 文件轨照样删了
  });

  it('解构调用不丢 this（消费方是 const { searchEpisodesByVector } = getMemoryStore()）', async () => {
    const { searchEpisodesByVector, saveEpisodeEmbedding } = store;
    const a = store.addEpisode(u, { type: 'important_info', contentRaw: 'A' });
    await saveEpisodeEmbedding(u, a.id, vec(1, 0, 0));
    expect((await searchEpisodesByVector(u, vec(1, 0, 0), { topK: 1 }))[0].id).toBe(a.id);
  });
});

/**
 * 删除不留向量（10-23 生产盘点出 episode 已删、PG 行还在的孤儿）。删除路径本来就级联，漏的是删除那一刻
 * 还在路上的嵌入：写前已经没了的不写；写后 episode 没了的补删——哪怕删除那边的 DELETE 先于 INSERT 落库。
 */
describe('HybridMemoryStore：删除那一刻还在路上的嵌入', () => {
  /** upsert 卡在闸门上，模拟 INSERT 还没落库；remove / wipeUser 立即执行（删除那边的 DELETE 先到）。 */
  function gatedIndex() {
    const idx = fakeIndex();
    let open;
    const gate = new Promise((r) => { open = r; });
    const realUpsert = idx.upsert.bind(idx);
    const realBatch = idx.upsertBatch.bind(idx);
    idx.upsert = async (...a) => { await gate; return realUpsert(...a); };
    idx.upsertBatch = async (...a) => { await gate; return realBatch(...a); };
    return { idx, open: () => open() };
  }

  for (const mirrorFile of [true, false]) {
    it(`pgvector${mirrorFile ? '+镜像' : ''}：upsert 在路上时删掉 episode → 落库后补删，索引与镜像都不留`, async () => {
      const { idx, open } = gatedIndex();
      const store = new HybridMemoryStore({ index: idx, mode: 'pgvector', mirrorFile });
      const u = uid();
      const ep = store.addEpisode(u, { type: 'important_info', contentRaw: 'say it then take it back' });
      const saving = store.saveEpisodeEmbedding(u, ep.id, vec(1, 0, 0));
      expect(store.deleteEpisode(u, ep.id)).toBe(true);
      await tick();                       // 删除的级联 DELETE 先执行（那时还没有行）
      open();                             // INSERT 这才落库
      expect(await saving).toBe(false);   // 没留下任何东西
      expect(await idx.count(u)).toBe(0);
      expect(svc.listEmbeddedEpisodeIds(u).has(ep.id)).toBe(false);
    });
  }

  it('pgvector：批量补嵌途中删掉其中一条 → 只补删那一条，返回实际留下的条数', async () => {
    const { idx, open } = gatedIndex();
    const store = new HybridMemoryStore({ index: idx, mode: 'pgvector' });
    const u = uid();
    const a = store.addEpisode(u, { type: 'important_info', contentRaw: 'A' });
    const b = store.addEpisode(u, { type: 'important_info', contentRaw: 'B' });
    const saving = store.saveEpisodeEmbeddingsBatch(u, [{ episodeId: a.id, vector: vec(1, 0, 0) }, { episodeId: b.id, vector: vec(0, 1, 0) }]);
    store.deleteEpisode(u, b.id);
    await tick();
    open();
    expect(await saving).toBe(1);
    expect([...(await idx.listIds(u)).keys()]).toEqual([a.id]);
  });

  it('pgvector：注销时还在路上的嵌入 → 不留行，也不把用户的记忆目录重新建出来', async () => {
    const { idx, open } = gatedIndex();
    const store = new HybridMemoryStore({ index: idx, mode: 'pgvector' });
    const u = uid();
    const ep = store.addEpisode(u, { type: 'important_info', contentRaw: 'A' });
    const saving = store.saveEpisodeEmbedding(u, ep.id, vec(1, 0, 0));
    await store.wipeUserMemory(u);
    open();
    expect(await saving).toBe(false);
    expect(await idx.count(u)).toBe(0);
    expect(svc.listMemoryUserIds()).not.toContain(u);
  });

  it('写前已经删掉的：索引不写、文件不写、目录不重建（pgvector 与 shadow 两种）', async () => {
    for (const mode of ['pgvector', 'shadow']) {
      const idx = fakeIndex();
      const store = new HybridMemoryStore({ index: idx, mode });
      const u = uid();
      const ep = store.addEpisode(u, { type: 'important_info', contentRaw: 'gone before the vector came back' });
      await store.wipeUserMemory(u);
      expect(await store.saveEpisodeEmbedding(u, ep.id, vec(1, 0, 0))).toBe(false);
      expect(await store.saveEpisodeEmbeddingsBatch(u, [{ episodeId: ep.id, vector: vec(1, 0, 0) }])).toBe(0);
      await tick();
      expect(idx.calls.filter(([op]) => op.startsWith('upsert'))).toEqual([]);
      expect(svc.listMemoryUserIds()).not.toContain(u);
    }
  });

  it('shadow：upsert 在路上时删掉 → PG 那份也补删', async () => {
    const { idx, open } = gatedIndex();
    const store = new HybridMemoryStore({ index: idx, mode: 'shadow' });
    const u = uid();
    const ep = store.addEpisode(u, { type: 'important_info', contentRaw: 'A' });
    expect(store.saveEpisodeEmbedding(u, ep.id, vec(1, 0, 0))).toBe(true);
    store.deleteEpisode(u, ep.id);
    await tick();
    open();
    await tick();
    expect(await idx.count(u)).toBe(0);
  });
});

describe('existingEpisodeIds（向量写入与孤儿盘点的「在不在」）', () => {
  it('只有硬删了的算不在：退场 / 过期 / 静音的都在；认不出前缀的行整行 parse', () => {
    const u = uid();
    const live = svc.addEpisode(u, { type: 'important_info', contentRaw: 'live' });
    const muted = svc.addEpisode(u, { type: 'important_info', contentRaw: 'muted' });
    const retired = svc.addEpisode(u, { type: 'important_info', contentRaw: 'retired' });
    const expired = svc.addEpisode(u, { type: 'important_info', contentRaw: 'expired' });
    const gone = svc.addEpisode(u, { type: 'important_info', contentRaw: 'gone' });
    svc.setEpisodeFlag(u, muted.id, { ai_excluded: true });
    svc.setEpisodeFlag(u, retired.id, { status: 'superseded', superseded_by: live.id });
    svc.setEpisodeFlag(u, expired.id, { invalid_at: '2000-01-01T00:00:00.000Z' });
    svc.deleteEpisode(u, gone.id);
    // 键序不是 id 打头的行（手改 / 外部工具写的）：前缀取不到 id，退回整行 parse
    const epDir = dataPath('memories', u, 'episodes');
    fs.appendFileSync(path.join(epDir, fs.readdirSync(epDir).find((f) => f.endsWith('.jsonl'))), `${JSON.stringify({ type: 'important_info', id: 'reordered' })}\n`);
    const all = [live, muted, retired, expired, gone].map((e) => e.id);
    expect([...svc.existingEpisodeIds(u, [...all, 'reordered', 'never-existed'])].sort())
      .toEqual([live.id, muted.id, retired.id, expired.id, 'reordered'].sort());
    expect(svc.existingEpisodeIds(uid(), all).size).toBe(0);   // 没有记忆目录
    expect(svc.existingEpisodeIds(u, []).size).toBe(0);
  });
});

describe('工厂开关', () => {
  it('MEMORY_STORE 显式：file / pgvector，拼错抛错；MEMORY_VECTOR_SHADOW=on 才影子', () => {
    expect(memoryStoreBackendName({})).toBe('file');
    expect(memoryStoreBackendName({ MEMORY_STORE: 'PgVector' })).toBe('pgvector');
    expect(() => memoryStoreBackendName({ MEMORY_STORE: 'postgres' })).toThrow(/MEMORY_STORE/);
    expect(memoryVectorShadowEnabled({})).toBe(false);
    expect(memoryVectorShadowEnabled({ MEMORY_VECTOR_SHADOW: 'ON' })).toBe(true);
  });
});

describe('currentEpisodes（对话里「记下了」那一行刷新以后换成现在的样子）', () => {
  it('改正过的顺着取代链走到现在那一版，跨月份的文件也找得到；删掉的不在里面', () => {
    const u = uid();
    const add = (contentRaw, at) => svc.addEpisode(u, { type: 'important_info', contentRaw, ...(at ? { createdAt: at } : {}) });
    const untouched = add('开会尽量排在下午');
    const [v1, v2, v3] = [add('住在静安', '2026-03-02T00:00:00.000Z'), add('住在徐汇', '2026-06-02T00:00:00.000Z'), add('住在新加坡')];
    svc.setEpisodeFlag(u, v1.id, { status: 'superseded', superseded_by: v2.id });
    svc.setEpisodeFlag(u, v2.id, { status: 'superseded', superseded_by: v3.id });
    const muted = add('不让 AI 提起的');
    svc.setEpisodeFlag(u, muted.id, { ai_excluded: true });
    const gone = add('删掉的');
    svc.deleteEpisode(u, gone.id);
    const now = svc.currentEpisodes(u, [untouched.id, v1.id, v2.id, v3.id, muted.id, gone.id, 'never-existed']);
    expect([...now].map(([id, ep]) => [id, ep.id, ep.content_raw]).sort()).toEqual([
      [untouched.id, untouched.id, '开会尽量排在下午'], [v1.id, v3.id, '住在新加坡'], [v2.id, v3.id, '住在新加坡'], [v3.id, v3.id, '住在新加坡'],
      [muted.id, muted.id, '不让 AI 提起的'],
    ].sort());
    expect(svc.currentEpisodes(uid(), [v1.id]).size).toBe(0);   // 没有记忆目录
    expect(svc.currentEpisodes(u, []).size).toBe(0);
    expect(new HybridMemoryStore({ index: fakeIndex(), mode: 'shadow' }).currentEpisodes(u, [v1.id]).get(v1.id).id).toBe(v3.id);
  });

  it('现在那一版删掉了的，旧版也不算数；转圈的链不会卡住', () => {
    const u = uid();
    const add = (contentRaw) => svc.addEpisode(u, { type: 'important_info', contentRaw });
    const [old, latest, a, b] = [add('旧的说法'), add('新的说法'), add('甲'), add('乙')];
    svc.setEpisodeFlag(u, old.id, { status: 'superseded', superseded_by: latest.id });
    svc.deleteEpisode(u, latest.id);
    svc.setEpisodeFlag(u, a.id, { status: 'superseded', superseded_by: b.id });
    svc.setEpisodeFlag(u, b.id, { status: 'superseded', superseded_by: a.id });
    expect([...svc.currentEpisodes(u, [old.id, a.id]).keys()]).toEqual([]);
  });

  it('锁着的时候读出来是占位：说读不了（null），不能把占位当成那句话，也不能说成删掉了', () => {
    const u = uid();
    const [open, sealed] = ['读得到的', '⟨sealed⟩'].map((contentRaw) => svc.addEpisode(u, { type: 'important_info', contentRaw }));
    expect(svc.currentEpisodes(u, [open.id, sealed.id])).toBe(null);
    expect(svc.currentEpisodes(u, [open.id]).size).toBe(1);
  });
});
