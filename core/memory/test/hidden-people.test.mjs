// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 标了「不让 AI 提起」的人，画像的几张名单里也不给模型：
 *   ① 整条链：要交给模型的那一份、每一轮带进去的画像、夜里重写、收下待确认的变更（用例在 ./hidden-people-cases.mjs，两棵树跑同一份）；
 *   ② 规则自己的细处（只有一份：src/memory/hidden-people.mjs）。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';

// 这份不测向量：钉成没配置，别去连本机的 Ollama
process.env.EMBEDDING_PROVIDER = 'openai-compatible';
delete process.env.EMBEDDING_API_KEY;

const model = vi.hoisted(() => ({ on: false, calls: [], reply: () => ({}) }));
vi.mock('../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => model.on,
    runTask: async (taskId, messages) => {
      model.calls.push({ taskId, text: messages.map((m) => m.content).join('\n') });
      const json = await model.reply(taskId);
      return { json, content: JSON.stringify(json) };
    },
  }),
}));

const { Store, ported } = await import('./helpers/ported-host.mjs');
const { createRoutes } = await import('../routes.mjs');
const { hiddenPeopleCases } = await import('./hidden-people-cases.mjs');
const Mem = await import('../src/memory/memory-file.service.mjs');
const { hiddenPeople, hiddenPeriod, keepHidden, keepHiddenPeople, withoutHiddenPeople } = await import('../src/memory/hidden-people.mjs');

const store = Store();
const routes = createRoutes(ported.host);
const users = [];
afterAll(() => { for (const id of users) Mem.wipeUserMemory(id); });

async function call(userId, method, path, { query = '', body = null } = {}) {
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, url: `${path}${query}`, headers: {} });
  let status = 0; let out = '';
  const res = { req, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
  await routes.find((r) => r.method === method && r.path === path).handler(req, res, { u: new URL(req.url, 'http://local'), params: {}, user: { id: userId } });
  return { status, body: JSON.parse(out) };
}

hiddenPeopleCases({
  store, Mem, model, call,
  Context: await import('../src/memory/context-builder.mjs'),
  Consolidation: await import('../src/memory/consolidation.service.mjs'),
  Capture: await import('../src/memory/capture.mjs'),
  Asks: await import('../src/memory/asks.service.mjs'),
  user() {
    const u = store.createUser({ email: `hidden-${randomUUID().slice(0, 8)}@example.com` });
    store.updateSettings(u.id, { language: 'zh' });
    users.push(u.id);
    return u.id;
  },
});

// ── ② 规则自己的细处 ──────────────────────────────────────────────────────────

const CARDS = [
  { id: 'e1', name: ' Ann Lee ', aliases: ['Annie', ''], ai_excluded: true },
  { id: 'e2', name: 'Ben', aliases: null },
  { id: 'e3', name: null, ai_excluded: true },
];
const hidden = hiddenPeople(CARDS);

describe('哪几位要藏', () => {
  it('连着卡的、同名的、别名对得上的；大小写和两头的空格不算数', () => {
    for (const p of [{ entity_id: 'e1', name: '谁都行' }, { name: 'ann lee' }, { name: ' ANNIE' }, 'Annie']) expect(hidden(p), JSON.stringify(p)).toBe(true);
    for (const p of [{ name: 'Ben' }, { name: 'Ann' }, { name: '' }, { name: null }, {}, '', null, undefined, { entity_id: 'e2' }, { entity_id: null }]) expect(hidden(p), JSON.stringify(p)).toBe(false);
  });

  it('日子：伴侣、同住看写着的名字，别的种类写着同一个词不算；连着他的卡，哪一种都算', () => {
    const off = hiddenPeriod(hidden);
    expect([{ kind: 'partner', label: 'Annie' }, { kind: 'cohabit', label: 'ann lee' }, { kind: 'cohabit', label: '室友', entity_ids: ['e2', 'e1'] }].map(off)).toEqual([true, true, true]);
    expect([{ kind: 'residence', label: 'Annie' }, { kind: 'partner', label: 'Ben', entity_ids: ['e2'] }, { kind: 'partner', label: null }].map(off)).toEqual([false, false, false]);
  });
});

describe('放回去', () => {
  const list = (...names) => names.map((name) => ({ name }));
  it('看不见的留在原来的位置；说到了的照说的写，不会有两份；没说到的看得见的去掉', () => {
    const had = [{ name: 'Annie', relation: 'ex' }, ...list('Ben', 'Cat')];
    expect(keepHidden(had, list('Cat', 'Dan'), hidden).map((p) => p.name)).toEqual(['Annie', 'Cat', 'Dan']);
    expect(keepHidden(had, [{ name: 'annie', relation: 'friend' }], hidden)).toEqual([{ name: 'annie', relation: 'friend' }]);
    expect(keepHidden(had, [], hidden)).toEqual([had[0]]);
    expect(keepHidden([], list('Ben'), hidden)).toEqual(list('Ben'));
  });

  it('「家里有谁」「兄弟姐妹」写空是清空，只清看得见的；别的名单写空是没说到，原样交下去', () => {
    const profile = { core_identity: { basics: { family: list('Annie', 'Ben'), siblings: list('Ben') }, key_relationships: list('Annie', 'Ben') } };
    const patch = (value) => ({ core_identity: { basics: { family: value, siblings: value }, key_relationships: value } });
    for (const empty of [null, '', 0]) {
      expect(keepHiddenPeople(patch(empty), profile, hidden)).toEqual({ core_identity: { basics: { family: list('Annie'), siblings: empty }, key_relationships: empty } });
    }
  });
});

describe('一位都没藏：给进去什么，原样还回来', () => {
  it('是原来那个对象；没有画像、名单不是名单，也不出错', () => {
    const profile = { core_identity: { basics: { family: [{ name: 'Ben' }] }, key_relationships: ['Ben'] }, semantic_memory: { life: { periods: [{ kind: 'partner', label: 'Ben' }] } } };
    expect(withoutHiddenPeople(profile, hidden)).toBe(profile);
    expect(keepHiddenPeople(profile, profile, hidden)).toBe(profile);
    for (const odd of [undefined, null, {}, { core_identity: null }, { core_identity: { basics: 'x', key_relationships: 'Annie' }, semantic_memory: { relationship_map: {}, life: { periods: null } } }]) {
      expect(withoutHiddenPeople(odd, hidden)).toBe(odd);
      expect(keepHiddenPeople(odd, { core_identity: { basics: null } }, hidden)).toBe(odd);
    }
  });

  it('藏了的不动原件', () => {
    const profile = { core_identity: { key_relationships: [{ name: 'Annie' }, { name: 'Ben' }], name: 'A' }, semantic_memory: { relationship_map: [{ name: 'Ben' }] } };
    const copy = structuredClone(profile);
    const out = withoutHiddenPeople(profile, hidden);
    expect(out).toEqual({ core_identity: { key_relationships: [{ name: 'Ben' }], name: 'A' }, semantic_memory: { relationship_map: [{ name: 'Ben' }] } });
    expect(out.semantic_memory).toBe(profile.semantic_memory);
    expect(profile).toEqual(copy);
  });
});
