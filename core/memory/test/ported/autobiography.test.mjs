// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Autobiography engine tests (rule-based path, no LLM).
 *
 * Verifies chapters are cut by era and ordered chronologically over event_time,
 * with created_at fallback. Isolated to a throwaway memory user.
 *
 * Run: npx vitest run test/ported/autobiography.test.mjs
 *
 */

import { describe, it, expect, afterAll } from 'vitest';
import { addEpisode, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { generateAutobiography, getAutobiography } from '../../src/memory/engines/autobiography-engine.mjs';

const U = `autobio-test-${Date.now()}`;
afterAll(() => wipeUserMemory(U));

describe('Autobiography engine (rules)', () => {
  it('returns an empty doc when there are no memories', async () => {
    const doc = await generateAutobiography(U, { useLLM: false });
    expect(doc.empty).toBe(true);
    expect(doc.chapters).toEqual([]);
    expect(doc.source).toBe('rules');
  });

  it('builds chronological era chapters over event_time', async () => {
    addEpisode(U, { type: 'milestone', contentRaw: '上了大学', source: 'text', eventTime: { value: '2008', precision: 'year' } });
    addEpisode(U, { type: 'key_event', contentRaw: '第一份工作', source: 'text', eventTime: { value: '2013-07', precision: 'month' } });
    addEpisode(U, { type: 'milestone', contentRaw: '结婚', source: 'text', eventTime: { value: '2016', precision: 'year' } });
    addEpisode(U, { type: 'key_event', contentRaw: '很小的时候搬过家', source: 'text', eventTime: { label: '童年', precision: 'era' } });

    const doc = await generateAutobiography(U, { useLLM: false });
    expect(doc.empty).toBe(false);
    expect(doc.episode_count).toBe(4);
    expect(doc.chapters.length).toBeGreaterThanOrEqual(2);

    // Concrete-year chapters come before the fuzzy/era bucket, ascending in time.
    const periods = doc.chapters.map((c) => c.period);
    const firstConcrete = periods.find((p) => p);
    expect(firstConcrete).toContain('2008'); // earliest concrete-year chapter (2005–2009 bucket, only 2008 present)
    // Era bucket (label-only) is last and has a null period.
    expect(doc.chapters[doc.chapters.length - 1].period).toBeNull();

    // Body contains the memory content.
    const allBodies = doc.chapters.map((c) => c.body).join('\n');
    expect(allBodies).toContain('上了大学');
    expect(allBodies).toContain('童年'); // label surfaced on the era item
  });

  it('persists and can be read back via getAutobiography', async () => {
    const cached = getAutobiography(U);
    expect(cached).not.toBeNull();
    expect(cached.episode_count).toBe(4);
  });
});
