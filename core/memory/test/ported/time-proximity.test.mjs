// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 问句锚定的时间邻近（MEMPALACE_COMPARISON_2026-10 §4 第 4 条，time-intent.mjs + recall.mjs，MEMORY_TIME_PROXIMITY）。
 *
 * 钉这些：
 *   ① 开着时多认的相对说法（三语）：星期几、周末、上上周、大前天、おととい / きのう、英文七到十二与 a couple of、
 *      几天前 / 几周前、半个月前、今天——锚点是「现在」（评测回放把钟拨到提问那天）；
 *   ② 关着（缺省）时解析与此前逐字一样：这批说法要么认不出、要么照旧当整周（「上周二」→ 上周）；
 *   ③ recallEpisodes：开着时问句里的时间改了 β——落在那段里的原文（那一轮的时间）/ 碎片（按发生时间）/ 记录（按日期字段）往前排；
 *      多一条时间路把只靠时间沾边的碎片捞进来；关着时这些都不发生。
 *
 * 钟拨到 2026-10-21（周三）。
 *
 * Run: npx vitest run test/ported/time-proximity.test.mjs
 *
 * （建账号落在假端口种子上）；③ 记录那条：生活记录与 kind 词表归 records——RecordService.create 换成本文件的 seedRecord
 * （照旧 store.createRecord 的行形状种进 context.records），expense 的定义（旧 records/types.mjs 的 roles）经 plugins.records.kinds 种回。
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedQuery: async () => null, embedTextBatch: async (t) => t.map(() => null), embedEpisode: async () => false };
});

const { parseTimeIntent, timeProximityEnabled } = await import('../../src/memory/time-intent.mjs');
const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { ingestTurnRaw } = await import('../../src/memory/raw-layer.mjs');
const { addEpisode, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');
const { Store, ported } = await import('../helpers/ported-host.mjs');
const { createFakePorts } = await import('../../host/fake-ports.mjs');
const { randomUUID } = await import('node:crypto');

/** 旧 records/types.mjs 的 expense 定义里召回用得到的部分（roles 原样）。kind 词表归 records，这里种进插件点。 */
const EXPENSE_KIND = { dimension: 'finance', shape: 'stream', roles: { title: ['merchant', 'note', 'category'], date: 'when', amount: 'amount', currency: 'currency', category: 'category' }, remindable: false };
await ported.rebind({ ports: createFakePorts({ plugins: { records: { kinds: () => ({ expense: EXPENSE_KIND }) } } }) });
/** 旧 RecordService.create 落下的那一行（旧 store.createRecord 的形状），种进 context.records。 */
const seedRecord = (userId, data) => {
  const now = new Date().toISOString();
  const row = {
    id: randomUUID(), user_id: userId, kind: data.kind, dimension: EXPENSE_KIND.dimension, context: 'personal', title: data.title,
    fields: data.fields || {}, links: {}, remind_policy: null, status: 'active', ai_excluded: false, origin: null, created_at: now, updated_at: now,
  };
  ported.seed.addRecord(userId, row);
  return row;
};
const store = Store();
const storeUsers = [];

const NOW = new Date('2026-10-21T12:00:00Z');   // 周三
const span = (q, extended = true) => {
  const w = parseTimeIntent(q, { now: NOW, extended });
  return w ? `${w.from}..${w.to}` : null;
};
const created = [];
const uid = (s) => { const u = `timeprox-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`; created.push(u); return u; };
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
afterAll(async () => {
  for (const u of created) wipeUserMemory(u);
  for (const u of storeUsers) { wipeUserMemory(u); await store.wipeUser(u); }
});

describe('① 开着时多认的相对说法', () => {
  it('星期几（三语）', () => {
    expect(span('上周二我在干嘛')).toBe('2026-10-13..2026-10-13');
    expect(span('这周一')).toBe('2026-10-19..2026-10-19');
    expect(span('先週の火曜日に何をした')).toBe('2026-10-13..2026-10-13');
    expect(span('今週の月曜')).toBe('2026-10-19..2026-10-19');
    expect(span('on Friday')).toBe('2026-10-16..2026-10-16');
    expect(span('周五')).toBe('2026-10-16..2026-10-16');
    expect(span('火曜日')).toBe('2026-10-20..2026-10-20');
    // last Tuesday：本周已过去的那个周二与上周那个都算（两种说法都常见）
    expect(span('what did I do last Tuesday')).toBe('2026-10-13..2026-10-20');
  });
  it('周末、上上周', () => {
    expect(span('last weekend')).toBe('2026-10-17..2026-10-18');
    expect(span('上周末')).toBe('2026-10-17..2026-10-18');
    expect(span('先週末')).toBe('2026-10-17..2026-10-18');
    expect(span('this weekend')).toBe('2026-10-24..2026-10-25');
    expect(span('上上周')).toBe('2026-10-05..2026-10-11');
    expect(span('先々週')).toBe('2026-10-05..2026-10-11');
    expect(span('the week before last')).toBe('2026-10-05..2026-10-11');
  });
  it('几天：大前天、おととい、きのう、英文数词、几天前 / 几周前、半个月前、今天', () => {
    expect(span('大前天')).toBe('2026-10-18..2026-10-18');
    expect(span('おととい')).toBe('2026-10-19..2026-10-19');
    expect(span('きのう')).toBe('2026-10-20..2026-10-20');
    expect(span('ten days ago')).toBe('2026-10-10..2026-10-12');
    expect(span('a couple of weeks ago')).toBe('2026-10-04..2026-10-10');
    expect(span('a few days ago')).toBe('2026-10-16..2026-10-20');
    expect(span('前几天')).toBe('2026-10-16..2026-10-20');
    expect(span('数日前')).toBe('2026-10-16..2026-10-20');
    expect(span('a few weeks ago')).toBe('2026-09-09..2026-10-07');
    expect(span('半个月前')).toBe('2026-10-03..2026-10-09');
    expect(span('what did I eat today')).toBe('2026-10-21..2026-10-21');
    expect(span('今天')).toBe('2026-10-21..2026-10-21');
  });
  it('基础解析认得的照旧（last week / 三天前 / yesterday）', () => {
    for (const q of ['last week', '三天前', 'yesterday', 'last March', '去年夏天']) expect(span(q)).toBe(span(q, false));
  });
});

describe('② 缺省关：解析与此前一样', () => {
  it('开关缺省关；关着时新说法认不出或照旧当整周', () => {
    expect(timeProximityEnabled({})).toBe(false);
    expect(span('last Tuesday', false)).toBeNull();
    expect(span('a few days ago', false)).toBeNull();
    expect(span('上周二', false)).toBe('2026-10-12..2026-10-18');   // 基础解析：整个上周
    expect(span('大前天', false)).toBe('2026-10-19..2026-10-19');   // 基础解析的老毛病（把「前天」截出来），关着时不动
    // 不传 extended 时跟着 env 走
    vi.stubEnv('MEMORY_TIME_PROXIMITY', 'on');
    expect(parseTimeIntent('last Tuesday', { now: NOW })).not.toBeNull();
  });
});

describe('③ recallEpisodes', () => {
  async function at(iso, fn) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
    try { return await fn(); } finally { vi.useRealTimers(); }
  }
  const ask = async (U, q, opts = {}) => at('2026-10-21T12:00:00Z', () => recallEpisodes(U, q, { limit: 5, ...opts }));

  it('原文：问「上周」时上周那一轮排到今天那一轮前面；关着时按新近度今天的在前', async () => {
    const U = uid('raw');
    await at('2026-10-14T10:00:00Z', () => ingestTurnRaw(U, { conversationId: 'c1', turnId: 't-old', userText: 'went hiking with Mia', assistantText: 'nice' }));
    await at('2026-10-21T09:00:00Z', () => ingestTurnRaw(U, { conversationId: 'c2', turnId: 't-new', userText: 'went hiking with Leo', assistantText: 'cool' }));
    const off = await ask(U, 'who went hiking with me last week', { routes: ['raw'] });
    expect(off[0].turn_id).toBe('t-new');
    vi.stubEnv('MEMORY_TIME_PROXIMITY', 'on');
    const on = await ask(U, 'who went hiking with me last week', { routes: ['raw'] });
    expect(on[0].turn_id).toBe('t-old');
    expect(on[0].tss_raw.time).toBe(1);
  });

  it('碎片按发生时间算（不是记下时间）；扩展说法（上上周）同样生效', async () => {
    const U = uid('ep');
    const happened = await at('2026-10-21T08:00:00Z', () => addEpisode(U, { type: 'key_event', source: 'text', contentRaw: 'ran a 10k race', eventTime: { value: '2026-10-07', precision: 'day' } }));
    const recent = await at('2026-10-21T08:00:00Z', () => addEpisode(U, { type: 'key_event', source: 'text', contentRaw: 'ran a 5k race' }));
    // 对照的前提是旧排序（新近度定先后）：10-22 起查东西缺省按 factual 档 + 校准，这里显式回到旧档
    vi.stubEnv('MEMORY_RANK_CALIBRATION', 'off'); vi.stubEnv('MEMORY_RANK_LOOKUP_PROFILE', 'lookup');
    expect((await ask(U, 'race', { routes: ['episodes'] }))[0].id).toBe(recent.id);
    vi.stubEnv('MEMORY_TIME_PROXIMITY', 'on');
    expect((await ask(U, 'which race did I run the week before last', { routes: ['episodes'] }))[0].id).toBe(happened.id);
    // 缺省档（factual + 校准）下：问句带了时间就仍按 lookup 档打分，时间邻近照样起作用
    vi.stubEnv('MEMORY_RANK_CALIBRATION', ''); vi.stubEnv('MEMORY_RANK_LOOKUP_PROFILE', '');
    expect((await ask(U, 'which race did I run the week before last', { routes: ['episodes'] }))[0].id).toBe(happened.id);
  });

  it('记录按它的日期字段算：问「上周」的那笔花销排前', async () => {
    const u = store.createUser({ email: `timeprox-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
    store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
    storeUsers.push(u.id);
    const old = seedRecord(u.id, { kind: 'expense', title: 'Taxi fare', fields: { amount: 30, currency: 'USD', when: '2026-10-14' } });
    seedRecord(u.id, { kind: 'expense', title: 'Taxi fare', fields: { amount: 12, currency: 'USD', when: '2026-10-21' } });
    vi.stubEnv('MEMORY_TIME_PROXIMITY', 'on');
    const on = await ask(u.id, 'how much was the taxi fare last week', { routes: ['records'] });
    expect(on[0].id).toBe(`rec:${old.id}`);
    expect(on[0].tss_raw.time).toBe(1);
    expect(on[1].tss_raw.time).toBeLessThan(1);
  });

  it('时间路：只靠时间沾边的碎片也进候选；关着时找不到', async () => {
    const U = uid('route');
    const ep = await at('2026-10-15T08:00:00Z', () => addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'dentist appointment went fine' }));
    expect(await ask(U, 'what happened last week', { routes: ['episodes'] })).toEqual([]);
    vi.stubEnv('MEMORY_TIME_PROXIMITY', 'on');
    const on = await ask(U, 'what happened last week', { routes: ['episodes'] });
    expect(on.map((e) => e.id)).toEqual([ep.id]);
    expect(on[0]._rrf_sources?.map((x) => x.source)).toContain('time');
  });
});
