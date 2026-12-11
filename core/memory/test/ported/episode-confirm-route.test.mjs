// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆页「未确认」筛选里的「转正」（记忆模块优化方案 2026-10 §4.3，拍板第 8 条；POST /v1/me/episodes/:id/confirm）。
 *
 * 钉：分级保留的未确认件（有 inbox:false 候选）→ 走收件箱同一条 approve，权威升到「我确认的」、冷藏回活跃层、
 * 候选 confirmed、不多写一条碎片；没有候选的旧 provisional → 直接标「我确认的」；已经确认的 → 200 already；
 * 别人的 / 不存在的 → 404；近况层过了 cold_at 读作冷藏的，转正后回活跃层、cold_at 撤掉（10-22「到期转冷藏」）。
 *
 * Run: npx vitest run test/ported/episode-confirm-route.test.mjs
 */
/*
 * （建账号、设置落在假端口种子上）。其余见文件内各处标注。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';

vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedTextBatch: async (t) => t.map(() => null), embedQuery: async () => null, embedEpisode: async () => false };
});

const { Store, ported } = await import('../helpers/ported-host.mjs');
const { captureMemory } = await import('../../src/memory/capture.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');
// 旧 domains/me/routes.mjs 里归记忆的那 29 条在新树是 routes/me.mjs；经包的 createRoutes(host) 取整表（RouteContext 由宿主拼）
const { createRoutes } = await import('../../routes.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `epconf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  users.push(u);
  return u;
}
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

const routes = createRoutes(ported.host);
const confirmRoute = routes.find((r) => r.method === 'POST' && r.path === '/v1/me/episodes/:id/confirm');
async function confirm(u, id) {
  // 真的 sendJson 写的是 Node 的响应对象：接住 writeHead / end，摊成旧测试读的 { status, body }
  let status = 0; let out = '';
  const res = { req: { headers: {} }, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
  await confirmRoute.handler({ headers: {}, method: 'POST' }, res, { params: { id }, user: u, u: new URL('http://local/v1/me/episodes/x/confirm') });
  return { status, body: out ? JSON.parse(out) : null };
}
const ep = (u, id) => Mem.listEpisodes(u.id, { limit: 1000, includeExcluded: true, includeSuperseded: true }).find((e) => e.id === id);

describe('POST /v1/me/episodes/:id/confirm', () => {
  it('分级保留的冷藏件：权威「我确认的」、回活跃层、候选 confirmed、不多一条碎片', async () => {
    const u = freshUser();
    const { episode } = captureMemory({
      store, userId: u.id, type: 'important_info', contentRaw: '同事说周五可能有促销', source: 'auto_extract',
      writeOrigin: 'chat_provisional', status: 'provisional', tier: 'cold', salience: 0.2, embed: false,
    });
    const cap = store.createCapture(u.id, {
      kind: 'memory', status: 'provisional', payload: { type: 'important_info', content: episode.content_raw },
      episode_id: episode.id, confidence: 0.4, tier: 'cold', inbox: false, route_reason: 'low_confidence',
    });
    const before = Mem.listEpisodes(u.id, { limit: 1000, includeExcluded: true }).length;
    const res = await confirm(u, episode.id);
    expect(res.status).toBe(200);
    expect(ep(u, episode.id)).toMatchObject({ status: 'active', authority: 'user_confirmed', tier: 'active' });
    expect(store.getCapture(u.id, cap.id).status).toBe('confirmed');
    expect(Mem.listEpisodes(u.id, { limit: 1000, includeExcluded: true })).toHaveLength(before);
  });

  it('近况层过了 cold_at（读作冷藏）→ 转正后回活跃层，cold_at 撤掉、不会再转冷', async () => {
    const u = freshUser();
    const { episode } = captureMemory({
      store, userId: u.id, type: 'important_info', contentRaw: '后天晚上飞多伦多', source: 'auto_extract',
      writeOrigin: 'chat_provisional', status: 'provisional', tier: 'active', decayClass: 'week',
      coldAt: new Date(Date.now() - 86_400_000).toISOString(), embed: false,
    });
    store.createCapture(u.id, {
      kind: 'memory', status: 'provisional', payload: { type: 'important_info', content: episode.content_raw },
      episode_id: episode.id, confidence: 0.8, tier: 'active', inbox: false, route_reason: 'state',
    });
    expect(ep(u, episode.id)).toMatchObject({ status: 'provisional', tier: 'cold' });
    expect((await confirm(u, episode.id)).status).toBe(200);
    const after = ep(u, episode.id);
    expect(after).toMatchObject({ status: 'active', authority: 'user_confirmed', tier: 'active' });
    expect(after.cold_at).toBeUndefined();
  });

  it('没有候选的旧 provisional → 直接标「我确认的」；已经确认的 → already；不存在 → 404', async () => {
    const u = freshUser();
    const { episode } = captureMemory({
      store, userId: u.id, type: 'important_info', contentRaw: '我有两个孩子', source: 'import',
      writeOrigin: 'chat_provisional', status: 'provisional', embed: false,
    });
    expect((await confirm(u, episode.id)).status).toBe(200);
    expect(ep(u, episode.id)).toMatchObject({ status: 'active', authority: 'user_confirmed' });
    expect(ep(u, episode.id).tier).toBeUndefined();
    const again = await confirm(u, episode.id);
    expect(again).toMatchObject({ status: 200, body: { already: true } });
    expect((await confirm(u, 'nope')).status).toBe(404);
    const other = freshUser();
    expect((await confirm(other, episode.id)).status).toBe(404);
  });
});
