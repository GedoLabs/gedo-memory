// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 抽取的输出上限随输入放宽（evals/memory-bench/ASSESSMENT.md §2 D2 / §6.5 P7）。
 *
 * 要防的故障：`memory.extract` 的 1400 / `memory.review` 的 2600 是按「一轮几句话」定的。
 * 一条贴进来的长消息能抽出十几条事实，尾部被截断时 JSON 断在一半，宽容解析把它吞掉——
 * **不报错**，只是这一轮少了几条，没人知道。
 *
 * 两层：
 *   ① router.runTask 认调用方给的 maxTokens（假 provider 直接塞进 router.providers，不出网）；
 *   ② extract.service 按输入长度给：每 1k 字符 +400，上限 6000，不足 1k 与此前一样。
 *
 * Run: npx vitest run test/ported/extract-max-tokens.test.mjs
 *
 * ① 两条（LLMRouter.runTask 认调用方的 maxTokens、TASKS 注册表）不搬——路由器与任务表归内核 llm，记忆的路由器适配器把 opts 原样交给 host.kernel.llm；
 * 随之去掉只给 ① 用的 LLMRouter / TASKS 两个 import。
 */
import { describe, it, expect, vi } from 'vitest';

describe('② extract.service 按输入长度给上限', () => {
  it('extractionMaxTokens：<1k 不变，每 1k +400，封顶 6000', async () => {
    const { extractionMaxTokens } = await import('../../src/services/extract.service.mjs');
    expect(extractionMaxTokens('memory.extract', 300)).toBe(1400);
    expect(extractionMaxTokens('memory.extract', 999)).toBe(1400);
    expect(extractionMaxTokens('memory.extract', 5200)).toBe(1400 + 5 * 400);
    expect(extractionMaxTokens('memory.extract', 50_000)).toBe(6000);
    expect(extractionMaxTokens('memory.review', 6000)).toBe(2600 + 6 * 400);
  });

  it('analyzeMessage / analyzeConversation 把它交给 runTask', async () => {
    vi.resetModules();
    const seen = [];
    vi.doMock('../../src/llm/router.mjs', () => ({
      getLLMRouter: () => ({
        isAvailable: () => true,
        runTask: async (task, messages, opts) => {
          seen.push({ task, chars: String(messages[1]?.content || '').length, maxTokens: opts?.maxTokens });
          return { json: { should_extract: false, extractions: [] } };
        },
      }),
    }));
    const { analyzeMessage, analyzeConversation } = await import('../../src/services/extract.service.mjs');
    await analyzeMessage('short one', []);
    await analyzeMessage('x'.repeat(4500), []);
    await analyzeConversation('y'.repeat(3100));
    vi.doUnmock('../../src/llm/router.mjs');

    const [short, long, review] = seen;
    expect(short).toMatchObject({ task: 'memory.extract', maxTokens: 1400 });
    expect(long.task).toBe('memory.extract');
    expect(long.maxTokens).toBe(1400 + Math.floor(long.chars / 1000) * 400);
    expect(long.maxTokens).toBeGreaterThan(1400);
    expect(review.task).toBe('memory.review');
    expect(review.maxTokens).toBe(2600 + Math.floor(review.chars / 1000) * 400);
  });
});
