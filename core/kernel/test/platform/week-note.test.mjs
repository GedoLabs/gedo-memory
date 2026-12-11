// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * platform/week-note.mjs：「## 当前时间」里周的口径（12-06）。周一到周日；周日那天的「下周」是明天起的那一周。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weekRanges, weekNote } from '../../platform/week-note.mjs';
import * as platform from '../../platform/index.mjs';

test('周日：本周是刚过去的周一到今天，下周从明天起（12-06 那一跑的情形）', () => {
  const sunday = new Date('2026-12-06T02:00:00Z');   // 上海 12-06 10:00，周日
  assert.deepEqual(weekRanges('Asia/Shanghai', sunday), { thisWeek: ['2026-11-30', '2026-12-06'], nextWeek: ['2026-12-07', '2026-12-13'] });
  assert.match(weekNote('Asia/Shanghai', sunday), /下周是 2026-12-07 到 2026-12-13/);
});

test('周一与周六：本周都从这周一起', () => {
  assert.deepEqual(weekRanges('UTC', new Date('2026-12-07T12:00:00Z')).thisWeek, ['2026-12-07', '2026-12-13']);
  assert.deepEqual(weekRanges('UTC', new Date('2026-12-12T12:00:00Z')).nextWeek, ['2026-12-14', '2026-12-20']);
});

test('按账号时区的今天算：UTC 周日晚上在上海已是周一', () => {
  const at = new Date('2026-12-06T20:00:00Z');
  assert.deepEqual(weekRanges('UTC', at).thisWeek, ['2026-11-30', '2026-12-06']);
  assert.deepEqual(weekRanges('Asia/Shanghai', at).thisWeek, ['2026-12-07', '2026-12-13']);
});

test('跨年与非法时刻', () => {
  assert.deepEqual(weekRanges('UTC', new Date('2026-12-31T12:00:00Z')).nextWeek, ['2027-01-04', '2027-01-10']);
  assert.equal(weekNote('UTC', new Date('nope')), '');
});

test('平台门面导出', () => {
  assert.equal(platform.weekNote, weekNote);
});
