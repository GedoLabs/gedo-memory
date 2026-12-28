// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 手动写入记忆的按人限速：
 *   POST /v1/memory/episodes（App「记一句」）与 POST /v1/memory/capture（网页「记一笔」）共用一个桶，按账号，burst 120、每分钟回充 1 个。
 *   Free 的记忆条数 12-22 起不设上限，挡脚本灌库由它管。桶本身的节奏在 core/kernel/test/http/rate-limit.test.mjs。
 * 旧树那一份在。
 * Run: npx vitest run test/memory-write-rate.test.mjs
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';
import { getMemoryStore } from '../src/memory/store/index.mjs';
import { memoryWriteAllow } from '../src/http/rate-limit.mjs';

const CAP = 120;
let t; let routes;
beforeAll(async () => { t = await createRealTestHost(); routes = createRoutes(t.host); });
afterAll(() => { unbindHost(); t?.cleanup(); });
afterEach(() => { vi.useRealTimers(); });

async function post(routePath, userId, body) {
  const route = routes.find((r) => r.method === 'POST' && r.path === routePath);
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', url: routePath, headers: {} });
  let status = 0; let out = ''; let headers = {};
  const res = { req, writeHead(s, h) { status = s; headers = { ...headers, ...h }; }, setHeader(k, v) { headers[k.toLowerCase()] = v; }, end(x) { out += x ?? ''; }, write(x) { out += x; } };
  await route.handler(req, res, { u: new URL(routePath, 'http://local'), params: {}, user: { id: userId, email: `${userId}@example.com` } });
  return { status, headers, json: out ? JSON.parse(out) : null };
}
const capture = (userId, text) => post('/v1/memory/capture', userId, { type: 'important_info', content_raw: text });
const episode = (userId, text, extra = {}) => post('/v1/memory/episodes', userId, { type: 'important_info', content_raw: text, ...extra });
const count = (userId) => getMemoryStore().countEpisodes(userId, { includeExcluded: true });
/** 直接把桶用到只剩 left 个，不真写上百条。 */
const drain = (userId, left) => { for (let i = 0; i < CAP - left; i++) memoryWriteAllow(userId); };

describe('手动写入按人限速', () => {
  it('两条接口共用一个桶：用完之后两条都回 429，带 retry-after，不落库', async () => {
    const u = 'mw-shared';
    drain(u, 2);
    expect((await capture(u, '周五去东海岸骑车')).status).toBe(200);
    expect((await episode(u, '周六给妈妈打电话')).status).toBe(200);
    for (const r of [await capture(u, '这条该被挡'), await episode(u, '这条也该被挡')]) {
      expect(r.status).toBe(429);
      expect(r.json).toEqual({ error: 'rate_limited' });
      expect(r.headers['retry-after']).toBe('60');
    }
    expect(count(u)).toBe(2);
  });

  it('按账号算：一个人用完，别人照常', async () => {
    drain('mw-a', 0);
    expect((await capture('mw-a', '挡住')).status).toBe(429);
    expect((await capture('mw-b', '不受影响')).status).toBe(200);
  });

  it('过一分钟回充一个', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const u = 'mw-refill';
    drain(u, 0);
    expect((await episode(u, '还没到点')).status).toBe(429);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await episode(u, '到点了')).status).toBe(200);
    expect((await episode(u, '又满了')).status).toBe(429);
  });

  it('同一个 client_request_id 的重放不占名额；被挡的那次不占住幂等键，过会儿能重发成功', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const u = 'mw-idem';
    drain(u, 1);
    const first = await episode(u, '手表记一句', { client_request_id: 'mw-req-0001' });
    expect(first.status).toBe(200);
    const replay = await episode(u, '手表记一句', { client_request_id: 'mw-req-0001' });
    expect(replay.status).toBe(200);
    expect(replay.json.id).toBe(first.json.id);
    expect((await episode(u, '离线攒的下一句', { client_request_id: 'mw-req-0002' })).status).toBe(429);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await episode(u, '离线攒的下一句', { client_request_id: 'mw-req-0002' })).status).toBe(200);
    expect(count(u)).toBe(2);
  });

  it('入参不对的请求不占名额', async () => {
    const u = 'mw-bad';
    drain(u, 1);
    expect((await capture(u, '')).status).toBe(400);
    expect((await episode(u, '')).status).toBe(400);
    expect((await capture(u, '最后一个名额还在')).status).toBe(200);
  });
});
