// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「最近一次整理」恒空：整理日志行写的是 `timestamp`，
 * 双端五处读 `at || created_at`。getConsolidationLogs 在出口补 `at`，诊断接口与整理日志接口同吃这一处。
 *
 */
import { describe, it, expect, afterAll } from 'vitest';
import { appendConsolidationLog, getConsolidationLogs, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';

const U = `consol-log-at-${Date.now()}`;
afterAll(() => wipeUserMemory(U));

describe('整理日志出口带 at', () => {
  it('新写的一行能按 at 读到时间，且与 timestamp 相同；最新的排第一', () => {
    appendConsolidationLog(U, { level: 'session', episodesProcessed: 3 });
    appendConsolidationLog(U, { level: 'nightly', episodesProcessed: 9 });
    const [latest, older] = getConsolidationLogs(U, { limit: 5 });
    expect(latest.level).toBe('nightly');
    expect(latest.at).toBeTruthy();
    expect(latest.at).toBe(latest.timestamp);
    expect(Number.isNaN(Date.parse(latest.at))).toBe(false);
    expect(older.at).toBe(older.timestamp);
  });

  it('没有日志时仍是空数组（诊断接口落成 null）', () => {
    expect(getConsolidationLogs(`${U}-none`)).toEqual([]);
  });
});
