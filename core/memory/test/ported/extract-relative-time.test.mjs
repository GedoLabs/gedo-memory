// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 相对时间折算成绝对日期（evals/memory-bench/ASSESSMENT.md §2 C1 / §6.5 P6）。
 *
 * 要防的故障：抽取器此前只在「文中有明确过去时间」才给 event_time，`parseEventTimeFromText`
 * 也只认绝对年月日——「last Tuesday」「两周前」「去年夏天」一律落空，时间轴只能按记下那天排。
 * 只改提示（schema 不动）：event_time 那一项告诉模型按「今天是 …」折算，并标 approximate。
 *
 * 「今天」取的是拨过的钟（评测回放把 Date 拨到会话日期）——这里用假时钟钉住两者是同一个值。
 * 日期本身在提示**末尾**那一块（E3：静态前缀要能跨用户 / 跨天缓存，见 test/extract-prompt-cache.test.mjs），
 * event_time 那一行指向末尾。
 *
 * Run: npx vitest run test/ported/extract-relative-time.test.mjs
 *
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const seen = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    runTask: async (task, messages) => {
      const blocks = messages[0]?._blocks || [];
      seen.push({ task, system: String(messages[0]?.content || ''), tail: String(blocks[blocks.length - 1]?.text || '') });
      return { json: { should_extract: false, extractions: [] } };
    },
  }),
}));

const { analyzeMessage, analyzeConversation } = await import('../../src/services/extract.service.mjs');

afterEach(() => { vi.useRealTimers(); seen.length = 0; });

function eventTimeLine(system) {
  return system.split('\n').find((l) => l.includes('"event_time"')) || '';
}

describe('P6 event_time 按今天折算相对时间', () => {
  it('memory.extract：event_time 那一行带上拨好的今天与折算要求', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2023-05-20T10:00:00Z'));
    await analyzeMessage('I went to the dentist last Tuesday', [], { timezone: 'UTC', language: 'en' });
    const call = seen.find((s) => s.task === 'memory.extract');
    const line = eventTimeLine(call.system);
    expect(line).toContain('提示末尾给出的「今天」');
    expect(call.tail).toContain('今天是 2023-05-20');
    expect(line).toContain('last Tuesday');
    expect(line).toContain('两周前');
    expect(line).toContain('去年夏天');
    expect(line).toContain('approximate 填 true');
  });

  it('memory.review：同一句', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2023-05-20T10:00:00Z'));
    await analyzeConversation('user: two weeks ago I started a new job', { timezone: 'UTC', language: 'en' });
    const call = seen.find((s) => s.task === 'memory.review');
    const line = eventTimeLine(call.system);
    expect(line).toContain('提示末尾给出的「今天」');
    expect(call.tail).toContain('今天是 2023-05-20');
    expect(line).toContain('相对时间');
    expect(line).toContain('approximate 填 true');
  });

  it('「今天」按账号时区算：新加坡的早上七点还是 UTC 的前一天深夜', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2023-05-19T23:30:00Z'));
    await analyzeMessage('yesterday I adopted a cat', [], { timezone: 'Asia/Singapore', language: 'en' });
    expect(seen[0].tail).toContain('今天是 2023-05-20');
  });
});
