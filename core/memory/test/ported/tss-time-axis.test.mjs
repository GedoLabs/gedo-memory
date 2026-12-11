// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * TSS 的时间轴：
 *   ① 「多新」按事情发生算，没标发生时间的才按记下那天；
 *   ② 问句带了时间时，β 项量的是「离问的那段多近」（timeFit），不再是新近。
 *
 */
import { describe, it, expect } from 'vitest';
import { computeTSS, rankByTSS } from '../../src/memory/tss.mjs';

const now = new Date('2026-10-13T00:00:00Z');
const daysAgo = (n) => new Date(now.getTime() - n * 86400000).toISOString();

describe('新近度按事情发生的时间算', () => {
  it('十年前的事、两天前才说起：不算「新」；没标发生时间的照旧按记下那天', () => {
    const oldStory = { created_at: daysAgo(2), event_time: { value: '2016', precision: 'year' }, impact_score: 0.5 };
    const fresh = { created_at: daysAgo(2), impact_score: 0.5 };
    const a = computeTSS(oldStory, { now, intentType: 'task_check' });
    const b = computeTSS(fresh, { now, intentType: 'task_check' });
    expect(a.raw.recency).toBeLessThan(0.01);
    expect(b.raw.recency).toBeGreaterThan(0.7);
    expect(b.score).toBeGreaterThan(a.score);
  });

  it('发生时间在未来（计划）不会让年龄变负、也不会超过 1', () => {
    const plan = { created_at: daysAgo(1), event_time: { value: '2027-02', precision: 'month' } };
    const r = computeTSS(plan, { now });
    expect(r.raw.recency).toBeLessThanOrEqual(1);
    expect(r.raw.recency).toBeGreaterThan(0.9);
  });
});

describe('问了时间：β 项换成时间贴合度', () => {
  it('落在问的那段的旧事排到新事前面；raw 里带 time', () => {
    const eps = [
      { id: 'new', created_at: daysAgo(1), impact_score: 0.5 },
      { id: 'march', created_at: daysAgo(2), event_time: { value: '2025-03', precision: 'month' }, impact_score: 0.5 },
    ];
    const ranked = rankByTSS(eps, { intentType: 'task_check', timeFits: [0, 1], similarities: [0, 0] });
    expect(ranked[0].id).toBe('march');
    expect(ranked[0].tss_raw.time).toBe(1);
    // 不问时间：照旧，raw 里没有 time
    const plain = rankByTSS(eps, { intentType: 'task_check', similarities: [0, 0] });
    expect(plain[0].id).toBe('new');
    expect(plain[0].tss_raw.time).toBeUndefined();
  });
});
