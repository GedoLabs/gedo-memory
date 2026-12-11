// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 时期删了 / 改了，叫世界把交出去过的那几段重新对一遍（挂点 worlds.retraceReconcile，World 11-29「删除即收拾」）：
 * PATCH / DELETE /v1/memory/periods/:id 成功之后调；新建、没改成（404 / 400）的不调；挂点抛了也不影响回包。
 * 新树这一份经宿主的 config.cloudHooks 拿挂点；旧树那一份在。
 * Run: npx vitest run test/periods-world-hook.test.mjs
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Readable } from 'node:stream';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';

const seen = [];
let fail = false;
let t; let routes;
beforeAll(async () => {
  t = await createRealTestHost({
    config: { cloudHooks: { 'worlds.retraceReconcile': async (uid) => { seen.push(uid); if (fail) throw new Error('world down'); return 1; } } },
  });
  routes = createRoutes(t.host);
});
afterAll(() => { unbindHost(); t?.cleanup(); });

/** 只打时期的三条：列表 / 新建是 /v1/memory/periods，改 / 删是 /v1/memory/periods/:id。 */
async function call(method, id, { body, userId }) {
  const path = id ? `/v1/memory/periods/${id}` : '/v1/memory/periods';
  const route = routes.find((r) => r.method === method && r.path === (id ? '/v1/memory/periods/:id' : '/v1/memory/periods'));
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: path, headers: {} });
  let status = 0; let out = '';
  const res = { req, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; }, write(x) { out += x; } };
  await route.handler(req, res, { u: new URL(path, 'http://local'), params: { id }, user: { id: userId, email: `${userId}@example.com` } });
  return { status, json: out ? JSON.parse(out) : null };
}

describe('时期删 / 改之后叫世界对一遍', () => {
  it('改成了、删成了各叫一次；新建、404、400 不叫', async () => {
    const u = 'per-hook-u1';
    const p = (await call('POST', null, { userId: u, body: { kind: 'residence', label: '在杭州', start: '2016' } })).json;
    expect(p.id).toBeTruthy();
    expect(seen).toEqual([]);

    expect((await call('PATCH', p.id, { userId: u, body: { label: '在杭州这十年' } })).status).toBe(200);
    expect(seen).toEqual([u]);
    expect((await call('PATCH', 'per_nope', { userId: u, body: { label: 'x' } })).status).toBe(404);
    expect((await call('PATCH', p.id, { userId: u, body: { start: '2020', end: '2019' } })).status).toBe(400);
    expect(seen).toEqual([u]);

    expect((await call('DELETE', p.id, { userId: u })).status).toBe(200);
    expect(seen).toEqual([u, u]);
    expect((await call('DELETE', p.id, { userId: u })).status).toBe(404);
    expect(seen).toEqual([u, u]);
  });

  it('挂点抛了不影响回包', async () => {
    const u = 'per-hook-u2';
    const p = (await call('POST', null, { userId: u, body: { kind: 'work', label: '澄工作室', start: '2021' } })).json;
    fail = true;
    try {
      expect((await call('DELETE', p.id, { userId: u })).status).toBe(200);
      await new Promise((r) => setTimeout(r, 0));
    } finally { fail = false; }
    expect(seen.at(-1)).toBe(u);
  });
});
