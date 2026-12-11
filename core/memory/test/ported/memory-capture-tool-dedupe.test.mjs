// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一句话别存成两份（10-06 web 走查 I5）。
 *
 * 那一次：英文账号说「顺便说一下我自己：我在新加坡做产品经理，老婆叫小雨，每周三晚上打羽毛球，
 * 对花生过敏。」——对话模型调 capture_memory 存了一条中文第三人称的总述，后台抽取又存了四条
 * 英文第一人称的分条，同一件事两份、语言人称不一致。
 *
 * 钉两件事：
 *  ① capture_memory 只接「明确要你记住」的；顺带说起的交给后台抽取（与 create_task 同一个分工），
 *     调用时按账号语言、第一人称写；
 *  ② 它真调了的那一轮，存下的原文排在抽取器「已记录在案」的最前面，抽取器不再存第二份。
 *
 * Run: npx vitest run test/ported/memory-capture-tool-dedupe.test.mjs
 *
 * （建账号落在假端口种子上）；① 两条（buildSystemPrompt / getAvailableTools 的工具准则文案）不搬——系统提示与工具说明归 chat。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';

const seen = [];
vi.mock('../../src/services/extract.service.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    analyzeMessage: vi.fn(async (_msg, _ctx, opts) => {
      seen.push(opts);
      return { should_extract: false, extractions: [] };
    }),
  };
});

const { Store } = await import('../helpers/ported-host.mjs');
const { _postProcessTurn } = await import('../../src/services/conversation.service.mjs');

const store = Store();
const users = [];
const mkUser = (lang) => {
  const u = store.createUser({ email: `capdedupe-${lang}-${Math.random().toString(36).slice(2, 8)}@example.com` });
  store.updateSettings(u.id, { language: lang, timezone: 'Asia/Singapore' });
  users.push(u);
  return u;
};
afterAll(async () => { for (const u of users) await store.wipeUser(u.id); });

describe('② 工具存下的原文进抽取器的「已记录在案」', () => {
  it('排在最前面、原文不压缩', async () => {
    const u = mkUser('en');
    seen.length = 0;
    await _postProcessTurn(u, '帮我记一下：我对花生过敏', [], {
      toolCapturedMemories: ['I am allergic to peanuts.'],
      conversationId: 'conv-x', turnId: 'turn-x',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].knownItems[0]).toBe('I am allergic to peanuts.');
  });

  it('没调工具的轮次照旧', async () => {
    const u = mkUser('en');
    seen.length = 0;
    await _postProcessTurn(u, 'I moved to Singapore last year', [], { conversationId: 'conv-y', turnId: 'turn-y' });
    expect(seen).toHaveLength(1);
    expect(seen[0].knownItems ?? []).not.toContain('I am allergic to peanuts.');
  });
});
