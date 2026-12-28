// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆列表翻页：
 * 翻到底一条不漏、一条不重；同一时刻写进来的一大批在分页处不漏；游标那一条中途被删也接得上；不带参数回包不变。
 * 旧树那一份在。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Readable } from 'node:stream';
import { encodeEpisodeCursor, decodeEpisodeCursor, pageEpisodes } from '../src/memory/episode-page.mjs';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';
import { createApi } from '../api.mjs';
import * as Mem from '../src/memory/memory-file.service.mjs';

const walk = (list, limit) => {
  const out = []; let cursor = null; let pages = 0;
  for (;;) {
    const p = pageEpisodes(list, { limit, cursor });
    out.push(...p.items); pages += 1;
    if (!p.next_cursor) return { out, pages };
    cursor = decodeEpisodeCursor(p.next_cursor);
  }
};

describe('pageEpisodes（纯函数）', () => {
  const at = (s) => `2026-01-01T00:00:${String(s).padStart(2, '0')}.000Z`;
  const list = Array.from({ length: 25 }, (_, i) => ({ id: `e${i}`, created_at: at(i < 4 ? 40 - i : i < 21 ? 20 : 10) })); // 中间 17 条同一时刻

  it('翻到底：不漏不重、顺序和整份一样；正好整除时最后一页就回 null，不多翻一页', () => {
    for (const limit of [1, 3, 7, 25, 100]) {
      const { out, pages } = walk(list, limit);
      expect(out.map((e) => e.id)).toEqual(list.map((e) => e.id));
      expect(pages).toBe(Math.ceil(list.length / limit));
    }
    expect(pageEpisodes([], { limit: 10 })).toEqual({ items: [], next_cursor: null });
  });

  it('游标那一条被删了：从同一时刻重新给——会重复，但一条不漏', () => {
    const first = pageEpisodes(list, { limit: 10 });
    const last = first.items.at(-1);
    const rest = list.filter((e) => e.id !== last.id);
    const next = pageEpisodes(rest, { limit: 100, cursor: decodeEpisodeCursor(first.next_cursor) });
    const seen = new Set([...first.items, ...next.items].map((e) => e.id));
    expect(rest.every((e) => seen.has(e.id))).toBe(true);
    // 比游标更早的都没了：到底
    expect(pageEpisodes(list.slice(0, 3), { limit: 5, cursor: { at: at(1), id: 'gone' } })).toEqual({ items: [], next_cursor: null });
  });

  it('翻的途中新记了几条：后面的页不受影响', () => {
    const first = pageEpisodes(list, { limit: 10 });
    const grown = [{ id: 'new', created_at: at(59) }, ...list];
    expect(pageEpisodes(grown, { limit: 10, cursor: decodeEpisodeCursor(first.next_cursor) }).items.map((e) => e.id)).toEqual(list.slice(10, 20).map((e) => e.id));
  });

  it('游标能来回；没有时间的也行；认不出的回 null', () => {
    expect(decodeEpisodeCursor(encodeEpisodeCursor({ id: 'x', created_at: at(1) }))).toEqual({ at: at(1), id: 'x' });
    expect(decodeEpisodeCursor(encodeEpisodeCursor({ id: 'x' }))).toEqual({ at: '', id: 'x' });
    const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const bad of ['', 'abc', '%%%', b64({ id: 'x' }), b64(['t']), b64(['t', '']), b64([1, 'x'])]) expect(decodeEpisodeCursor(bad), bad).toBeNull();
  });
});

describe('GET /v1/me/episodes：paged / cursor', () => {
  let t; let routes; let api;
  beforeAll(async () => { t = await createRealTestHost(); routes = createRoutes(t.host); api = createApi(t.host); });
  afterAll(() => { unbindHost(); t?.cleanup(); });
  const call = async (userId, qs = '') => {
    const path = `/v1/me/episodes${qs}`;
    const r = routes.find((x) => x.method === 'GET' && x.path === '/v1/me/episodes');
    let out = ''; let status = 0;
    const req = Object.assign(Readable.from([]), { method: 'GET', url: path, headers: {} });
    const res = { req, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; }, write(x) { out += x; } };
    await r.handler(req, res, { u: new URL(path, 'http://local'), params: {}, user: { id: userId, email: `${userId}@example.com` } });
    return { status, body: JSON.parse(out) };
  };
  const all = async (userId, qs) => {
    const items = []; let next = null; let n = 0;
    do {
      const { status, body } = await call(userId, `?${qs}${next ? `&cursor=${next}` : '&paged=1'}`);
      expect(status).toBe(200);
      items.push(...body.items); next = body.next_cursor; n += 1;
    } while (next);
    return { items, n };
  };

  it('2,500 条翻到最早那一条：三页、不漏不重；每页带的总数对；不带参数的老写法回包不变', async () => {
    const u = 'paging-route';
    // 一半隔开、一半挤在同一时刻（批量导入的样子），跨几个月份文件
    const base = Date.parse('2024-03-01T00:00:00Z');
    for (let i = 0; i < 2500; i += 1) {
      const ms = i < 1250 ? base + i * 6 * 3600e3 : base + 1250 * 6 * 3600e3;
      Mem.addEpisode(u, { type: 'important_info', contentRaw: `第 ${i} 条`, source: 'text', writeOrigin: 'manual', createdAt: new Date(ms).toISOString(), ...(i % 5 === 0 ? { dimensions: ['health'] } : {}) });
    }
    const whole = Mem.listEpisodes(u, { limit: 100000, includeExcluded: true, includeSuperseded: true });
    const got = await all(u, 'limit=1000');
    expect(got.n).toBe(3);
    expect(got.items.map((e) => e.id)).toEqual(whole.map((e) => e.id));
    expect(got.items.at(-1).content_raw).toBe('第 0 条');

    Mem.setEpisodeFlag(u, whole[3].id, { status: 'superseded' }, { actor: 'user' });
    Mem.setEpisodeFlag(u, whole[4].id, { ai_excluded: true }, { actor: 'user' });
    const first = (await call(u, '?limit=1000&paged=1')).body;
    expect(Object.keys(first)).toEqual(['items', 'next_cursor', 'totals']);
    expect(first.totals).toEqual({ all: 2500, current: 2499 });

    // 筛选口径跟着翻页走
    const health = await all(u, 'limit=200&dimension=health');
    expect(health.items).toHaveLength(500);
    expect(health.items.every((e) => e.dimensions.includes('health'))).toBe(true);
    expect((await all(u, 'limit=1000&includeExcluded=false')).items).toHaveLength(2499);

    // 老写法：一个键都不多，还是最近 1,000 条
    const plain = (await call(u, '?limit=5000')).body;
    expect(Object.keys(plain)).toEqual(['items']);
    expect(plain.items.map((e) => e.id)).toEqual(whole.slice(0, 1000).map((e) => e.id));
    expect(Object.keys((await call(u, '?limit=2&paged=true')).body)).toEqual(['items']);
  });

  it('不到一页：next_cursor 是 null；空账号也是；认不出的游标回 400', async () => {
    const u = 'paging-small';
    expect((await call(u, '?paged=1')).body).toEqual({ items: [], next_cursor: null, totals: { all: 0, current: 0 } });
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: '只有一条', writeOrigin: 'test' });
    const one = (await call(u, '?paged=1&limit=1000')).body;
    expect(one.items).toHaveLength(1);
    expect(one.next_cursor).toBeNull();
    expect(await call(u, '?cursor=nope')).toEqual({ status: 400, body: { error: 'bad_cursor' } });
  });
});
