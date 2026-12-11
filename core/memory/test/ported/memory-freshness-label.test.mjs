// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 注入给模型的那一行「多久以前」。
 *
 * 此前按 `last_accessed_at || created_at` 算，而 `last_accessed_at` 每次被注入都会刷新：两年前的记忆
 * 只要最近被想起过就标「今天」，同一行的出处却写着两年前——模型读到自相矛盾的两样东西。
 * 现在按发生时间（能解析成日期的 event_time），退到记下时间；「最近被想起」只留给排序。
 *
 * Run: npx vitest run test/ported/memory-freshness-label.test.mjs
 *
 */
import { describe, it, expect } from 'vitest';
import { memoryAgeAnchor, freshnessLabel } from '../../src/memory/context-builder.mjs';

const NOW = Date.parse('2026-10-13T00:00:00Z');
const label = (ep) => freshnessLabel(memoryAgeAnchor(ep, NOW), NOW);

describe('「多久以前」说的是这件事，不是上次被想起', () => {
  it('两年前记下、今天刚被想起：标两年前，不是今天', () => {
    expect(label({ created_at: '2024-10-01T00:00:00Z', last_accessed_at: '2026-10-13T00:00:00Z' })).toBe('2年前');
  });

  it('有发生时间就按发生时间：去年三月的事、上周才说起', () => {
    expect(label({ created_at: '2026-10-06T00:00:00Z', event_time: { value: '2025-03', precision: 'month' } })).toBe('1年前');
    expect(label({ created_at: '2026-10-06T00:00:00Z', event_time: { value: '2026-10-10', precision: 'day' } })).toBe('3天前');
  });

  it('发生时间解析不了（只有一句话）或在将来：退到记下时间', () => {
    expect(label({ created_at: '2026-10-10T00:00:00Z', event_time: { value: '去年三月' } })).toBe('3天前');
    expect(label({ created_at: '2026-10-10T00:00:00Z', event_time: { value: '2027-01-01' } })).toBe('3天前');
  });

  it('什么时间都没有：不编', () => {
    expect(label({})).toBe('');
  });
});
