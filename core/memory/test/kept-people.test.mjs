// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「对 AI 隐藏」的人，没了人物卡接着不给：新树切片的存法、读记忆、两条路由、给上层的 entities.list。
 * 旧树同样的几条在。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';
import { createApi } from '../api.mjs';
import { Store } from '../src/lib/store.mjs';
import { addEpisode } from '../src/memory/memory-file.service.mjs';
import { keptAfterMerge, keptForOwner } from '../src/memory/kept-people.mjs';

let t; let routes; let api; let n = 0;
beforeAll(async () => { t = await createRealTestHost(); routes = createRoutes(t.host); api = createApi(t.host); });
afterAll(() => { unbindHost(); t?.cleanup(); });

function someone() {
  const id = `kept-u${++n}`;
  const store = Store();
  const lei = store.upsertEntity(id, { entity_type: 'person', name: '李雷', aliases: ['小雷'], ai_excluded: true }).id;
  for (const contentRaw of ['李雷在 Northwind 上班', '和小雷在 Northwind 吃了午饭', 'Northwind 今天停电']) addEpisode(id, { type: 'important_info', contentRaw, writeOrigin: 'manual' });
  const call = async (method, path, params = {}) => {
    let status = 0; let out = '';
    const res = { writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
    await routes.find((r) => r.method === method && r.path === path).handler({ method, headers: {} }, res, { u: new URL('http://local/'), params, user: { id } });
    return [status, JSON.parse(out)];
  };
  return { id, store, lei, call, reads: async () => (await api['reads.search'](id, { query: 'Northwind', limit: 20 })).items.length };
}

describe('没了人物卡，照样不给', () => {
  it('删了卡：还是不给，给上层认人的名单里有他；放开才给', async () => {
    const m = someone();
    m.store.deleteEntity(m.id, m.lei);
    expect(await m.reads()).toBe(1);
    expect(api['entities.list'](m.id)).toEqual([]);
    expect(api['entities.list'](m.id, { type: 'person', kept: true })).toEqual([{ id: m.lei, entity_type: 'person', name: '李雷', aliases: ['小雷'], ai_excluded: true }]);
    expect(await m.call('GET', '/v1/me/hidden-people')).toEqual([200, { items: [{ id: m.lei, name: '李雷' }] }]);
    expect((await m.call('DELETE', '/v1/me/hidden-people/:id', { id: m.lei }))[0]).toBe(200);
    expect((await m.call('DELETE', '/v1/me/hidden-people/:id', { id: m.lei }))[0]).toBe(404);
    expect(await m.reads()).toBe(3);
  });

  it('改成公司、并进别的卡，都跟过去；关掉隐藏就放开', async () => {
    const m = someone();
    m.store.upsertEntity(m.id, { id: m.lei, entity_type: 'org' });
    expect(await m.reads()).toBe(1);
    const boss = m.store.upsertEntity(m.id, { entity_type: 'person', name: '雷哥' }).id;
    const merged = await m.store.mergeEntities(m.id, m.lei, boss);
    expect([merged.ai_excluded, m.store.getEntity(m.id, boss).ai_excluded, await m.reads()]).toEqual([true, true, 1]);
    m.store.upsertEntity(m.id, { id: boss, ai_excluded: false });
    expect([await m.reads(), m.store.listKeptPeople(m.id)]).toEqual([3, []]);
  });
});

describe('规则', () => {
  it('两边都没标的，并完什么都不留；读不出来的名字不留，名单上写 null', () => {
    const a = { id: 'a', entity_type: 'person', name: '甲' };
    const b = { id: 'b', entity_type: 'person', name: '乙' };
    expect(keptAfterMerge({ source: a, target: b, merged: b })).toEqual({ hide: false, row: null });
    expect(keptAfterMerge({ source: { ...a, name: '⟨sealed⟩', ai_excluded: true }, target: b, merged: b })).toEqual({ hide: true, row: null });
    expect(keptForOwner([{ card_id: 'x', name: '⟨sealed⟩', aliases: '⟨sealed⟩' }], [])).toEqual([{ id: 'x', name: null }]);
  });
});
