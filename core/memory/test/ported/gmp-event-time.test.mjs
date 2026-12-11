// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * GMP round-trip for episode.event_time (PHASE_2026-08 §2.1 / §9).
 * Run: npx vitest run test/ported/gmp-event-time.test.mjs
 *
 */

import { describe, it, expect } from 'vitest';
import { pcpEpisodeToGmpEpisode } from '../../src/gmp/pcp-mapping.mjs';
import { normalizeEventTime } from '../../src/memory/types.mjs';

describe('GMP event_time mapping', () => {
  it('exports a normalized event_time on the episode line', () => {
    const gmp = pcpEpisodeToGmpEpisode({
      id: '00000000-0000-4000-8000-000000000001',
      type: 'key_event',
      content_raw: '2015年夏天大学毕业',
      created_at: '2026-01-01T00:00:00.000Z',
      event_time: { value: '2015-05', precision: 'month', label: '2015年夏天', approximate: true },
    });
    expect(gmp.event_time).toEqual({
      value: '2015-05',
      precision: 'month',
      label: '2015年夏天',
      approximate: true,
    });
  });

  it('omits event_time when missing / empty', () => {
    const gmp = pcpEpisodeToGmpEpisode({
      id: '00000000-0000-4000-8000-000000000002',
      type: 'important_info',
      content_raw: '普通笔记',
      created_at: '2026-01-01T00:00:00.000Z',
      event_time: null,
    });
    expect(gmp.event_time).toBeUndefined();
  });

  it('normalizeEventTime accepts GMP-shaped payload', () => {
    const et = normalizeEventTime({
      value: '2015-07-03',
      precision: 'day',
      label: null,
      approximate: false,
    });
    expect(et).toMatchObject({ value: '2015-07-03', precision: 'day', approximate: false });
  });
});
