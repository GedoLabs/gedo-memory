// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, it, expect, vi } from 'vitest';

// 抽取器换成桩（不连模型）：每句都抽出一条待办；真实的分流、去重、落候选照旧跑
vi.mock('../src/services/extract.service.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  analyzeMessage: vi.fn(async (msg) => ({ should_extract: true, extractions: [{ kind: 'todo', title: `待办：${String(msg).slice(0, 20)}`, due_date: '2026-11-05', confidence: 0.9 }] })),
}));
import { createRealTestHost } from './helpers/real-host.mjs';
import { createApi } from '../api.mjs';
import { createAfterTurn, countCitations } from '../after-turn.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { getMemoryStore } from '../src/memory/store/index.mjs';
import { flushEpisodeUsage } from '../src/memory/memory-file.service.mjs';

describe('afterTurn：引用率与被引用的情节各记一笔（旧 domains/chat/orchestrator.mjs done 段，11-03 chat 车道交过来）', () => {
  it('没注入情节层的轮次不算分母；注入了、正文有 [M#] 才算引用；只认本轮真注入过的编号', async () => {
    const t = await createRealTestHost();
    const prev = process.env.MEMORY_TIER_SWEEP;
    process.env.MEMORY_TIER_SWEEP = 'on';
    try {
      const api = createApi(t.host);
      const { episode } = api['capture.write']({ userId: 'at-u', type: 'important_info', contentRaw: '我住在杭州', writeOrigin: 'test' });
      const hook = createAfterTurn(t.host);
      expect(countCitations({ userId: 'at-u', hints: {} }, { text: '你好 [M1]' })).toEqual({ eligible: false, cited: false, ids: [] });
      const turn = { userId: 'at-u', hints: { memory: { items: [{ ref: 'M1', id: episode.id }] } } };
      const r = countCitations(turn, { text: '你住在杭州 [M1]，还提到了 [M9]' });
      expect(r.eligible).toBe(true);
      expect(r.cited).toBe(true);
      expect(r.ids).toEqual([episode.id]);
      await hook(turn, { text: '[M1]' }, { emit: () => {} });
      flushEpisodeUsage(); // 旧树就是攒一批再落盘（USAGE_FLUSH_MS）；测试里直接落
      const ep = getMemoryStore().listEpisodes('at-u', { limit: 5 }).find((e) => e.id === episode.id);
      expect(Number(ep?.cited_count ?? 0)).toBe(2); // countCitations 一次 + 钩子一次
    } finally {
      if (prev === undefined) delete process.env.MEMORY_TIER_SWEEP; else process.env.MEMORY_TIER_SWEEP = prev;
      unbindHost(); t.cleanup();
    }
  });
});

describe('afterTurn：引用认 chat 真实的 hints 形状', () => {
  it('hints.memory.context.layers.episodic.items（chat 编排器预取的 context.build 结果）也算注入过', () => {
    const turn = { userId: 'at-h', hints: { memory: { context: { layers: { episodic: { items: [{ ref: 'M1', id: 'ep_1' }] } } }, memoryMode: 'standard' } } };
    expect(countCitations(turn, { text: '你说过 [M1]' })).toMatchObject({ eligible: true, cited: true });
    expect(countCitations({ userId: 'at-h', hints: { memory: { context: { layers: {} } } } }, { text: '[M1]' })).toMatchObject({ eligible: false });
  });
});

describe('afterTurn：回合后抽记忆（旧 conversation.service _postProcessTurn，原样搬进 src/services/conversation.service.mjs）', () => {
  const turnOf = (over = {}) => ({ userId: 'at-x', turnId: 'turn-1', conversationId: 'conv-1', channel: 'text', lang: 'zh', message: { text: '提醒我明天交报告' }, history: [], ...over });

  it('toolFacts 只收成功的工具结果，口径同旧工具环', async () => {
    const { toolFacts } = await import('../after-turn.mjs');
    const f = toolFacts([
      { name: 'create_task', result: { success: true, task: { title: '交报告' } } },
      { name: 'create_goal', result: { success: false, goal: { title: '没成的目标' } } },
      { name: 'plan_goal', result: { success: true, goal_title: '半马完赛' } },
      { name: 'record_upsert', result: { success: true, draft_titles: ['午饭 42', ''] } },
      { name: 'capture_memory', result: { success: true, memory: { content_raw: 'x'.repeat(300) } } },
      { name: 'forget_memory', result: { success: true, forgotten_contents: ['旧地址'] } },
      // 对话操作写下的（改了一条、填了基础事实、加了一段日子……）：直给的、经 run_gedo_action 的、等着点头的都算
      { name: 'update_memory', result: { success: true, memory: { id: 'e9' }, on_record: [{ id: 'e9', text: '香菜现在能吃了' }] } },
      { name: 'run_gedo_action', result: { success: true, pending_confirmation: true, on_record: [{ text: '现居：无锡' }, { text: '现在在做：产品设计' }, {}, null] } },
      { name: 'update_memory', result: { success: false, on_record: [{ text: '没改成的' }] } },
      { name: 'web_search', result: { success: true, on_record: '不是一份单子' } },
    ]);
    expect([...f.toolCreatedTitles].length).toBe(3);
    expect(f.toolCapturedMemories).toEqual(['x'.repeat(200), '香菜现在能吃了', '现居：无锡', '现在在做：产品设计']);
    expect(f.forgottenContents).toEqual(['旧地址']);
  });

  it('postProcessOpts：turn / outcome / persisted → 旧第 4 参', async () => {
    const { postProcessOpts } = await import('../after-turn.mjs');
    const o = postProcessOpts(turnOf({ mode: { memory: 'temporary' } }), { status: 'done', text: '好的', toolCalls: [], persisted: { userMessageId: 'm1', assistantMessageId: 'm2', ephemeral: { kind: 'draft' } } });
    expect(o).toMatchObject({ conversationId: 'conv-1', turnId: 'turn-1', memoryMode: 'temporary', assistantText: '好的', userMessageId: 'm1', assistantMessageId: 'm2', assistantEphemeral: { kind: 'draft' } });
    expect(postProcessOpts(turnOf(), {})).toMatchObject({ memoryMode: 'standard', assistantText: '', userMessageId: null });
  });

  it('只跑文字回合里正常结束的；候选经 ctx.emit 流出去；暂停记忆时一个都不出', async () => {
    const t = await createRealTestHost();
    try {
      const hook = createAfterTurn(t.host);
      const { extractAfterTurn } = await import('../after-turn.mjs');
      expect(await extractAfterTurn(turnOf({ channel: 'voice' }), { status: 'done', text: '' })).toEqual([]);
      expect(await extractAfterTurn(turnOf(), { status: 'aborted', text: '' })).toEqual([]);
      const emitted = [];
      const cands = await extractAfterTurn(turnOf(), { status: 'done', text: '好的' }, { emit: (type, payload) => emitted.push({ type, payload }) });
      expect(cands).toHaveLength(1);
      expect(cands[0]).toMatchObject({ kind: 'task', status: 'pending', title: '待办：提醒我明天交报告', due_date: '2026-11-05' });
      expect(emitted.map((e) => e.payload.memory_candidate)).toEqual(cands);
      // 本轮工具已经建过同名待办：不再出候选（旧 toolCreatedTitles 去重）
      const again = await extractAfterTurn(turnOf({ turnId: 'turn-3', message: { text: '再说一遍' } }), { status: 'done', text: '', toolCalls: [{ name: 'create_task', result: { success: true, task: { title: '待办：再说一遍' } } }] });
      expect(again).toEqual([]);
      expect(emitted.every((e) => e.type === 'memory_candidate')).toBe(true);
      t.ports.identity.patchSettings('at-x', { privacy_settings: { pause_memory: true } });
      const none = [];
      await hook(turnOf({ turnId: 'turn-2' }), { status: 'done', text: '好的' }, { emit: (type, payload) => none.push(payload) });
      expect(none).toEqual([]);
    } finally { unbindHost(); t.cleanup(); }
  });
});
