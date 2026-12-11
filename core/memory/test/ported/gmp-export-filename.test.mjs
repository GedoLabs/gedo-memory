// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `.gmp` 导出的文件名（12-08 回归 F1）：中文 / 日文显示名原来被滤成 `--2026-12-07.gmp`，日期按 UTC。
 * 现在：人名保留各国文字（空格标点并成一个 -，最多 32 个字，滤空了用 gedo）；日期按账号时区；
 * 响应头的 `filename="…"` 只放 ASCII（`asciiFilename`），全名走 `filename*`（见 domains/memory/routes.mjs）。
 */
import { describe, it, expect } from 'vitest';
import { packFileBase, packDateTag } from '../../src/gmp/exporter.mjs';

describe('packFileBase', () => {
  it('keeps Chinese and Japanese names instead of turning them into dashes', () => {
    expect(packFileBase('王小明')).toBe('王小明');
    expect(packFileBase('山田 太郎')).toBe('山田-太郎');
  });
  it('lowercases Latin names and folds spaces and punctuation into one dash', () => {
    expect(packFileBase('Alex Tan')).toBe('alex-tan');
    expect(packFileBase('  Alex  (Tan)! ')).toBe('alex-tan');
  });
  it('caps at 32 characters without a trailing dash', () => {
    const base = packFileBase('名'.repeat(40));
    expect([...base]).toHaveLength(32);
    expect(packFileBase(`${'a'.repeat(31)} b`)).toBe('a'.repeat(31));
  });
  it('falls back to gedo when nothing usable is left', () => {
    expect(packFileBase('')).toBe('gedo');
    expect(packFileBase(null)).toBe('gedo');
    expect(packFileBase('!!! ???')).toBe('gedo');
  });
});

describe('packDateTag', () => {
  // 2026-12-07T17:30Z ＝ 新加坡 12-08 01:30
  const now = new Date('2026-12-07T17:30:00Z');
  it('uses the account time zone', () => {
    expect(packDateTag(now, 'Asia/Singapore')).toBe('2026-12-08');
    expect(packDateTag(now, 'America/Los_Angeles')).toBe('2026-12-07');
  });
  it('falls back to UTC when the zone is missing or unknown', () => {
    expect(packDateTag(now)).toBe('2026-12-07');
    expect(packDateTag(now, 'Not/AZone')).toBe('2026-12-07');
  });
});
