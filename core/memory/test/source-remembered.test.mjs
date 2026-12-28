// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 资料清单上每份「记住的最要紧一句」（12-25，1.0 界面第 3 批；图 88）：几条怎么数、哪一句最要紧，从记下到清单接口走一遍。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

process.env.EMBEDDING_PROVIDER = 'openai-compatible';
delete process.env.EMBEDDING_API_KEY;

const { Store, ported } = await import('./helpers/ported-host.mjs');
const { rememberedBySource } = await import('../src/memory/source-remembered.mjs');
const SourceStore = await import('../src/memory/source-store.mjs');
const { addEpisode, setEpisodeFlag, deleteEpisode, wipeUserMemory } = await import('../src/memory/memory-file.service.mjs');
const { applySupersede } = await import('../src/memory/supersede.mjs');
const { createRoutes } = await import('../routes.mjs');
const { createRouteContextFor } = await import('../routes/context.mjs');
const { createRoutes: memoryRoutes } = await import('../src/domains/memory/routes.mjs');

describe('归一遍', () => {
  const ep = (o) => ({ source_id: 's1', status: 'active', impact_score: 0.5, created_at: '2026-12-20T00:00:00Z', ...o });
  const of = (...list) => Object.fromEntries(rememberedBySource(list));

  it('重要的在前，一样重要取新的；只取第一句', () => {
    expect(of(
      ep({ content_raw: '新的，不要紧', impact_score: 0.3, created_at: '2026-12-24T00:00:00Z' }),
      ep({ content_raw: '要紧，旧的', impact_score: 0.9 }),
      ep({ content_raw: '要紧，新的。后面还有一句。', impact_score: 0.9, created_at: '2026-12-22T00:00:00Z' }),
    )).toEqual({ s1: { count: 3, text: '要紧，新的。' } });
    // 没有这一格的老条目按中间算
    expect(of(ep({ content_raw: '低的', impact_score: 0.3 }), ep({ content_raw: '没写', impact_score: undefined })).s1.text).toBe('没写');
    const long = of(ep({ content_raw: '字'.repeat(200) })).s1.text;
    expect([...long]).toHaveLength(81);
  });

  it('被新的说法换掉的不算；过期的、不让 AI 提起的算；不是从资料来的不碰', () => {
    expect(of(
      ep({ content_raw: '旧说法', impact_score: 1, status: 'superseded' }), ep({ content_raw: '新说法' }),
      ep({ source_id: 's2', content_raw: '过期了', status: 'expired' }), ep({ source_id: 's2', content_raw: '不提', ai_excluded: true, impact_score: 0.2 }),
      ep({ source_id: 's3', content_raw: '只剩旧的', status: 'superseded' }), ep({ source_id: null, content_raw: '对话里说的' }),
    )).toEqual({ s1: { count: 1, text: '新说法' }, s2: { count: 2, text: '过期了' } });
    expect(of()).toEqual({});
  });
});

describe('GET /v1/memory/sources', () => {
  const store = Store();
  const routes = createRoutes(ported.host);
  const users = [];
  const U = () => { const u = store.createUser({ email: `remembered-${randomUUID().slice(0, 8)}@example.com` }); users.push(u.id); return u.id; };
  afterAll(() => { for (const id of users) wipeUserMemory(id); });
  const get = async (userId, path, table = routes) => {
    let status = 0; let out = '';
    const res = { req: { headers: {} }, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
    const u = new URL(path, 'http://local');
    await table.find((r) => r.method === 'GET' && r.path === u.pathname).handler({ method: 'GET', url: path, headers: {} }, res, { u, params: {}, user: { id: userId } });
    expect(status).toBe(200);
    return JSON.parse(out);
  };
  const rowOf = async (userId, id) => (await get(userId, '/v1/memory/sources')).sources.find((s) => s.id === id);

  it('记住过的那几份多一格，数和经历页按这份资料数的一样；没记住的、忘掉的没有这一格', async () => {
    const [u, other] = [U(), U()];
    const source = (userId, title) => SourceStore.createSource(userId, { type: 'text', title }).id;
    const [lease, empty, theirs] = [source(u, '租房合同'), source(u, '还没提取'), source(other, '别人的')];
    const add = (userId, sourceId, contentRaw, impactScore) => addEpisode(userId, { type: 'important_info', contentRaw, sourceId, impactScore });
    const first = add(u, lease, '押金四千。退租后七日内退还。', 0.8);
    const old = add(u, lease, '房租三千', 0.9);
    const now = add(u, lease, '房租涨到三千二', 0.6);
    applySupersede(u, { newEpisodeId: now.id, targetIds: [old.id] });
    setEpisodeFlag(u, now.id, { ai_excluded: true }, { actor: 'user' });
    add(other, theirs, '别人记住的', 1);

    expect((await rowOf(u, lease)).remembered).toEqual({ count: 2, text: '押金四千。' });
    expect((await get(u, `/v1/me/episodes?source_id=${lease}&with_totals=1`)).totals.current).toBe(2);
    expect(await rowOf(u, empty)).not.toHaveProperty('remembered');
    expect(JSON.stringify(await get(u, '/v1/memory/sources'))).not.toContain('别人');

    deleteEpisode(u, first.id); deleteEpisode(u, now.id);
    expect(await rowOf(u, lease)).not.toHaveProperty('remembered');
  });

  it('几份资料也只读一遍记忆；一份资料都没有的不读', async () => {
    const ctx = createRouteContextFor(ported.host);
    let reads = 0;
    const counted = { ...ctx.MemoryFileService, listEpisodes: (...a) => { reads += 1; return ctx.MemoryFileService.listEpisodes(...a); } };
    const table = memoryRoutes({ ...ctx, MemoryFileService: counted });
    const u = U();
    expect((await get(u, '/v1/memory/sources', table)).sources).toEqual([]);
    expect(reads).toBe(0);
    for (const title of ['一', '二', '三']) {
      addEpisode(u, { type: 'important_info', contentRaw: `${title}里的事`, sourceId: SourceStore.createSource(u, { type: 'text', title }).id });
    }
    expect((await get(u, '/v1/memory/sources', table)).sources.map((s) => s.remembered.text).sort()).toEqual(['一里的事', '三里的事', '二里的事']);
    expect(reads).toBe(1);
  });
});
