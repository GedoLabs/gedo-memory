// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 抽出来的记忆用用户自己的口吻写（2026-09-28 发布片第二幕实拍）。
 *
 * 待确认页上是「The user wants to run a half marathon next March.」—— 点「Remember this」之后它就原样进时间轴，
 * 而时间轴上别的记忆都是「I run three mornings a week, and my knee has been fine since.」。抽取提示词只说了
 * 输出语言，没说口吻。这里锁住：memory.extract 与 memory.review 两条提示词都带上第一人称的要求。
 *
 * Run: npx vitest run test/ported/extract-voice.test.mjs
 *
 */
import { describe, it, expect, vi } from 'vitest';

const seen = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    runTask: async (task, messages) => {
      seen.push({ task, system: messages[0].content });
      return { content: '{"should_extract":false,"extractions":[]}', json: { should_extract: false, extractions: [] } };
    },
  }),
}));

const { analyzeMessage } = await import('../../src/services/extract.service.mjs');

describe('抽取提示词：memory 的 content 用第一人称', () => {
  it('memory.extract：英文账号写 I，不写 The user', async () => {
    seen.length = 0;
    await analyzeMessage('I want to run a half marathon next March.', [], { language: 'en' });
    const sys = seen.find((s) => s.task === 'memory.extract')?.system || '';
    expect(sys).toContain('口吻');
    expect(sys).toContain('英文用 I');
    expect(sys).toContain('The user…');
  });

  it('中文、日文账号同一条', async () => {
    seen.length = 0;
    await analyzeMessage('我想明年三月跑个半马。', [], { language: 'zh' });
    await analyzeMessage('来年の3月にハーフマラソンを走りたい。', [], { language: 'ja' });
    for (const s of seen.filter((x) => x.task === 'memory.extract')) {
      expect(s.system).toContain('中文用「我」');
      expect(s.system).toContain('ユーザーは…');
    }
  });
});
