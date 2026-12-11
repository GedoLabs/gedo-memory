// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 夜间分级维护（记忆模块优化方案 2026-10 §4.5，M5；memory/tier-maintenance.mjs）。开关 `MEMORY_TIER_SWEEP`，缺省关。
 *
 * 钉这些：
 *   ① 引用解析：只认本轮注入过的编号、去重、编出来的号丢掉；引用计数与 usage 同一趟批量写盘（cited_count / last_cited_at）。
 *   ② 用则确认：分级保留的未确认件（inbox:false）引用 + 再提起累计 N 次 → 转正（active / auto_saved，冷藏回活跃层），
 *      候选 provisional → saved，流水记 use_confirm；不够 N 次不动；有待确认的纠正指着它不转；.gmp 导入的
 *      provisional（在收件箱里等人看）不自动转。
 *   ③ 层重判：active → core（tierOf）；core → active（显著度跌破）；active → cold 只在非你说的 / 非人生节点、
 *      显著度低且 180 天没用；你说的永不降；没有 tier 字段的旧行不碰。显著度 |Δ| < 0.05 不写。
 *   ④ 互链对账：记录不在了 → 脱钩标「记录已删」。
 *   ⑤ 冷藏层老化：365 天没人用、从没被引用 → organize 提「归档」；开关关着不提。organize 合并池含未确认件。
 *   ⑥ 开关关：什么都不做；JOB_POLICY 登记了 memory-tiers。
 *
 * Run: npx vitest run test/ported/tier-maintenance.test.mjs
 *
 * （建账号落在假端口种子上）；⑥ 里 JOB_POLICY['memory-tiers'] 那一句不搬——各任务节律表归 account（适配器 lib/activity.mjs 不导出它）。
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';

vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedTextBatch: async (t) => t.map(() => null), embedQuery: async () => null, embedEpisode: async () => false };
});

const TM = await import('../../src/memory/tier-maintenance.mjs');
const { Store } = await import('../helpers/ported-host.mjs');
const { captureMemory } = await import('../../src/memory/capture.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');
const { listChanges } = await import('../../src/memory/change-log.mjs');
const { findArchiveCandidates, findMergeCandidates } = await import('../../src/memory/organize.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `tmaint-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'zh', timezone: 'UTC' });
  users.push(u);
  return u;
}
function put(u, content, { tier, status, salience, origin = 'chat_auto', importance = 'normal', confidence = 0.8, explicit = true, decay = 'year', lifeEvent = null } = {}) {
  const { episode } = captureMemory({
    store, userId: u.id, type: 'important_info', contentRaw: content, source: 'auto_extract',
    contentStruct: { summary: content.slice(0, 80) }, confidence, impactScore: importance === 'core' ? 0.9 : importance === 'high' ? 0.75 : 0.5,
    writeOrigin: status === 'provisional' ? 'chat_provisional' : origin, ...(status ? { status } : {}),
    ...(tier ? { tier } : {}), ...(typeof salience === 'number' ? { salience } : {}),
    importance, confidenceExplicit: explicit, decayClass: decay, ...(lifeEvent ? { lifeEvent } : {}),
    embed: false,
  });
  return episode;
}
/** 分级保留件的把手（与 provisional-write 落的同形）。 */
const handleFor = (u, ep, extra = {}) => store.createCapture(u.id, {
  kind: 'memory', status: 'provisional', payload: { type: 'important_info', content: ep.content_raw },
  episode_id: ep.id, confidence: 0.7, tier: ep.tier || 'active', inbox: false, route_reason: 'normal', ...extra,
});
const ep = (u, id) => Mem.listEpisodes(u.id, { limit: 1000, includeExcluded: true, includeSuperseded: true }).find((e) => e.id === id);

beforeEach(() => { vi.stubEnv('MEMORY_TIER_SWEEP', 'on'); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① 引用解析与计数', () => {
  it('只认本轮注入过的编号、去重；编出来的号丢掉', () => {
    const items = [{ ref: 'M1', id: 'a' }, { ref: 'M2', id: 'b' }, { ref: 'M3', id: 'c' }];
    expect(TM.citedEpisodeIds('你说过 [M1]，还有 [M3] 和 [M1]，以及 [M99]', items)).toEqual(['a', 'c']);
    expect(TM.citedEpisodeIds('没有引用', items)).toEqual([]);
    expect(TM.citedEpisodeIds('[M01]', items)).toEqual(['a']);
  });

  it('引用计数批量写盘：cited_count / last_cited_at', () => {
    const u = freshUser();
    const e = put(u, '我在学日语');
    Mem.incrementEpisodeCitation(u.id, e.id);
    Mem.incrementEpisodeCitation(u.id, e.id);
    Mem.incrementEpisodeUsage(u.id, e.id);
    Mem.flushEpisodeUsage();
    const got = ep(u, e.id);
    expect(got.cited_count).toBe(2);
    expect(got.usage_count).toBe(1);
    expect(got.last_cited_at).toBeTruthy();
  });
});

describe('② 用则确认', () => {
  it('引用 + 再提起累计 3 次 → 转正、冷藏回活跃层、候选 saved、流水 use_confirm；不够 3 次不动', async () => {
    const u = freshUser();
    const a = put(u, '我周二早上跑步', { tier: 'cold', status: 'provisional', salience: 0.2 });
    const b = put(u, '我喜欢靠窗的座位', { tier: 'active', status: 'provisional', salience: 0.4 });
    const ha = handleFor(u, a);
    store.touchCapture(u.id, ha.id); // 「又提了一次」：seen_count 1
    const hb = handleFor(u, b);
    Mem.setEpisodeFlag(u.id, a.id, { cited_count: 2 });
    Mem.setEpisodeFlag(u.id, b.id, { cited_count: 2 });
    const r = await TM.runTierMaintenanceForUser(u.id, { store });
    expect(r.promoted).toBe(1);
    expect(ep(u, a.id)).toMatchObject({ status: 'active', authority: 'auto_saved', tier: 'active' });
    expect(store.getCapture(u.id, ha.id)).toMatchObject({ status: 'saved', tier: 'active' });
    expect(ep(u, b.id)).toMatchObject({ status: 'provisional', tier: 'active' });
    expect(store.getCapture(u.id, hb.id).status).toBe('provisional');
    expect(listChanges(u.id, { limit: 50 }).some((c) => c.op === 'use_confirm' && c.episode_id === a.id)).toBe(true);
  });

  it('有待确认的纠正指着它不转；.gmp 导入的 provisional（收件箱里等人看）不自动转', async () => {
    const u = freshUser();
    const a = put(u, '我住在北京', { tier: 'active', status: 'provisional', salience: 0.4 });
    handleFor(u, a);
    Mem.setEpisodeFlag(u.id, a.id, { cited_count: 5 });
    store.createCapture(u.id, {
      kind: 'memory', status: 'pending', payload: { type: 'important_info', content: '我搬到上海了' },
      intent: 'correction', supersede_targets: [{ id: a.id, content: '我住在北京' }], confidence: 0.9,
    });
    const imp = put(u, '我有两个孩子', { status: 'provisional' });
    store.createCapture(u.id, { kind: 'memory', status: 'provisional', payload: { type: 'important_info', content: '我有两个孩子' }, episode_id: imp.id, confidence: 0.7, source: 'import' });
    Mem.setEpisodeFlag(u.id, imp.id, { cited_count: 5 });
    const r = await TM.runTierMaintenanceForUser(u.id, { store });
    expect(r.promoted).toBe(0);
    expect(ep(u, a.id).status).toBe('provisional');
    expect(ep(u, imp.id).status).toBe('provisional');
  });
});

describe('③ 层重判与显著度', () => {
  it('core → active（显著度跌破）；你说的永不降；没有 tier 的旧行不碰；|Δ| < 0.05 不写', async () => {
    const u = freshUser();
    const weak = put(u, '我偶尔喝咖啡', { tier: 'core', salience: 0.9, importance: 'normal', confidence: 0.6 });
    const mine = put(u, '我的名字是林雨', { tier: 'core', salience: 0.9, importance: 'normal', confidence: 0.6, origin: 'manual' });
    const legacy = put(u, '我在新加坡工作');
    const r = await TM.runTierMaintenanceForUser(u.id, { store });
    expect(ep(u, weak.id).tier).toBe('active');
    expect(ep(u, mine.id).tier).toBe('core');
    expect(ep(u, legacy.id).tier).toBeUndefined();
    expect(ep(u, legacy.id).salience).toBeUndefined();
    expect(r.tier_changed).toBe(1);
    expect(listChanges(u.id, { limit: 50 }).some((c) => c.op === 'tier_demote' && c.episode_id === weak.id)).toBe(true);
    // 再跑一次：显著度已经写过、没再变，不写
    const r2 = await TM.runTierMaintenanceForUser(u.id, { store });
    expect(r2.salience_updated).toBe(0);
  });

  it('active → core 按 tierOf；active → cold 只在非你说的、显著度低、180 天没用', async () => {
    const u = freshUser();
    const id1 = put(u, '我是一名产品设计师', { tier: 'active', salience: 0.5, importance: 'core', confidence: 0.95, decay: 'permanent' });
    const old = put(u, '那家店的拿铁不错', { tier: 'active', salience: 0.3, importance: 'normal', confidence: 0.6 });
    const oldMine = put(u, '我记一下那家店', { tier: 'active', salience: 0.3, importance: 'normal', confidence: 0.6, origin: 'manual' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 400 * 24 * 60 * 60 * 1000));
    await TM.runTierMaintenanceForUser(u.id, { store, now: new Date() });
    expect(ep(u, id1.id).tier).toBe('core');
    expect(ep(u, old.id).tier).toBe('cold');
    expect(ep(u, oldMine.id).tier).toBe('active');
  });
});

describe('④ 互链对账', () => {
  it('记录不在了 → 脱钩、标「记录已删」', async () => {
    const u = freshUser();
    const e = put(u, '午饭花了 42 块', { tier: 'active', salience: 0.5 });
    Mem.setEpisodeFlag(u.id, e.id, { add_tags: ['record:rec_gone'], content_struct_merge: { record: { id: 'rec_gone', kind: 'expense' } } });
    const r = await TM.runTierMaintenanceForUser(u.id, { store });
    expect(r.unlinked).toBe(1);
    const got = ep(u, e.id);
    expect(got.tags).not.toContain('record:rec_gone');
    expect(got.content_struct.record).toEqual({ id: 'rec_gone', kind: 'expense', deleted: true });
  });
});

describe('⑤ 冷藏层老化与合并池', () => {
  const now = new Date('2026-10-21T00:00:00Z');
  const base = { content_raw: 'x', created_at: '2025-01-01T00:00:00Z', confidence: 0.9, authority: 'provisional', status: 'provisional' };
  it('365 天没人用、从没被引用的冷藏件 → 归档提议；被引用过的不提；开关关不提', () => {
    const list = [
      { ...base, id: 'cold-old', tier: 'cold' },
      { ...base, id: 'cold-cited', tier: 'cold', cited_count: 1 },
      { ...base, id: 'cold-new', tier: 'cold', created_at: '2026-09-01T00:00:00Z' },
    ];
    expect(findArchiveCandidates(list, { now }).map((a) => a.episode.id)).toEqual(['cold-old']);
    vi.stubEnv('MEMORY_TIER_SWEEP', 'off');
    expect(findArchiveCandidates(list, { now })).toEqual([]);
  });

  it('合并池含未确认件（开关开），关着只看 active', () => {
    const list = [
      { id: 'p1', content_raw: '我每周二早上去跑步', status: 'provisional', created_at: '2026-10-01T00:00:00Z' },
      { id: 'p2', content_raw: '我每周二早上都去跑步', status: 'provisional', created_at: '2026-10-02T00:00:00Z' },
    ];
    expect(findMergeCandidates(list, { now })).toHaveLength(1);
    vi.stubEnv('MEMORY_TIER_SWEEP', 'off');
    expect(findMergeCandidates(list, { now })).toHaveLength(0);
  });
});

describe('⑥ 开关关 / 登记', () => {
  it('关着什么都不做；JOB_POLICY 有 memory-tiers', async () => {
    vi.stubEnv('MEMORY_TIER_SWEEP', 'off');
    const u = freshUser();
    const a = put(u, '我周二早上跑步', { tier: 'cold', status: 'provisional', salience: 0.2 });
    handleFor(u, a);
    Mem.setEpisodeFlag(u.id, a.id, { cited_count: 9 });
    expect(await TM.runTierMaintenanceForUser(u.id, { store })).toEqual({ skipped: 'off' });
    expect(ep(u, a.id).status).toBe('provisional');
  });
});
