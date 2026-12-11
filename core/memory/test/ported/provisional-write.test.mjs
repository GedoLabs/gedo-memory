// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 共享的 provisional 写入器（memory/provisional-write.mjs，分级存储 §4.3）。
 *
 * 单轮抽取与会话复盘都用它落「未确认件」。钉四件事：落什么（碎片 + inbox:false 的候选、层与原因）、
 * 重复只 touch 不落第二条、冷层当日额度按 UTC 日数且超出只计数、空正文不落。
 *
 * Run: npx vitest run test/ported/provisional-write.test.mjs
 *
 *（建账号落在假端口种子上）。
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';

const { Store } = await import('../helpers/ported-host.mjs');
const { getMemoryStore } = await import('../../src/memory/store/index.mjs');
const { writeProvisionalFragment, coldBudgetFor } = await import('../../src/memory/provisional-write.mjs');
const Metrics = await import('../../src/lib/metrics.mjs');

const store = Store();
const mem = getMemoryStore();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `pw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  users.push(u);
  return u;
}
afterAll(async () => { for (const u of users) await store.wipeUser(u.id); });
beforeEach(() => { vi.stubEnv('MEMORY_TIERED_WRITE', 'on'); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

const base = (u, over = {}) => ({
  store, userId: u.id, kind: 'memory', type: 'important_info', content: 'I usually run on Tuesday mornings',
  tier: 'active', reason: 'normal', importance: 'normal', confidence: 0.7, confidenceExplicit: true,
  conversationId: 'conv_x', turnId: 'turn_1', evidence: [{ kind: 'turn', excerpt: 'I usually run on Tuesday mornings' }],
  ...over,
});

describe('落什么', () => {
  it('碎片 provisional + tier + salience + chat_provisional 来源；候选 provisional / inbox:false / route_reason', () => {
    const u = freshUser();
    const r = writeProvisionalFragment(base(u));
    expect(r.outcome).toBe('provisional_active');
    expect(r.episode).toMatchObject({ status: 'provisional', tier: 'active', authority: 'provisional', importance: 'normal', confidence_explicit: true });
    expect(r.episode.salience).toBeGreaterThan(0);
    expect(r.episode.content_struct.specificity).toEqual({ has_number: false, has_date: false, has_name: false });
    expect(r.capture).toMatchObject({
      kind: 'memory', status: 'provisional', inbox: false, tier: 'active', route_reason: 'normal',
      episode_id: r.episode.id, memory_item_id: r.item.id, conversation_id: 'conv_x', turn_id: 'turn_1',
    });
    expect(r.capture.evidence[0].excerpt).toBe('I usually run on Tuesday mornings');
    // 复盘路：候选 source 跟着走
    const r2 = writeProvisionalFragment(base(u, { content: 'Lunch was 12 dollars', captureSource: 'review', source: 'review', tier: 'cold', reason: 'low_confidence' }));
    expect(r2.capture.source).toBe('review');
    expect(r2.episode.content_struct.specificity.has_number).toBe(true);
    expect(mem.listEpisodes(u.id, { limit: 10, statuses: ['provisional'] })).toHaveLength(2);
  });

  it('空正文不落（计 dropped_empty）', () => {
    const u = freshUser();
    const before = Metrics.getCounter?.('memory_route_memory_dropped_empty') ?? null;
    const r = writeProvisionalFragment(base(u, { content: '   ' }));
    expect(r).toMatchObject({ outcome: 'dropped_empty', capture: null, episode: null });
    if (before !== null) expect(Metrics.getCounter('memory_route_memory_dropped_empty')).toBe(before + 1);
    expect(mem.listEpisodes(u.id, { limit: 10, statuses: ['provisional'] })).toHaveLength(0);
  });
});

describe('重复', () => {
  it('同一句第二次只在既有候选上记 seen_count，不落第二条碎片', () => {
    const u = freshUser();
    const a = writeProvisionalFragment(base(u));
    const b = writeProvisionalFragment(base(u));
    expect(b.outcome).toBe('dup_touched');
    expect(b.capture.id).toBe(a.capture.id);
    expect(store.getCapture(u.id, a.capture.id)).toMatchObject({ seen_count: 1 });
    expect(store.getCapture(u.id, a.capture.id).last_seen_at).toBeTruthy();
    expect(mem.listEpisodes(u.id, { limit: 10, statuses: ['provisional'] })).toHaveLength(1);
  });
});

describe('冷层当日额度', () => {
  it('按 UTC 日数已用额度；满了只计 cold_overflow，活跃层不受限', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-21T23:30:00.000Z'));
    const u = freshUser();
    const budget = coldBudgetFor(store, u.id, { perDay: 2 });
    expect(budget).toEqual({ perDay: 2, used: 0 });
    const cold = (content) => writeProvisionalFragment(base(u, { content, tier: 'cold', reason: 'low_confidence', confidence: 0.4, coldBudget: budget }));
    expect(cold('Maybe I will try pilates').outcome).toBe('provisional_cold');
    expect(cold('The neighbor has a grey cat').outcome).toBe('provisional_cold');
    expect(budget.used).toBe(2);
    expect(cold('Someone mentioned a sale on Friday').outcome).toBe('cold_overflow');
    // 活跃层不受冷层额度限制
    expect(writeProvisionalFragment(base(u, { content: 'I prefer window seats', coldBudget: budget })).outcome).toBe('provisional_active');
    // 新的一天（UTC）：重新数
    vi.setSystemTime(new Date('2026-10-22T00:10:00.000Z'));
    const next = coldBudgetFor(store, u.id, { perDay: 2 });
    expect(next.used).toBe(0);
    // 回到同一天再算：数到的是那两条
    vi.setSystemTime(new Date('2026-10-21T23:50:00.000Z'));
    expect(coldBudgetFor(store, u.id, { perDay: 2 }).used).toBe(2);
    // perDay 0 = 不限
    expect(coldBudgetFor(store, u.id, { perDay: 0 })).toEqual({ perDay: 0, used: 0 });
  });
});
