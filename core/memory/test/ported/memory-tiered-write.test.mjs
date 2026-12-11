// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 分级存储的写入路由（记忆模块优化方案 2026-10 §4.3，M1）：`MEMORY_TIERED_WRITE=on` 时 `_postProcessTurn`
 * 不再「抽取—丢弃」，每条抽出物都有去向；关着时逐字节照旧。
 *
 * 钉这些：
 *   ① normal 显式 ≥ .6 → provisional + 活跃层：碎片在库（status provisional / authority provisional / tier active），
 *      候选 provisional 且 inbox:false，收件箱里看不见；
 *   ② low / 置信 < .6 / 漏置信 → provisional + 冷藏；缺省读口（tiers core+active）不出它；
 *   ③ core / high 显式 ≥ .8 照旧直落；core / high 但没把握 → 待确认（inbox）；纠正照旧待确认；
 *   ④ entity_fact 低置信 / todo 低置信 → 冷藏碎片，不再丢；
 *   ⑤ 重复候选 → touchCapture（seen_count++），不写第二条；
 *   ⑥ 每人每天冷层上限：超出只计数；
 *   ⑦ 关着 = 照旧：low 丢、normal 进 pending、high 直落；
 *   ⑧ pending 过期 → 转冷碎片（不消失）；记录草稿 90 天才过期、过期也转冷；
 *   ⑨ 删碎片连带候选置 undone。
 *   ⑩ 值冲突：同一件事换个说法 → 照常 provisional（不进收件箱）；数字换了 → 待确认 value_conflict，旧条并排。
 *
 * Run: npx vitest run test/ported/memory-tiered-write.test.mjs
 *
 * 模型路由 src/llm/router.mjs 在新树是适配器，照旧在同一路径上 mock）；Store 换成 ../helpers/ported-host.mjs
 *（建账号、账号语言落在假端口上）；_postProcessTurn 仍从 src/services/conversation.service.mjs 拿（回合后抽取原样搬进来了）；
 * 计数器在新树归内核（src/lib/metrics.mjs 适配器把 incr 转给 host.kernel.platform.metrics.inc，不再导出 getCounter）：
 * ⑥ 里的 Metrics.getCounter 换成本文件的 getCounter，读 ported.rebind 换上的、会记数的假内核度量面。
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';

const replies = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    runTask: async (taskId) => {
      if (taskId === 'memory.extract') return { json: replies.shift() ?? { should_extract: false, extractions: [] } };
      if (taskId === 'memory.records.extract') return { json: { records: [] } };
      return { json: { should_extract: false, extractions: [] } };
    },
  }),
}));
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedTextBatch: async (t) => t.map(() => null), embedQuery: async () => null, embedEpisode: async () => false };
});

const { Store, ported } = await import('../helpers/ported-host.mjs');
const { createFakeKernel } = await import('../../../testkit/fake-kernel.mjs');
const { _postProcessTurn } = await import('../../src/services/conversation.service.mjs');
const Inbox = await import('../../src/memory/inbox.service.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');
const Expiry = await import('../../src/memory/capture-expiry.mjs');

// 计数器归内核：换一个会记数的度量面（假内核缺省的 inc 什么都不记）。
const counters = new Map();
const kernel = createFakeKernel();
kernel.platform.metrics = { inc: (name, n = 1) => { counters.set(name, (counters.get(name) ?? 0) + n); }, observe() {}, gauge() {} };
await ported.rebind({ kernel });
const getCounter = (name) => counters.get(name) ?? 0;

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `tw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  return u;
}
const mem = (patch) => ({ kind: 'memory', type: 'important_info', content: 'x', confidence: 0.7, importance: 'normal', tags: [], ...patch });
const say = (u, text, exts, opts = {}) => {
  replies.push({ should_extract: true, extractions: exts });
  return _postProcessTurn(u, text, [], { conversationId: 'c1', turnId: `t-${Math.random().toString(36).slice(2, 8)}`, ...opts });
};
const caps = (u, status) => store.listCaptures(u.id, { status, limit: 1000, maxAgeDays: 36500 });
const eps = (u, opts = {}) => Mem.listEpisodes(u.id, { limit: 1000, ...opts });

beforeEach(() => { replies.length = 0; vi.stubEnv('MEMORY_TIERED_WRITE', 'on'); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① normal → provisional 活跃层', () => {
  it('碎片在库、候选不进收件箱、注入面可见', async () => {
    const u = freshUser();
    await say(u, 'I usually take the window seat', [mem({ content: 'I usually take the window seat', confidence: 0.7 })]);
    const [e] = eps(u);
    expect(e).toMatchObject({ status: 'provisional', authority: 'provisional', tier: 'active', importance: 'normal', confidence_explicit: true });
    expect(typeof e.salience).toBe('number');
    const [c] = caps(u, 'provisional');
    expect(c).toMatchObject({ kind: 'memory', status: 'provisional', inbox: false, tier: 'active', episode_id: e.id, route_reason: 'normal' });
    expect(Inbox.buildInboxSnapshot(u).items.map((i) => i.id)).not.toContain(c.id);
    expect(eps(u, { tiers: ['core', 'active'] }).map((x) => x.id)).toEqual([e.id]);
  });
});

describe('② 低分件 → provisional 冷藏', () => {
  it('low / 低置信 / 漏置信各进一条冷藏，缺省读口不出', async () => {
    const u = freshUser();
    await say(u, 'three low things', [
      mem({ content: 'Tried a new coffee place downtown', importance: 'low', confidence: 0.9 }),
      mem({ content: 'Might repaint the hallway', confidence: 0.4 }),
      mem({ content: 'Thinking about a standing desk' /* 没给 confidence → 兜底 .5、不显式 */, confidence: undefined }),
    ]);
    const all = eps(u);
    expect(all).toHaveLength(3);
    expect(all.every((e) => e.status === 'provisional' && e.tier === 'cold')).toBe(true);
    expect(eps(u, { tiers: ['core', 'active'] })).toHaveLength(0);
    expect(eps(u, { tiers: ['cold'] })).toHaveLength(3);
    const reasons = caps(u, 'provisional').map((c) => c.route_reason).sort();
    expect(reasons).toEqual(['low_confidence', 'low_importance', 'no_confidence']);
    expect(Inbox.buildInboxSnapshot(u).items).toHaveLength(0);
  });
});

describe('③ 高价值与纠正', () => {
  it('显式 ≥ .8 直落；没把握 → 待确认；纠正 → 待确认', async () => {
    const u = freshUser();
    await say(u, 'mixed', [
      mem({ content: 'I am a product designer in Lisbon', importance: 'core', confidence: 0.95 }),
      mem({ content: 'I might be switching to contracting', importance: 'high', confidence: 0.7 }),
      mem({ content: 'I live in Porto now, not Lisbon', importance: 'core', confidence: 0.95, intent: 'correction' }),
    ]);
    const saved = caps(u, 'saved');
    expect(saved).toHaveLength(1);
    expect(saved[0].payload.content).toContain('product designer');
    expect(eps(u).find((e) => e.id === saved[0].episode_id)).toMatchObject({ status: 'active', authority: 'auto_saved' });
    const pending = caps(u, 'pending').map((c) => ({ content: c.payload.content, reason: c.route_reason, intent: c.intent }));
    expect(pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: 'uncertain_high_value', intent: 'statement' }),
      expect.objectContaining({ reason: 'correction', intent: 'correction' }),
    ]));
    expect(eps(u)).toHaveLength(1); // 待确认的两条都还没进库
  });
});

describe('④ entity_fact 与 todo 的低置信', () => {
  it('不再丢：各成一条冷藏碎片', async () => {
    const u = freshUser();
    await say(u, 'low confidence others', [
      { kind: 'entity_fact', entity_name: 'Mom', entity_type: 'person', fact_key: 'birthday', fact_value: 'March 8', confidence: 0.4 },
      { kind: 'todo', title: 'Maybe call the dentist', content: 'Maybe call the dentist', confidence: 0.3 },
    ]);
    const cold = eps(u, { tiers: ['cold'] });
    expect(cold.map((e) => e.content_raw).sort()).toEqual(['Maybe call the dentist', 'Mom：birthday = March 8']);
    expect(cold.every((e) => e.status === 'provisional')).toBe(true);
    expect(caps(u, 'pending')).toHaveLength(0);
  });
});

describe('⑤ 重复候选只记「又提了一次」', () => {
  it('第二次同一句不写第二条，候选 seen_count +1', async () => {
    const u = freshUser();
    await say(u, 'a', [mem({ content: 'I usually take the window seat', confidence: 0.7 })]);
    await say(u, 'b', [mem({ content: 'I usually take the window seat', confidence: 0.7 })]);
    expect(eps(u)).toHaveLength(1);
    const [c] = caps(u, 'provisional');
    expect(c.seen_count).toBe(1);
    expect(c.last_seen_at).toBeTruthy();
  });
});

describe('⑥ 冷层每日上限', () => {
  it('超出只计数', async () => {
    vi.stubEnv('MEMORY_COLD_MAX_PER_DAY', '1');
    const u = freshUser();
    const before = getCounter('memory_route_memory_cold_overflow');
    await say(u, 'two lows', [
      mem({ content: 'low one', importance: 'low', confidence: 0.9 }),
      mem({ content: 'low two', importance: 'low', confidence: 0.9 }),
    ]);
    expect(eps(u, { tiers: ['cold'] })).toHaveLength(1);
    expect(getCounter('memory_route_memory_cold_overflow')).toBe(before + 1);
  });
});

describe('⑦ 关着 = 照旧', () => {
  it('low 丢、normal 进 pending、high 直落', async () => {
    vi.stubEnv('MEMORY_TIERED_WRITE', 'off');
    const u = freshUser();
    await say(u, 'legacy', [
      mem({ content: 'low legacy', importance: 'low', confidence: 0.9 }),
      mem({ content: 'normal legacy', confidence: 0.7 }),
      mem({ content: 'high legacy', importance: 'high', confidence: 0.7 }),
    ]);
    expect(eps(u).map((e) => e.content_raw)).toEqual(['high legacy']);
    expect(caps(u, 'pending').map((c) => c.payload.content)).toEqual(['normal legacy']);
    expect(caps(u, 'provisional')).toHaveLength(0);
  });
});

describe('⑧ 过期转冷', () => {
  it('pending 14 天过期后变成冷藏碎片；记录草稿 90 天才过期、过期也转冷', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
    const u = freshUser();
    await say(u, 'pending one', [mem({ content: 'Thinking of joining a book club', importance: 'high', confidence: 0.7 })]);
    store.createCapture(u.id, {
      kind: 'record_suggest', status: 'pending', confidence: 0.6,
      payload: { record_kind: 'expense', title: 'Bike lights', fields: { amount: 40, currency: 'USD', when: '2026-10-01' }, content: 'Record: Bike lights' },
      evidence: [{ kind: 'turn', excerpt: 'I paid $40 for bike lights', hash: 'h', conversation_id: 'c1', turn_id: 't9', captured_at: new Date().toISOString() }],
      conversation_id: 'c1', turn_id: 't9',
    });
    expect(caps(u, 'pending')).toHaveLength(2);

    vi.setSystemTime(new Date('2026-10-20T00:00:00.000Z')); // 19 天
    Expiry.convertExpiredCaptures(u.id);
    const afterMemory = caps(u, 'expired');
    expect(afterMemory.map((c) => c.kind)).toEqual(['memory']);
    expect(afterMemory[0].episode_id).toBeTruthy();
    expect(eps(u, { tiers: ['cold'] }).map((e) => e.content_raw)).toEqual(['Thinking of joining a book club']);
    expect(caps(u, 'pending').map((c) => c.kind)).toEqual(['record_suggest']); // 草稿还在

    vi.setSystemTime(new Date('2027-01-05T00:00:00.000Z')); // 96 天
    Expiry.convertExpiredCaptures(u.id);
    expect(caps(u, 'pending')).toHaveLength(0);
    const cold = eps(u, { tiers: ['cold'] }).map((e) => e.content_raw).sort();
    expect(cold).toEqual(['I paid $40 for bike lights', 'Thinking of joining a book club']);
  });
});

describe('⑨ 删碎片连带候选', () => {
  it('删掉已直落的碎片后，它的 saved 候选变 undone；跳过期（7 天）之后同一句能再次抽出', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
    const u = freshUser();
    await say(u, 'a', [mem({ content: 'I am a product designer', importance: 'core', confidence: 0.95 })]);
    const [c] = caps(u, 'saved');
    Mem.deleteEpisode(u.id, c.episode_id, { actor: 'user' });
    store.markCapturesForEpisode(u.id, c.episode_id, 'undone');
    expect(store.getCapture(u.id, c.id).status).toBe('undone');
    // 撤销 / 跳过 7 天内仍挡（「这次不必」要能撑一会儿），之后允许再抽
    await say(u, 'b', [mem({ content: 'I am a product designer', importance: 'core', confidence: 0.95 })]);
    expect(eps(u)).toHaveLength(0);
    vi.setSystemTime(new Date('2026-10-09T00:00:00.000Z'));
    await say(u, 'c', [mem({ content: 'I am a product designer', importance: 'core', confidence: 0.95 })]);
    expect(eps(u)).toHaveLength(1);
  });
});

describe('⑩ 值冲突只问真的改了值', () => {
  it('换说法照常落 provisional；数字换了进待确认并带上旧条', async () => {
    const u = freshUser();
    await say(u, 'a', [mem({ content: "I've been tracking my car's fuel use and getting around 30 miles per gallon", confidence: 0.7 })]);
    await say(u, 'b', [mem({ content: "I've been tracking my car's fuel use and averaging 30 miles per gallon", confidence: 0.7 })]);
    expect(caps(u, 'pending')).toHaveLength(0);
    expect(caps(u, 'provisional').map((c) => c.route_reason)).toEqual(['normal', 'normal']);
    await say(u, 'c', [mem({ content: "I've been tracking my car's fuel use and getting around 34 miles per gallon", confidence: 0.7 })]);
    const [p] = caps(u, 'pending');
    expect(p).toMatchObject({ route_reason: 'value_conflict', status: 'pending' });
    expect(p.supersede_targets.map((t) => t.content)).toEqual(expect.arrayContaining([expect.stringContaining('around 30 miles')]));
  });
});
