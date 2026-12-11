// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 临时产物不进记忆。
 *
 * 这条规则之所以需要测试守着，理由与 resolveAutoAcceptEnabled 那条一样：它是一条
 * **没有人会在日常开发中想起来的红线**。抽取器读上下文是对的，模型写交付物是对的，
 * 两件对的事凑在一起就会把编造的履历写进画像——只有断言能拦住它被顺手改回去。
 *
 * Run: npx vitest run test/ported/ephemeral-not-memory.test.mjs
 *
 * 「接线断言」里「落库处给助手消息算标记」一条（读 domains/chat/orchestrator.mjs）不搬——助手消息落库归 chat。
 */
import { describe, it, expect } from 'vitest';
import {
  EPHEMERAL_REASONS,
  EPHEMERAL_TOOLS,
  normalizeReason,
  markEphemeral,
  detectEphemeralReason,
  ephemeralReasonOf,
  isEphemeralMessage,
  stripEphemeralContext,
  assertNotEphemeral,
} from '../../src/memory/ephemeral.mjs';

describe('ephemeral · 成因枚举', () => {
  it('七个成因固定，且都在枚举里', () => {
    // parallel_world：Gedo 分身世界里的东西
    expect(EPHEMERAL_REASONS).toEqual([
      'deliverable', 'plan_breakdown', 'card_state', 'skill_doc', 'quiz', 'draft', 'parallel_world',
    ]);
    expect(Object.isFrozen(EPHEMERAL_REASONS)).toBe(true);
  });

  it('非法成因回落 draft，而不是抛错或丢标记', () => {
    expect(normalizeReason('nonsense')).toBe('draft');
    expect(normalizeReason(undefined)).toBe('draft');
    expect(normalizeReason(null)).toBe('draft');
    expect(normalizeReason('quiz')).toBe('quiz');
  });

  it('markEphemeral 不改入参', () => {
    const meta = { tools: [{ name: 'x' }] };
    const marked = markEphemeral(meta, 'deliverable');
    expect(marked).toEqual({ tools: [{ name: 'x' }], ephemeral: 'deliverable' });
    expect(meta.ephemeral).toBeUndefined();
    expect(markEphemeral(undefined, 'quiz')).toEqual({ ephemeral: 'quiz' });
  });
});

describe('ephemeral · 成因判定', () => {
  it('交付物工具命中 → deliverable', () => {
    expect(detectEphemeralReason({
      turnTools: [{ name: 'skill_deliverable', result: { success: true } }],
      text: '张三，10 年产品经验，曾任 X 公司 CTO。',
    })).toBe('deliverable');
  });

  it('目标拆解命中 → plan_breakdown', () => {
    expect(detectEphemeralReason({
      turnTools: [{ name: 'plan_goal', result: { success: true } }], text: '里程碑一：…',
    })).toBe('plan_breakdown');
  });

  it('工具明确失败则不算产物（那一轮什么都没产出）', () => {
    expect(detectEphemeralReason({
      turnTools: [{ name: 'skill_deliverable', result: { success: false } }], text: '抱歉，没能生成。',
    })).toBeNull();
  });

  it('result 缺省视为成功——卡已经发给用户了，正文就是产物', () => {
    expect(detectEphemeralReason({ turnTools: [{ name: 'plan_goal' }], text: '拆解如下' }))
      .toBe('plan_breakdown');
  });

  it('卡片围栏 → card_state（含中和后的残留）', () => {
    expect(detectEphemeralReason({ text: '好的。\n```gedo:card:v1\n{"card_type":"task_adjust"}\n```' }))
      .toBe('card_state');
    expect(detectEphemeralReason({ text: '好的。\n⟦card-fence⟧\n{...}' })).toBe('card_state');
  });

  it('技能说明书定界 → skill_doc', () => {
    expect(detectEphemeralReason({ text: '--- skill start ---\n照着做…\n--- skill end ---' }))
      .toBe('skill_doc');
  });

  it('普通回复不是临时产物', () => {
    expect(detectEphemeralReason({ text: '明白了，那我们下周再聊。' })).toBeNull();
    expect(detectEphemeralReason({})).toBeNull();
  });

  it('工具信号优先于正文形状', () => {
    expect(detectEphemeralReason({
      turnTools: [{ name: 'skill_deliverable', result: { success: true } }],
      text: '```gedo:card:v1\n{}\n```',
    })).toBe('deliverable');
  });

  it('EPHEMERAL_TOOLS 的每个成因都在枚举内', () => {
    for (const reason of Object.values(EPHEMERAL_TOOLS)) {
      expect(EPHEMERAL_REASONS).toContain(reason);
    }
  });
});

describe('ephemeral · 消息判定', () => {
  it('显式标记优先', () => {
    expect(ephemeralReasonOf({ role: 'assistant', content: '普通文本', metadata: { ephemeral: 'quiz' } }))
      .toBe('quiz');
    expect(ephemeralReasonOf({ role: 'assistant', content: 'x', metadata: { ephemeral: true } }))
      .toBe('draft');
  });

  it('无标记的存量消息退回形状识别（标记上线前的老会话仍在窗口里）', () => {
    expect(ephemeralReasonOf({ role: 'assistant', content: '```gedo:card:v1\n{}\n```' }))
      .toBe('card_state');
  });

  it('用户消息永不算临时产物——哪怕他在念一段草稿', () => {
    expect(ephemeralReasonOf({ role: 'user', content: '```gedo:card:v1\n{}\n```' })).toBeNull();
    expect(ephemeralReasonOf({ role: 'user', content: 'x', metadata: { ephemeral: 'deliverable' } }))
      .toBeNull();
    expect(isEphemeralMessage({ role: 'user', content: '--- skill start ---' })).toBe(false);
  });

  it('非对象输入不炸', () => {
    expect(ephemeralReasonOf(null)).toBeNull();
    expect(ephemeralReasonOf(undefined)).toBeNull();
    expect(ephemeralReasonOf('string')).toBeNull();
  });
});

describe('ephemeral · 抽取上下文过滤', () => {
  it('摘掉产物、保留其余，顺序不变', () => {
    const messages = [
      { role: 'user', content: '帮我写份简历' },
      { role: 'assistant', content: '张三，10 年产品经验，曾任 X 公司 CTO。', metadata: { ephemeral: 'deliverable' } },
      { role: 'user', content: '我其实是做后端的，改一下' },
      { role: 'assistant', content: '好的，已改。' },
    ];
    const { messages: kept, dropped } = stripEphemeralContext(messages);
    expect(kept.map(m => m.content)).toEqual([
      '帮我写份简历', '我其实是做后端的，改一下', '好的，已改。',
    ]);
    expect(dropped).toEqual([{ index: 1, reason: 'deliverable' }]);
  });

  it('编造的履历不再出现在抽取上下文里（本条即决策 8 的验收）', () => {
    const fabricated = '张三，10 年产品经验，曾任 X 公司 CTO，主导过三次 IPO。';
    const { messages: kept } = stripEphemeralContext([
      { role: 'user', content: '帮我写份简历' },
      { role: 'assistant', content: fabricated, metadata: { ephemeral: 'deliverable' } },
    ]);
    expect(kept.some(m => m.content.includes('CTO'))).toBe(false);
  });

  it('普通对话一条不丢——过滤不能顺手削掉抽取质量', () => {
    const messages = [
      { role: 'user', content: '我下周要去新加坡' },
      { role: 'assistant', content: '是出差还是搬过去？' },
      { role: 'user', content: '搬过去，EP 批了' },
    ];
    const { messages: kept, dropped } = stripEphemeralContext(messages);
    expect(kept).toHaveLength(3);
    expect(dropped).toHaveLength(0);
  });

  it('非数组输入返回空，不抛', () => {
    expect(stripEphemeralContext(null)).toEqual({ messages: [], dropped: [] });
    expect(stripEphemeralContext(undefined).messages).toEqual([]);
  });
});

describe('ephemeral · 写入侧硬闸', () => {
  it('带标记的写入一律抛，不静默丢', () => {
    expect(() => assertNotEphemeral({ ephemeral: 'deliverable' }))
      .toThrow(/ephemeral content \(deliverable\)/);
    expect(() => assertNotEphemeral({ ephemeral: true })).toThrow(/ephemeral content \(draft\)/);
    expect(() => assertNotEphemeral({ contentStruct: { ephemeral: 'quiz' } }))
      .toThrow(/ephemeral content \(quiz\)/);
  });

  it('未标记的正常写入放行', () => {
    expect(() => assertNotEphemeral({})).not.toThrow();
    expect(() => assertNotEphemeral()).not.toThrow();
    expect(() => assertNotEphemeral({ ephemeral: false })).not.toThrow();
    expect(() => assertNotEphemeral({ ephemeral: null })).not.toThrow();
    expect(() => assertNotEphemeral({ contentStruct: { summary: '正常摘要' } })).not.toThrow();
  });

  it('captureMemory 在建任何记录之前就拦下（store 一次都没被碰）', async () => {
    const { captureMemory } = await import('../../src/memory/capture.mjs');
    let touched = false;
    const store = { createMemoryItem() { touched = true; return {}; } };
    expect(() => captureMemory({
      store, userId: 'u1', type: 'important_info', contentRaw: '编造的履历',
      source: 'auto_extract', ephemeral: 'deliverable',
    })).toThrow(/ephemeral content/);
    expect(touched).toBe(false);
  });
});

describe('ephemeral · 接线断言', () => {
  it('抽取管线在调 analyzeMessage 前过滤（源码级断言）', async () => {
    const fs = await import('node:fs/promises');
    const src = await fs.readFile(
      new URL('../../src/services/conversation.service.mjs', import.meta.url), 'utf8');
    // 过滤必须发生在抽取调用之前，且抽取吃的是过滤后的数组。
    const stripAt = src.indexOf('stripEphemeralContext(conversationMessages)');
    const callAt = src.indexOf('analyzeMessage(newMessage, extractionContext');
    expect(stripAt).toBeGreaterThan(-1);
    expect(callAt).toBeGreaterThan(stripAt);
    // 旧写法（直接把原始历史喂进去）不得复活。
    expect(src).not.toContain('analyzeMessage(newMessage, conversationMessages');
  });
});
