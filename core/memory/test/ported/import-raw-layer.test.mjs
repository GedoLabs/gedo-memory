// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 导入的聊天进原文层、按那天的日期抽：
 *   ① 解析器带逐条消息与时刻；分块按消息边界、每块记第一条的时刻；
 *   ② 抽取提示写明「这段对话发生在那天」，候选带 said_at；收下后碎片的记下时间是那天；
 *   ③ 原文层收下整份导入：条目带原本的时刻与 source_id、一问一答成轮，检索找得回；向量后台补得上；
 *   ④ 删来源连原文一起清。
 *
 * Run: npx vitest run test/ported/import-raw-layer.test.mjs
 *
 * ②③④ 那一条 it.skip（待修（适配器））：假端口 quota.entitlementsForTier 给的提取上限是 null，引擎 ingest-budget 当 0 算，
 * 来源一块都不抽就收尾（stats.throttle_reason = monthly_cap），模型一次没调；① 照跑。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';

const prompts = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    runTask: async (taskId, messages) => {
      prompts.push({ taskId, system: messages?.[0]?.content || '', text: messages?.[1]?.content || '' });
      const text = messages?.[1]?.content || '';
      const items = [{ kind: 'memory', type: 'important_info', content: text.includes('杭州') ? '打算下个月搬去杭州' : '喜欢周末徒步', confidence: 0.9 }];
      return { json: items, content: JSON.stringify(items) };
    },
  }),
}));
const CONCEPTS = [['hangzhou', '杭州'], ['hiking', '徒步'], ['zebra']];
const vec = (t) => { const s = String(t).toLowerCase(); const v = CONCEPTS.map((ws) => (ws.some((w) => s.includes(w)) ? 1 : 0)); v.push(0.05); return v; };
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async (q) => vec(q),
    embedTextBatch: async (texts) => texts.map(vec),
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: CONCEPTS.length + 1, created_at: new Date().toISOString(), source_hash: null }),
    embedEpisode: async () => false,
  };
});

const { Store } = await import('../helpers/ported-host.mjs');
const SourceStore = await import('../../src/memory/source-store.mjs');
const { runSourceIngest } = await import('../../src/services/source-pipeline.service.mjs');
const { parseChatGPTConversations } = await import('../../src/services/source-parsers/chat/chatgpt.mjs');
const { chunkConversations } = await import('../../src/memory/chunking.mjs');
const { listRawEntries, embedRawForSource, searchRawByVector } = await import('../../src/memory/raw-layer.mjs');
const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { processCaptureDecisions } = await import('../../src/memory/inbox.service.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
const U = (tag) => {
  const u = store.createUser({ email: `impraw-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com` });
  store.updateSettings(u.id, { language: 'zh', timezone: 'UTC' });
  users.push(u);
  return u;
};
afterAll(async () => { for (const u of users) { try { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } catch { /* best effort */ } } });

const T0 = Date.UTC(2023, 4, 8, 10, 0, 0) / 1000; // 2023-05-08 10:00 UTC，秒
const chatgptExport = () => [
  {
    title: '搬家', create_time: T0, update_time: T0 + 120,
    mapping: {
      a: { message: { id: 'm1', author: { role: 'user' }, content: { parts: ['我打算下个月搬去杭州，房子还没找'] }, create_time: T0 } },
      b: { message: { id: 'm2', author: { role: 'assistant' }, content: { parts: ['可以先看看西湖区的租房'] }, create_time: T0 + 5 } },
      c: { message: { id: 'm3', author: { role: 'user' }, content: { parts: ['预算每月五千'] }, create_time: T0 + 60 } },
    },
  },
  {
    title: '徒步', create_time: T0 + 86400 * 30, update_time: T0 + 86400 * 30,
    mapping: {
      a: { message: { id: 'h1', author: { role: 'user' }, content: { parts: ['周末想去近郊徒步'] }, create_time: T0 + 86400 * 30 } },
    },
  },
];

describe('① 解析与分块', () => {
  it('逐条消息带时刻；每块记第一条消息的时刻', () => {
    const convs = parseChatGPTConversations(chatgptExport());
    expect(convs[0].messages).toEqual([
      { role: 'user', text: '我打算下个月搬去杭州，房子还没找', at: T0 * 1000, id: 'm1' },
      { role: 'assistant', text: '可以先看看西湖区的租房', at: (T0 + 5) * 1000, id: 'm2' },
      { role: 'user', text: '预算每月五千', at: (T0 + 60) * 1000, id: 'm3' },
    ]);
    expect(convs[0].text).toBe('我: 我打算下个月搬去杭州，房子还没找\nAI: 可以先看看西湖区的租房\n我: 预算每月五千');
    const chunks = chunkConversations(convs);
    const move = chunks.find((c) => c.meta.conv_title === '搬家');
    expect(move.meta.at).toBe(T0 * 1000);
    expect(move.text).toBe(convs[0].text);
  });
});

describe('②③④ 走一遍导入', () => {
  it('提示带那天、候选带 said_at、收下后碎片记下时间是那天；原文层收下、找得回、删来源一起清', async () => { // 待修（适配器）：假 quota.entitlementsForTier 的提取上限是 null，ingest-budget 当 0 算，导入一块都不抽（throttle_reason monthly_cap）
    const u = U('flow');
    const raw = Buffer.from(JSON.stringify(chatgptExport()), 'utf8');
    const id = SourceStore.createSource(u.id, { type: 'chat_export', platform: 'chatgpt', title: 'ChatGPT' }, raw).id;
    await runSourceIngest({ id: `job-${id}`, user_id: u.id, source_id: id }, { isCanceled: () => false });

    const movePrompt = prompts.find((p) => p.text.includes('杭州'));
    expect(movePrompt.system).toContain('这段对话发生在 2023-05-08');

    const pending = store.listCaptures(u.id, { status: 'pending', limit: 50, sourceId: id });
    const cap = pending.find((c) => String(c.payload?.said_at || '').startsWith('2023-05-08'));
    expect(cap).toBeTruthy();
    await processCaptureDecisions(u, [{ id: cap.id, decision: 'approve' }]);
    const ep = Mem.listEpisodes(u.id, { limit: 50 }).find((e) => e.content_raw === '打算下个月搬去杭州');
    expect(ep.created_at.slice(0, 10)).toBe('2023-05-08');

    const entries = listRawEntries(u.id).filter((e) => e.source_id === id);
    expect(entries).toHaveLength(4);
    const first = entries.find((e) => e.content_raw.includes('杭州'));
    expect(first).toMatchObject({ role: 'user', conversation_id: `src:${id}:1`, created_at: new Date(T0 * 1000).toISOString() });
    const reply = entries.find((e) => e.content_raw.includes('西湖'));
    expect(reply.turn_id).toBe(first.turn_id);
    expect(SourceStore.getSource(u.id, id).raw_layer).toMatchObject({ conversations: 2, turns: 3, entries: 4 });

    const kw = await recallEpisodes(u.id, '预算', { routes: ['raw'], limit: 3 });
    expect(kw[0].content_raw).toContain('预算每月五千');

    await embedRawForSource(u.id, id);
    const byVec = searchRawByVector(u.id, vec('徒步'), { topK: 1 });
    expect(byVec[0].content_raw).toContain('徒步');

    expect(SourceStore.deleteSource(u.id, id)).toBe(true);
    expect(listRawEntries(u.id).filter((e) => e.source_id === id)).toEqual([]);
    expect(searchRawByVector(u.id, vec('徒步'), { topK: 5 })).toEqual([]);
  });
});
