// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 原文的检索单元：一问一答 / 窗口（MEMPALACE_COMPARISON_2026-10 §4 第 2 条 c，raw-layer rawWindowMode）。
 *
 * LoCoMo 那种闲聊式短轮次（「Yes, I did!」）离了上一句没有意义：逐条检索时它撞不上关键词、向量也空洞。
 * MemPalace 在 LoCoMo 上用「主人原话 + 对方的话作 [context]」。这里：
 *   ① 缺省 pair：一问一答一个单元，content 是 User / Assistant 两行，message_id 是用户那一条、message_ids 两条都在；
 *   ② message：P1 的逐条行为原样；
 *   ③ window：中心一问一答原样，同一段对话前后各 N 轮标 [context]；
 *   ④ 短轮次：只有一问一答拼起来才撞得上的问法，pair 找得到用户那句「Yes, I did!」，message 只找得到助手那句；
 *   ⑤ 一问一答的向量 ingest 时就建；没建的（逐条模式下落的存量）退回成员消息最高的余弦，补嵌之后有自己的；
 *      删对话连向量一起清；藏起来的（来源记忆被删）不出。
 *
 * Run: npx vitest run test/ported/recall-raw-window.test.mjs
 *
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';

const CONCEPTS = [['puppy', 'dog', 'biscuit'], ['paris', 'france'], ['visa', 'passport']];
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

const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { ingestTurnRaw, reindexRawPairs, removeRawForConversation, rawWindowMode, listRawPairs } = await import('../../src/memory/raw-layer.mjs');
const { episodeFingerprint } = await import('../../src/memory/types.mjs');
const { addEpisode, deleteEpisode, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const created = [];
const uid = (s) => { const u = `rawwin-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`; created.push(u); return u; };
// 这里钉的是检索单元：相关度截断（B1，10-27 起缺省开）会把孤零零的短句（「Yes, I did!」）砍掉，关掉它
beforeEach(() => { vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'off'); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => { for (const u of created) wipeUserMemory(u); });

const rawOnly = { routes: ['raw'], limit: 5 };

async function chat(U, conv, turns) {
  for (const [i, [user, assistant]] of turns.entries()) {
    await ingestTurnRaw(U, { conversationId: conv, turnId: `${conv}-t${i}`, userMessageId: `${conv}-u${i}`, assistantMessageId: `${conv}-a${i}`, userText: user, assistantText: assistant });
  }
}

describe('① 缺省 pair', () => {
  it('一问一答一个单元：两行文字、用户那条的 message_id、两条 message_ids、对话 id', async () => {
    expect(rawWindowMode({})).toBe('pair');
    const U = uid('pair');
    await chat(U, 'conv-v', [['The visa cost me 120 dollars', 'That is a fair price.']]);
    const [hit] = await recallEpisodes(U, 'visa', rawOnly);
    expect(hit).toMatchObject({
      kind: 'raw', role: 'pair', conversation_id: 'conv-v', turn_id: 'conv-v-t0', message_id: 'conv-v-u0',
      content_raw: 'User: The visa cost me 120 dollars\nAssistant: That is a fair price.',
    });
    expect(hit.message_ids.sort()).toEqual(['conv-v-a0', 'conv-v-u0']);
    expect(hit.evidence[0]).toMatchObject({ conversation_id: 'conv-v', message_id: 'conv-v-u0' });
  });
});

describe('② message 与 ③ window', () => {
  it('message：逐条消息（P1 行为）', async () => {
    const U = uid('msg');
    await chat(U, 'conv-m', [['The visa cost me 120 dollars', 'ok']]);
    vi.stubEnv('MEMORY_RAW_WINDOW', 'message');
    const res = await recallEpisodes(U, 'visa', rawOnly);
    expect(res[0].id).toBe('raw:conv-m-u0#0');
    expect(res.every((x) => /^raw:[^:]+#\d+$/.test(x.id) && x.role !== 'pair')).toBe(true);
  });

  it('window（半径 1）：前后各一轮标 [context]，中心原样；别的对话不进来', async () => {
    const U = uid('win');
    await chat(U, 'conv-w', [
      ['We landed in Paris on Friday', 'Welcome to France.'],
      ['The visa line took two hours', 'That sounds tiring.'],
      ['Dinner was at a tiny bistro', 'Lovely.'],
    ]);
    await chat(U, 'conv-other', [['unrelated chat about music', 'ok']]);
    vi.stubEnv('MEMORY_RAW_WINDOW', 'window');
    const [hit] = await recallEpisodes(U, 'visa line', rawOnly);
    expect(hit.message_id).toBe('conv-w-u1');
    expect(hit.window).toEqual({ before: 1, after: 1 });
    expect(hit.content_raw).toBe([
      '[context] User: We landed in Paris on Friday',
      '[context] Assistant: Welcome to France.',
      'User: The visa line took two hours',
      'Assistant: That sounds tiring.',
      '[context] User: Dinner was at a tiny bistro',
      '[context] Assistant: Lovely.',
    ].join('\n'));
  });
});

describe('④ 短轮次', () => {
  it('「Yes, I did!」只有拼上当时那一问才撞得上', async () => {
    const U = uid('short');
    // 闲聊式：问题在助手那边，答案是用户一句短话（LoCoMo 的常态）
    await ingestTurnRaw(U, { conversationId: 'conv-s', turnId: 's1', userMessageId: 'u-yes', assistantMessageId: 'a-q', userText: 'Yes, I did!', assistantText: 'Did you end up adopting the puppy named Biscuit?' });
    vi.stubEnv('MEMORY_RAW_WINDOW', 'message');
    const msg = await recallEpisodes(U, 'adopted Biscuit', rawOnly);
    // 逐条：排第一的是助手那句问话，用户的「Yes, I did!」只是一条孤零零的短句（不带答案的上下文）
    expect(msg[0].message_id).toBe('a-q');
    expect(msg.find((x) => x.message_id === 'u-yes')?.content_raw).toBe('Yes, I did!');
    vi.unstubAllEnvs();
    const [pair] = await recallEpisodes(U, 'adopted Biscuit', rawOnly);
    expect(pair.message_id).toBe('u-yes');
    expect(pair.content_raw).toContain('User: Yes, I did!');
  });
});

describe('⑤ 一问一答的向量', () => {
  it('ingest 时就建；逐条模式下落的存量退回成员最高分，补嵌之后有自己的；第二遍为 0', async () => {
    const U = uid('vec');
    vi.stubEnv('MEMORY_RAW_WINDOW', 'message');
    await chat(U, 'conv-old', [['our dog chewed my shoes', 'oh no']]);
    vi.unstubAllEnvs();
    // 没有一问一答的向量：关键词撞不上（puppy ≠ dog），向量靠成员消息的分照样找得到
    const [viaMember] = await recallEpisodes(U, 'puppy', rawOnly);
    expect(viaMember.role).toBe('pair');
    expect(viaMember.vector_score).toBeGreaterThan(0.9);
    expect(await reindexRawPairs(U, { dryRun: true })).toMatchObject({ total: 1, missing: 1, stored: 0 });
    expect(await reindexRawPairs(U)).toMatchObject({ missing: 1, stored: 1 });
    expect(await reindexRawPairs(U)).toMatchObject({ missing: 0, stored: 0 });
    // 新落的一轮 ingest 时就建好了
    await chat(U, 'conv-new', [['the puppy loves the beach', 'cute']]);
    expect((await reindexRawPairs(U, { dryRun: true })).missing).toBe(0);
  });

  it('删对话连一问一答的向量一起清；来源记忆被删的那一轮不出', async () => {
    const U = uid('del');
    await chat(U, 'conv-a', [['my passport expires in May', 'renew it soon']]);
    await chat(U, 'conv-b', [['my visa appointment is Tuesday', 'good luck']]);
    removeRawForConversation(U, 'conv-a');
    expect((await reindexRawPairs(U, { dryRun: true })).orphans).toBe(0);
    expect(listRawPairs(U).map((g) => g.conversation_id)).toEqual(['conv-b']);
    const said = 'my visa appointment is Tuesday';
    const ep = addEpisode(U, { type: 'important_info', source: 'auto_extract', contentRaw: 'I have a visa appointment', evidence: [{ kind: 'turn', excerpt: said, hash: episodeFingerprint('turn', said), conversation_id: 'conv-b', turn_id: 'conv-b-t0' }] });
    deleteEpisode(U, ep.id);
    expect(await recallEpisodes(U, 'visa appointment', rawOnly)).toEqual([]);
  });
});
