// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 同一个数只在一处算：
 *   ① 首页、经历页、画像、记忆状态的「几条」是同一个数，旧版本另外数；
 *   ② 「还有 n 条没有向量」数的是记忆，和夜里对账补的是同一份；
 *   ③ 图鉴卡「提及几次」＝卡下面「相关记忆」有几条。
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';
import { _resetEmbeddingProvider } from '../src/memory/embedding-providers.mjs';
import { reconcileUserVectors } from '../src/memory/vector-janitor.mjs';
import { mentionsName, withMentions, episodesOfCard } from '../src/memory/entity-usage.mjs';
import * as Mem from '../src/memory/memory-file.service.mjs';

let t; let routes;
beforeAll(async () => { t = await createRealTestHost(); routes = createRoutes(t.host); });
afterAll(() => { unbindHost(); t?.cleanup(); });

async function call(method, path, userId, body) {
  const u = new URL(path, 'http://local');
  const hit = routes.map((r) => ({ r, m: u.pathname.match(new RegExp(`^${r.path.replace(/:[^/]+/g, '([^/]+)')}$`)) }))
    .filter((x) => x.m && x.r.method === method).sort((a, b) => a.m.length - b.m.length)[0];
  const names = [...hit.r.path.matchAll(/:([^/]+)/g)].map((m) => m[1]);
  const params = Object.fromEntries(names.map((n, i) => [n, hit.m[i + 1]]));
  let out = ''; let status = 0;
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: path, headers: { 'content-type': 'application/json' } });
  const res = { req, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; }, write(x) { out += x; } };
  await hit.r.handler(req, res, { u, params, user: { id: userId, email: `${userId}@example.com` } });
  expect(status).toBe(200);
  return JSON.parse(out);
}
const add = (userId, contentRaw, extra = {}) => Mem.addEpisode(userId, { type: 'important_info', contentRaw, source: 'text', writeOrigin: 'manual', ...extra });

const ENV = ['EMBEDDING_PROVIDER', 'EMBEDDING_BASE_URL', 'EMBEDDING_DIM', 'EMBEDDING_API_KEY'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
function embedder(available) {
  Object.assign(process.env, { EMBEDDING_PROVIDER: 'openai-compatible', EMBEDDING_BASE_URL: 'http://127.0.0.1:9/v1', EMBEDDING_DIM: '8' });
  if (available) process.env.EMBEDDING_API_KEY = 'test-key'; else delete process.env.EMBEDDING_API_KEY;
  _resetEmbeddingProvider();
}
afterEach(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } _resetEmbeddingProvider(); });

describe('一共几条', () => {
  it('首页、经历页、记忆状态写的是同一个数；旧版本另外数', async () => {
    const u = 'counts-same';
    const rows = ['一', '二', '三', '四', '五'].map((x) => add(u, `第${x}件`));
    const old = add(u, '改过一回的'); add(u, '改过以后的');
    Mem.setEpisodeFlag(u, old.id, { status: 'superseded' }, { actor: 'user' });
    Mem.setEpisodeFlag(u, old.id, { ai_excluded: true }, { actor: 'user' });
    Mem.setEpisodeFlag(u, rows[0].id, { ai_excluded: true }, { actor: 'user' });

    const home = (await call('GET', '/v1/me/episodes?limit=3&with_totals=1', u)).totals;
    const list = (await call('GET', '/v1/me/episodes?limit=3&paged=1', u)).totals;
    const { counts } = await call('GET', '/v1/memory/diagnostics', u);
    expect(home).toEqual({ all: 7, current: 6 });
    expect(list).toEqual(home);
    expect(counts.total).toBe(6);
    expect(counts.superseded).toBe(1);
    expect(counts.ai_excluded).toBe(1);                 // 旧版本上的标记不再算进来
  });
});

describe('还有几条没有向量', () => {
  it('数的是记忆，和夜里对账要补的是同一份', async () => {
    embedder(true);
    const u = 'counts-vector';
    const [a, b] = [add(u, '有向量的'), add(u, '维度换过的'), add(u, '没有向量的')];
    Mem.saveEpisodeEmbedding(u, a.id, Array(8).fill(0.1), { dim: 8 });
    Mem.saveEpisodeEmbedding(u, b.id, Array(4).fill(0.1), { dim: 4 });
    const { counts } = await call('GET', '/v1/memory/diagnostics', u);
    expect(counts.embed_backlog).toBe(2);
    expect((await reconcileUserVectors(u, { dryRun: true })).episodesPending).toBe(2);
  });
  it('没配向量模型：夜里也补不了，不说', async () => {
    embedder(false);
    const u = 'counts-no-model';
    add(u, '一条');
    expect((await call('GET', '/v1/memory/diagnostics', u)).counts.embed_backlog).toBe(0);
  });
});

describe('图鉴卡提及几次', () => {
  it('手写的、没连上卡的也算；卡上的数、下面列的、「来自」数的一样；存完卡、改完卡回来的还是这个数', async () => {
    const u = 'counts-card';
    const card = await call('POST', '/v1/me/entities', u, { name: '江屿', entity_type: 'person', aliases: ['小江'], relation: '设计导师' });
    expect(card.interaction_count).toBe(0);
    add(u, '和江屿喝了杯咖啡');
    add(u, '小江说案例里那一段要再立住');
    add(u, '他送了一本书', { entityIds: [card.id] });
    const hidden = add(u, '江屿家里的事'); Mem.setEpisodeFlag(u, hidden.id, { ai_excluded: true }, { actor: 'user' });
    add(u, '和小满吃饭');
    const old = add(u, '江屿的旧说法'); Mem.setEpisodeFlag(u, old.id, { status: 'superseded' }, { actor: 'user' });

    const { items: [row] } = await call('GET', '/v1/me/entities', u);
    const { items } = await call('GET', `/v1/me/entities/${card.id}/episodes?limit=50`, u);
    const usage = await call('GET', `/v1/me/entities/${card.id}/usage`, u);
    expect(row.interaction_count).toBe(4);
    expect(items).toHaveLength(4);
    expect(usage.total).toBe(4);
    expect(usage.sources.manual).toBe(4);
    const saved = await call('PUT', `/v1/me/entities/${card.id}`, u, { note: '看重叙事和评审' });
    expect(saved.interaction_count).toBe(4);
  });

  it('五百条以前的也找得到', async () => {
    const u = 'counts-card-old';
    const card = await call('POST', '/v1/me/entities', u, { name: '沈遥', entity_type: 'person' });
    add(u, '沈遥来工作室报到', { createdAt: '2024-01-01T00:00:00.000Z' });
    for (let i = 0; i < 520; i++) add(u, `第 ${i} 条`, { createdAt: new Date(Date.parse('2024-06-01T00:00:00Z') + i * 1000).toISOString() });
    expect((await call('GET', '/v1/me/entities', u)).items[0].interaction_count).toBe(1);
    expect((await call('GET', `/v1/me/entities/${card.id}/episodes`, u)).items).toHaveLength(1);
  });

  it('怎么算写着这个名字：中文按字，英文按整个词，一个字的不认', () => {
    expect(mentionsName('al')('i also went')).toBe(false);
    expect(mentionsName('al')('lunch with al.')).toBe(true);
    expect(mentionsName('mia')('miami trip')).toBe(false);
    expect(mentionsName('妈妈')('和妈妈打电话')).toBe(true);
    const eps = [{ id: '1', content_raw: '江边跑步' }, { id: '2', content_raw: 'Coffee with Mia' }];
    expect(withMentions([{ id: 'x', name: '江' }, { id: 'y', name: 'Mia' }], eps).map((c) => c.interaction_count)).toEqual([0, 1]);
    expect(episodesOfCard({ id: 'y', name: 'MIA' }, eps).map((e) => e.id)).toEqual(['2']);
  });
});
