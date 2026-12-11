// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 12-08 回归第 1 批，外加 POST /v1/memory/episodes 认 note 别名（手表 / 通知的「记一句」）：
 *   F15 POST /v1/memory/capture —— 情节不认的类型回 400（以前回 200，情节那半静默写失败，记忆列表里看不到）；
 *       情节写失败回 500，刚落的旧层条目一并撤掉（不留只在 memoryItems 里、搜得到列表里没有的孤儿）。
 *   F8  POST /v1/memory/capture —— 记忆条数到上限回 402（与 POST /v1/memory/episodes 同一道闸）。
 *   F7  POST /v1/me/collections —— 额度不计系统资料集（对话附件），与 GET 和 archiveUsage 同口径。
 *   F9  PATCH /v1/me/episodes/:id —— impact_score 不是 0–1 之间的数回 400。
 * 旧树那一份在。
 * Run: npx vitest run test/memory-batch-1208.test.mjs
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Readable } from 'node:stream';
import { createRealTestHost } from './helpers/real-host.mjs';
import { createFakePorts } from '../host/fake-ports.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';
import { getMemoryStore } from '../src/memory/store/index.mjs';
import { ensureSystemCollection } from '../src/memory/collection-store.mjs';

const MEMORY_LIMIT = 3;
const quotaError = (resource) => ({ error: 'quota_exceeded', resource, upgrade_tier: 'pro', current_tier: 'free' });

let t; let routes;
beforeAll(async () => {
  const base = createFakePorts();
  const ports = createFakePorts({
    quota: {
      // Free 档只卡这两项：资料集 2 个、记忆条数 MEMORY_LIMIT 条（真档位是 2000，这里压小好测）
      entitlementsForTier: (tier) => ({ ...base.quota.entitlementsForTier(tier), archiveCollectionsLimit: 2, memoryItemsLimit: MEMORY_LIMIT }),
      check: (userId, kind, opts = {}) => (kind === 'memory' && opts.count >= MEMORY_LIMIT ? quotaError('memory_items') : null),
    },
  });
  t = await createRealTestHost({ ports });
  routes = createRoutes(t.host);
});
afterAll(() => { unbindHost(); t?.cleanup(); });

async function call(method, routePath, { path = routePath, params = {}, body, userId }) {
  const route = routes.find((r) => r.method === method && r.path === routePath);
  if (!route) throw new Error(`no route ${method} ${routePath}`);
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: path, headers: {} });
  let status = 0; let out = '';
  const res = { req, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; }, write(x) { out += x; } };
  await route.handler(req, res, { u: new URL(path, 'http://local'), params, user: { id: userId, email: `${userId}@example.com` } });
  return { status, json: out ? JSON.parse(out) : null };
}
const capture = (userId, body) => call('POST', '/v1/memory/capture', { userId, body });
const episodes = async (userId) => (await call('GET', '/v1/me/episodes', { path: '/v1/me/episodes?includeExcluded=true&limit=300', userId })).json.items;
const search = async (userId, q) => (await call('GET', '/v1/memory/search', { path: `/v1/memory/search?q=${encodeURIComponent(q)}`, userId })).json.items;

describe('F15 POST /v1/memory/capture —— 记下的就在记忆列表里，记不下的不回 200', () => {
  it('important_info 记下：回 200，记忆列表里有它', async () => {
    const u = 'mb-f15-ok';
    const r = await capture(u, { type: 'important_info', content_raw: '周五下午去东海岸骑车', tags: [], source: 'text' });
    expect(r.status).toBe(200);
    const epId = r.json?.content_struct?.episode_id;
    expect(epId).toBeTruthy();
    expect((await episodes(u)).map((e) => e.id)).toContain(epId);
  });

  it('情节不认的类型（web 弹窗以前给的四种）回 400 invalid_type，什么都不落', async () => {
    const u = 'mb-f15-bad';
    for (const type of ['observation', 'goal_related', 'reflection', 'general']) {
      const r = await capture(u, { type, content_raw: `今天的${type}：想清楚了换工作的事`, source: 'text' });
      expect(r.status, type).toBe(400);
      expect(r.json.error).toBe('invalid_type');
    }
    expect(await episodes(u)).toEqual([]);
    expect(await search(u, '换工作')).toEqual([]);
  });

  it('情节写失败：回 500 capture_failed，旧层条目一并撤掉（搜不到孤儿）', async () => {
    const u = 'mb-f15-fail';
    const spy = vi.spyOn(getMemoryStore(), 'addEpisode').mockImplementationOnce(() => { throw new Error('disk full'); });
    try {
      const r = await capture(u, { type: 'key_event', content_raw: '拿到了新加坡的 EP', source: 'text' });
      expect(r.status).toBe(500);
      expect(r.json.error).toBe('capture_failed');
    } finally { spy.mockRestore(); }
    expect(await episodes(u)).toEqual([]);
    expect(await search(u, '新加坡')).toEqual([]);
  });
});

describe('POST /v1/memory/episodes —— note 是 important_info 的别名（手表 / 通知上的「记一句」）', () => {
  it('note 收下、存成 important_info、记忆列表里有它', async () => {
    const u = 'mb-note';
    const r = await call('POST', '/v1/memory/episodes', { userId: u, body: { type: 'note', content_raw: '手表上说的一句：明早八点去游泳', source: 'voice' } });
    expect(r.status).toBe(200);
    expect(r.json.type).toBe('important_info');
    const listed = (await episodes(u)).find((e) => e.id === r.json.id);
    expect(listed?.type).toBe('important_info');
  });

  it('只认 note 这一个别名：别的不认的类型照旧 400，什么都不落', async () => {
    const u = 'mb-note-bad';
    for (const type of ['notes', 'Note', 'memo', 'general', 'reflection']) {
      const r = await call('POST', '/v1/memory/episodes', { userId: u, body: { type, content_raw: `乱填的类型 ${type}` } });
      expect(r.status, type).toBe(400);
    }
    expect(await episodes(u)).toEqual([]);
  });

  it('capture 不认 note（它没有发 note 的调用方）', async () => {
    const r = await capture('mb-note-capture', { type: 'note', content_raw: '走 capture 的 note' });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe('invalid_type');
  });
});

describe('F8 POST /v1/memory/capture —— 记忆条数额度', () => {
  it('到上限回 402 memory_items，与 POST /v1/memory/episodes 一样', async () => {
    const u = 'mb-f8';
    for (let i = 0; i < MEMORY_LIMIT; i++) {
      expect((await capture(u, { type: 'important_info', content_raw: `第 ${i + 1} 条：在学游泳` })).status).toBe(200);
    }
    const over = await capture(u, { type: 'important_info', content_raw: '多出来的一条' });
    expect(over.status).toBe(402);
    expect(over.json).toMatchObject({ error: 'quota_exceeded', resource: 'memory_items' });
    const viaEpisodes = await call('POST', '/v1/memory/episodes', { userId: u, body: { type: 'important_info', content_raw: '同一道闸' } });
    expect(viaEpisodes.status).toBe(402);
    expect((await episodes(u)).length).toBe(MEMORY_LIMIT);
  });
});

describe('F7 POST /v1/me/collections —— 系统资料集不占额度', () => {
  it('有了「对话附件」，Free 还能建满 2 个自己的，第 3 个 402', async () => {
    const u = 'mb-f7';
    ensureSystemCollection(u, 'chat_attachments', '对话附件');
    const a = await call('POST', '/v1/me/collections', { userId: u, body: { name: '读书笔记' } });
    expect(a.status).toBe(200);
    const b = await call('POST', '/v1/me/collections', { userId: u, body: { name: '旅行' } });
    expect(b.status).toBe(200);
    const c = await call('POST', '/v1/me/collections', { userId: u, body: { name: '第三个' } });
    expect(c.status).toBe(402);
    expect(c.json).toMatchObject({ error: 'quota_exceeded', resource: 'archive_collections' });
    const list = await call('GET', '/v1/me/collections', { userId: u });
    expect(list.json.quota.collections).toEqual({ used: 2, limit: 2 });
  });
});

describe('F9 PATCH /v1/me/episodes/:id —— impact_score 校验', () => {
  it('不是 0–1 之间的数回 400 bad_impact_score，原值不动；合法值照存', async () => {
    const u = 'mb-f9';
    const epId = (await capture(u, { type: 'important_info', content_raw: '早上喝黑咖啡' })).json.content_struct.episode_id;
    const patch = (body) => call('PATCH', '/v1/me/episodes/:id', { path: `/v1/me/episodes/${epId}`, params: { id: epId }, userId: u, body });
    for (const bad of ['abc', null, '', true, 2, -0.1, '0.2']) {
      const r = await patch({ impact_score: bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.json.error).toBe('bad_impact_score');
    }
    expect((await episodes(u)).find((e) => e.id === epId).impact_score).toBe(0.5);
    const ok = await patch({ impact_score: 0.2 });
    expect(ok.status).toBe(200);
    expect((await episodes(u)).find((e) => e.id === epId).impact_score).toBe(0.2);
    expect((await patch({ impact_score: 1 })).status).toBe(200);
    expect((await patch({ impact_score: 0 })).status).toBe(200);
  });
});
