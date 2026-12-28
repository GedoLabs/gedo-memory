// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 夜间巩固在生产上整夜失败（2026-10-19 / 20 两夜的日志，修复见 tasks.mjs / router.mjs / types.mjs）。
 *
 *   ① 模型交回一个词表外的枚举（`learning_style: "mixed"`）：只扔这一格，其余照收——此前整份更新抛掉；
 *   ② 撞了 maxTokens 的输出报「truncated at maxTokens」，不再伪装成「Expected ',' or '}'」的格式错误；
 *   ③ 巩固一族在廉价车道不先推理（noThink），整份画像有足够的输出预算。
 *
 * Run: npx vitest run test/ported/consolidation-llm-failures.test.mjs
 *
 * TASKS 换成 llm/tasks 适配器的 getTask 拼的本地表（适配器只给 getTask，条目与旧 TASKS 逐字相同）。② 整块（new LLMRouter、换 providers、
 * 撞 maxTokens 报 truncated）不搬——路由器、车道与截断判定归内核 llm（新树里记忆只有 getLLMRouter 门面）。
 */
import { describe, it, expect, vi, afterAll } from 'vitest';

const semanticReply = vi.hoisted(() => ({ json: null }));
vi.mock('../../src/llm/router.mjs', async (orig) => {
  const actual = await orig();
  return {
    ...actual,
    getLLMRouter: () => ({
      isAvailable: () => true,
      getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
      getProvider: () => null,
      runTask: async (taskId) => (taskId === 'memory.consolidate.semantic' ? { json: semanticReply.json } : { json: {} }),
    }),
  };
});
vi.mock('../../src/memory/embedding.mjs', () => ({
  embedText: async () => null,
  isEmbeddingAvailable: () => false,
  embedEpisode: async () => false,
}));

const { getTask } = await import('../../src/llm/tasks.mjs');
/** 旧 TASKS 的按 id 查表（适配器只给 getTask）。 */
const TASKS = new Proxy({}, { get: (_t, id) => getTask(id) });
await import('../helpers/ported-host.mjs');   // 夜里整理要看图鉴里哪几位标了「不让 AI 提起」，得先接上存储
const { sanitizeProfilePatch, validateProfile, createDefaultSemanticMemory } = await import('../../src/memory/types.mjs');
const { addEpisode, getProfile, updateProfile, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');
const { consolidateNightly } = await import('../../src/memory/consolidation.service.mjs');

const U = `consol-bad-${Date.now()}`;
afterAll(() => { wipeUserMemory(U); });

describe('① 个别坏值不再抛掉整份画像更新', () => {
  it('sanitizeProfilePatch 只去掉过不了闸的那几格，洗完能过 validateProfile', () => {
    const { patch, dropped } = sanitizeProfilePatch({
      core_identity: {
        profession: '设计师',
        personality: { big5: { O: 1.4, C: 0.5, E: 'high' } },
        cognition: { learning_style: 'mixed', reasoning_mode: 'mixed', decision_speed: 0.6 },
        communication: { preferred_tone: 'friendly', verbosity: 0.4 },
        traits: '好奇',
      },
      semantic_memory: { dimensions: { health: { summary: '跑步' }, hobbies: { summary: 'x' } }, milestone_events: 'none' },
    });
    expect(dropped.sort()).toEqual([
      'core_identity.cognition.learning_style', 'core_identity.communication.preferred_tone',
      'core_identity.personality.big5.E', 'core_identity.traits',
      'semantic_memory.dimensions.hobbies', 'semantic_memory.milestone_events',
    ]);
    expect(patch.core_identity.personality.big5).toEqual({ O: 1, C: 0.5 });         // 越界的夹回，不是扔掉
    expect(patch.core_identity.cognition).toEqual({ reasoning_mode: 'mixed', decision_speed: 0.6 });
    expect(patch.core_identity.profession).toBe('设计师');
    expect(validateProfile({ core_identity: patch.core_identity, semantic_memory: createDefaultSemanticMemory() }).valid).toBe(true);
    expect(validateProfile({ core_identity: {}, semantic_memory: patch.semantic_memory }).valid).toBe(true);
  });

  it('巩固：模型给了 learning_style "mixed"，职业与维度照样写进画像', async () => {
    updateProfile(U, { core_identity: { name: '阿青' } });
    addEpisode(U, { type: 'important_info', contentRaw: '我这个月开始做独立设计师了', source: 'text' });
    semanticReply.json = {
      core_identity: { profession: '独立设计师', cognition: { learning_style: 'mixed', reasoning_mode: 'intuitive' } },
      semantic_memory: { dimensions: { career: { summary: '转做独立设计师' } } },
      changes_summary: 'ok',
    };
    const r = await consolidateNightly(U);
    expect(r.success).toBe(true);
    const p = getProfile(U);
    expect(p.core_identity.profession).toBe('独立设计师');
    expect(p.core_identity.cognition.reasoning_mode).toBe('intuitive');
    expect(p.core_identity.cognition.learning_style ?? null).toBe(null);
    expect(p.semantic_memory.dimensions.career.summary).toBe('转做独立设计师');
  });
});

describe('③ 巩固一族的输出预算与推理开关', () => {
  it('整份画像有 ≥ 12000 的输出预算；巩固一族在廉价车道都不先推理', () => {
    expect(TASKS['memory.consolidate.semantic'].options.maxTokens).toBeGreaterThanOrEqual(12000);
    for (const id of ['memory.consolidate.semantic', 'memory.consolidate.working', 'memory.consolidate.quarterly', 'memory.entities.suggest', 'memory.records.suggest']) {
      expect(TASKS[id].route[0], id).toBe('cheap');
      expect(TASKS[id].options.noThink, id).toBe(true);
    }
  });
});
