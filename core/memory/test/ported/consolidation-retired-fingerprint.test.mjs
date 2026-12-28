// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 决策指纹不进巩固提示词。
 *
 * 平行人生认领写进来的 personality.decision_fingerprint 只存不用：context-builder 不渲染
 * （test/sim-bridge-v2.test.mjs 守着），巩固把整份 core_identity 当 JSON 交给模型——这里守的是
 * 那条旁路：模型看不到它，就推不出「押注型」之类的特质再流回主对话；写回走合并，存着的那份不动。
 *
 * LLM 与嵌入由测试替换。Run: npx vitest run test/ported/consolidation-retired-fingerprint.test.mjs
 *
 */
import { describe, it, expect, vi, afterAll } from 'vitest';

const calls = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    getProvider: () => null,
    runTask: async (taskId, messages) => {
      calls.push({ taskId, text: messages.map(m => String(m?.content || '')).join('\n') });
      if (taskId === 'memory.consolidate.semantic') {
        // 模型照提示词的形状交回 personality：只有 big5 / mbti，没有指纹
        return { json: {
          core_identity: { personality: { big5: { O: 0.7, C: 0.5, E: 0.4, A: 0.6, N: 0.3 }, mbti_proxy: 'INTJ' } },
          changes_summary: 'ok',
          core_identity_changed: true,
        } };
      }
      return { json: {} };
    },
  }),
}));
vi.mock('../../src/memory/embedding.mjs', () => ({
  embedText: async () => null,
  isEmbeddingAvailable: () => false,
  embedEpisode: async () => false,
}));

await import('../helpers/ported-host.mjs');   // 夜里整理要看图鉴里哪几位标了「不让 AI 提起」，得先接上存储
const { addEpisode, getProfile, updateProfile, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');
const { consolidateNightly } = await import('../../src/memory/consolidation.service.mjs');

const U = `consol-fp-${Date.now()}`;
afterAll(() => { wipeUserMemory(U); });

describe('巩固提示词不带决策指纹（Q45）', () => {
  it('模型看不到指纹；巩固写回后指纹原样留在画像里', async () => {
    const fingerprint = { axes: { risk: 0.6, change: -0.3 }, style: 'decisive', source: 'parallel_you' };
    updateProfile(U, { core_identity: { name: '阿青', personality: { mbti_proxy: 'ENTP', decision_fingerprint: fingerprint } } });
    addEpisode(U, { type: 'decision', contentRaw: '决定下个月开始每周跑三次步', source: 'text' });

    const r = await consolidateNightly(U);
    expect(r.success).toBe(true);

    const semantic = calls.find(c => c.taskId === 'memory.consolidate.semantic');
    expect(semantic).toBeTruthy();
    expect(semantic.text).not.toContain('decision_fingerprint');
    expect(semantic.text).not.toContain('parallel_you');
    // 同处的其它字段照常给模型看
    expect(semantic.text).toContain('ENTP');
    expect(semantic.text).toContain('阿青');

    const personality = getProfile(U).core_identity.personality;
    expect(personality.decision_fingerprint).toMatchObject(fingerprint);
    expect(personality.mbti_proxy).toBe('INTJ');
  });
});
