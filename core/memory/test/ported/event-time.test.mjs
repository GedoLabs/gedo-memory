// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * event_time (life-timeline) tests.
 *
 * Covers the normalizer (types.mjs), the conservative text parser
 * (event-time.mjs), and end-to-end persistence via addEpisode + setEpisodeFlag
 * (isolated to a throwaway memory user; no LLM required).
 *
 * Run: npx vitest run test/ported/event-time.test.mjs
 *
 */

import { describe, it, expect, afterAll } from 'vitest';
import { normalizeEventTime, createEpisode } from '../../src/memory/types.mjs';
import { parseEventTimeFromText } from '../../src/memory/event-time.mjs';
import { addEpisode, listEpisodes, setEpisodeFlag, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';

const U = `evt-test-${Date.now()}`;
afterAll(() => wipeUserMemory(U));

describe('normalizeEventTime', () => {
  it('returns null for empty / non-object input', () => {
    expect(normalizeEventTime(null)).toBeNull();
    expect(normalizeEventTime({})).toBeNull();
    expect(normalizeEventTime({ value: '   ' })).toBeNull();
  });

  it('infers precision from an ISO-ish value', () => {
    expect(normalizeEventTime({ value: '2015-07-03' }).precision).toBe('day');
    expect(normalizeEventTime({ value: '2015-07' }).precision).toBe('month');
    expect(normalizeEventTime({ value: '2015-Q3' }).precision).toBe('quarter');
    expect(normalizeEventTime({ value: '2015' }).precision).toBe('year');
    expect(normalizeEventTime({ value: '1990s' }).precision).toBe('decade');
  });

  it('accepts a label-only fuzzy time (era precision)', () => {
    const et = normalizeEventTime({ label: '大学时期' });
    expect(et).toMatchObject({ value: null, precision: 'era', label: '大学时期', approximate: true });
  });

  it('treats day precision as non-approximate by default, coarser as approximate', () => {
    expect(normalizeEventTime({ value: '2015-07-03' }).approximate).toBe(false);
    expect(normalizeEventTime({ value: '2015' }).approximate).toBe(true);
    // explicit override wins
    expect(normalizeEventTime({ value: '2015', approximate: false }).approximate).toBe(false);
  });
});

describe('parseEventTimeFromText (conservative)', () => {
  const now = new Date('2026-08-08T00:00:00Z');

  it('extracts a full date', () => {
    expect(parseEventTimeFromText('我在 2015-07-03 毕业了', { now })).toMatchObject({ value: '2015-07-03', precision: 'day' });
  });

  it('extracts 年+月 and 年+季节', () => {
    expect(parseEventTimeFromText('2015年7月开始创业', { now })).toMatchObject({ value: '2015-07', precision: 'month' });
    expect(parseEventTimeFromText('2018年夏天去了云南', { now })).toMatchObject({ value: '2018-05', precision: 'month' });
  });

  it('extracts a bare year and a decade', () => {
    expect(parseEventTimeFromText('2010年那会儿', { now })).toMatchObject({ value: '2010', precision: 'year' });
    expect(parseEventTimeFromText('1990s 的记忆', { now })).toMatchObject({ value: '1990s', precision: 'decade' });
  });

  it('returns null when there is no explicit past-time reference (avoids polluting "today" notes)', () => {
    expect(parseEventTimeFromText('今天心情不错，写了日报')).toBeNull();
    expect(parseEventTimeFromText('花了 2500 元买了个键盘', { now })).toBeNull(); // stray number, not a year
  });

  it('ignores implausible future years', () => {
    expect(parseEventTimeFromText('2099年的计划', { now })).toBeNull();
  });
});

describe('createEpisode + persistence', () => {
  it('createEpisode stores a normalized event_time (null when absent)', () => {
    const ep = createEpisode({ id: 'x', userId: U, type: 'milestone', contentRaw: 'hi', source: 'text' });
    expect(ep.event_time).toBeNull();
    const ep2 = createEpisode({ id: 'y', userId: U, type: 'milestone', contentRaw: 'hi', source: 'text', eventTime: { value: '2015' } });
    expect(ep2.event_time).toMatchObject({ value: '2015', precision: 'year' });
  });

  it('round-trips event_time through addEpisode + listEpisodes and can be patched/cleared', () => {
    const added = addEpisode(U, { type: 'key_event', contentRaw: '搬到北京', source: 'text', eventTime: { value: '2016-03' } });
    expect(added.event_time).toMatchObject({ value: '2016-03', precision: 'month' });

    const listed = listEpisodes(U, { includeExcluded: true, limit: 100 }).find((e) => e.id === added.id);
    expect(listed.event_time.value).toBe('2016-03');

    const patched = setEpisodeFlag(U, added.id, { event_time: { value: '2016-04-01' } });
    expect(patched.event_time).toMatchObject({ value: '2016-04-01', precision: 'day' });

    const cleared = setEpisodeFlag(U, added.id, { event_time: null });
    expect(cleared.event_time).toBeNull();
  });
});
