// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 原文兜底层（evals/memory-bench/ASSESSMENT.md §6.4 / §6.5 P1，memory/raw-layer.mjs）。
 *
 * 要防的故障：抽取器漏掉的东西（数值、助手说过的话、被概括掉的名字）此前永远找不回来。
 * 这一层把原话留一份可检索副本；同时它是长期留存、会被检索的东西，所以闸要和抽取同一个出口。
 *
 * 钉这些：
 *   ① 切块：长消息约 1,500 字符一块；
 *   ② 写入：用户轮 + 助手轮、id 形状、证据指回消息、幂等、凭据清洗、卡片围栏剥离、临时产物不落；
 *   ③ 闸：pause_memory / 无痕对话 / MEMORY_RAW_LAYER=off 下一条都不写（关掉时也不读）；
 *   ④ recall：raw 路的关键词与向量各一份进同一个 RRF；用户轮排在助手轮前；只开 episodes 时看不到它；
 *      带可见性谓词（MCP）时强制只走 episodes；
 *   ⑤ 删除：删对话连带删原文与向量；wipeUserMemory 连根删。
 *
 * 嵌入用一个按概念分维的假模型（不依赖本机 Ollama）：「car / automobile / vehicle」落同一维，
 * 于是「automobile」这种关键词路找不到的问法只能靠向量路找到。
 *
 * Run: npx vitest run test/ported/raw-layer.test.mjs
 *
 * ../helpers/ported-host.mjs（建账号与设置落在假端口种子上）。
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

const CONCEPTS = [
  ['car', 'automobile', 'vehicle', 'tesla', 'drive'],
  ['visa', 'passport', 'embassy'],
  ['dog', 'puppy', 'pet'],
  ['paris', 'france', 'trip'],
];
function fakeVec(text) {
  const t = String(text || '').toLowerCase();
  const v = CONCEPTS.map((words) => (words.some((w) => t.includes(w)) ? 1 : 0));
  v.push(0.05); // 防零向量
  return v;
}
const embedCalls = [];
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async (q) => fakeVec(q),
    embedTextBatch: async (texts) => { embedCalls.push(texts.length); return texts.map(fakeVec); },
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: CONCEPTS.length + 1, created_at: new Date().toISOString(), source_hash: null }),
    embedEpisode: async () => false,
  };
});
vi.mock('../../src/services/extract.service.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, analyzeMessage: vi.fn(async () => ({ should_extract: false, extractions: [] })) };
});

const {
  chunkRawText, ingestTurnRaw, listRawEntries, searchRawByVector, removeRawForConversation, RAW_CHUNK_CHARS,
} = await import('../../src/memory/raw-layer.mjs');
const { recallEpisodes, recallOwnEpisodes } = await import('../../src/memory/recall.mjs');
const { wipeUserMemory, addEpisode } = await import('../../src/memory/memory-file.service.mjs');
const { Store } = await import('../helpers/ported-host.mjs');
const { _postProcessTurn } = await import('../../src/services/conversation.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `raw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  return u;
}
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① 切块', () => {
  it('短消息一块；长消息约 1,500 字符一块、优先在句末断开', () => {
    expect(chunkRawText('hello there')).toEqual(['hello there']);
    const sentence = 'I walked the dog along the river this morning. ';
    const long = sentence.repeat(90); // ~4.3k
    const chunks = chunkRawText(long);
    expect(chunks.length).toBe(3);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(RAW_CHUNK_CHARS);
      expect(c.endsWith('.')).toBe(true);
    }
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(long.trim().replace(/\s+/g, ' '));
  });
});

describe('② 写入', () => {
  it('用户轮 + 助手轮，id 与证据指回消息；再写一次不重复', async () => {
    const u = freshUser();
    const turn = {
      conversationId: 'conv-a', turnId: 'trace-1',
      userText: 'I paid 1,200 dollars for the Schengen visa last week.', userMessageId: 'msg-u1',
      assistantText: 'Got it. Keep the visa receipt in case the embassy asks.', assistantMessageId: 'msg-a1',
    };
    const r = await ingestTurnRaw(u.id, turn);
    expect(r).toMatchObject({ written: 2, embedded: 2 });
    const entries = listRawEntries(u.id);
    expect(entries.map((e) => e.id).sort()).toEqual(['raw:msg-a1#0', 'raw:msg-u1#0']);
    const user = entries.find((e) => e.role === 'user');
    expect(user).toMatchObject({ conversation_id: 'conv-a', message_id: 'msg-u1', chunk_index: 0, turn_id: 'trace-1' });
    expect(user.content_raw).toContain('1,200 dollars');
    expect(typeof user.created_at).toBe('string');

    const again = await ingestTurnRaw(u.id, turn);
    expect(again.written).toBe(0);
    expect(listRawEntries(u.id)).toHaveLength(2);
  });

  it('没有消息 id 时按链路号拼一个稳定的 id', async () => {
    const u = freshUser();
    await ingestTurnRaw(u.id, { conversationId: 'c', turnId: 'trace-9', userText: 'my puppy is called Biscuit', assistantText: 'Cute name!' });
    expect(listRawEntries(u.id).map((e) => e.id).sort()).toEqual(['raw:trace-9:assistant#0', 'raw:trace-9:user#0']);
  });

  it('凭据清洗、卡片围栏剥离、临时产物的助手轮不落', async () => {
    const u = freshUser();
    await ingestTurnRaw(u.id, {
      conversationId: 'c1', userMessageId: 'u1', assistantMessageId: 'a1',
      userText: 'here is my key sk-abcdefghijklmnopqrstuvwx please keep it',
      assistantText: 'Saved.\n```gedo:card:v1\n{"type":"x"}\n```\nAnything else?',
    });
    const [a, b] = [listRawEntries(u.id, { role: 'user' })[0], listRawEntries(u.id, { role: 'assistant' })[0]];
    expect(a.content_raw).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(a.content_raw).toContain('[REDACTED]');
    expect(b.content_raw).not.toContain('gedo:card');
    expect(b.content_raw).toContain('Anything else?');

    await ingestTurnRaw(u.id, {
      conversationId: 'c1', userMessageId: 'u2', assistantMessageId: 'a2',
      userText: 'write my resume', assistantText: 'JANE DOE — Senior Engineer …', assistantEphemeral: 'deliverable',
    });
    expect(listRawEntries(u.id).map((e) => e.id)).not.toContain('raw:a2#0');
    expect(listRawEntries(u.id).map((e) => e.id)).toContain('raw:u2#0');
  });
});

describe('③ 闸：与抽取同一个出口', () => {
  it('_postProcessTurn：正常轮写入（带 orchestrator 交来的消息 id 与助手正文）', async () => {
    const u = freshUser();
    await _postProcessTurn(u, 'We are planning a trip to Paris in May', [], {
      conversationId: 'conv-p', turnId: 'trace-p',
      userMessageId: 'mu', assistantMessageId: 'ma', assistantText: 'Paris in May is lovely.',
    });
    // 函数返回时原文（含向量）已落完——评测回放 Add 完马上 Search 依赖这一点
    expect(listRawEntries(u.id).map((e) => e.id).sort()).toEqual(['raw:ma#0', 'raw:mu#0']);
    expect(searchRawByVector(u.id, fakeVec('france'), { topK: 5 }).map((e) => e.id)).toContain('raw:mu#0');
  });

  it('pause_memory 与无痕对话：一条都不写', async () => {
    const u = freshUser();
    await _postProcessTurn(u, 'temporary thing about my car', [], { conversationId: 'c-t', memoryMode: 'temporary' });
    store.updateSettings(u.id, { privacy_settings: { pause_memory: true } });
    await _postProcessTurn(u, 'paused thing about my car', [], { conversationId: 'c-p' });
    expect(listRawEntries(u.id)).toEqual([]);
  });

  it('MEMORY_RAW_LAYER=off：不写，也不读', async () => {
    const u = freshUser();
    await ingestTurnRaw(u.id, { conversationId: 'c', userMessageId: 'x1', userText: 'my car is a blue tesla' });
    vi.stubEnv('MEMORY_RAW_LAYER', 'off');
    const r = await ingestTurnRaw(u.id, { conversationId: 'c', userMessageId: 'x2', userText: 'my dog is a corgi' });
    expect(r.skipped).toBe('disabled');
    expect(await recallEpisodes(u.id, 'tesla', { routes: ['raw'] })).toEqual([]);
    vi.unstubAllEnvs();
    expect(listRawEntries(u.id).map((e) => e.id)).toEqual(['raw:x1#0']);
  });
});

describe('④ recall 的 raw 路', () => {
  it('关键词命中：返回原文条目形状，用户轮排在助手轮前', async () => {
    // 这一组钉的是逐条消息为单元的行为（P1）；一问一答 / 窗口（MEMORY_RAW_WINDOW 缺省 pair）见 test/recall-raw-window.test.mjs
    vi.stubEnv('MEMORY_RAW_WINDOW', 'message');
    const u = freshUser();
    await ingestTurnRaw(u.id, {
      conversationId: 'conv-v', userMessageId: 'u1', assistantMessageId: 'a1',
      userText: 'The visa cost me 1,200 dollars', assistantText: 'That visa fee sounds about right',
    });
    const res = await recallEpisodes(u.id, 'visa', { routes: ['raw'], limit: 5 });
    expect(res.map((e) => e.id)).toEqual(['raw:u1#0', 'raw:a1#0']);
    expect(res[0]).toMatchObject({
      kind: 'raw', role: 'user', conversation_id: 'conv-v', message_id: 'u1',
      evidence: [{ conversation_id: 'conv-v', message_id: 'u1' }],
    });
    expect(res[0].content_raw).toContain('1,200');
    expect(typeof res[0].created_at).toBe('string');
  });

  it('关键词路找不到的同义问法，向量路找得到', async () => {
    vi.stubEnv('MEMORY_RAW_WINDOW', 'message');
    const u = freshUser();
    await ingestTurnRaw(u.id, { conversationId: 'c', userMessageId: 'u1', userText: 'I drive a red Tesla to work' });
    await ingestTurnRaw(u.id, { conversationId: 'c', userMessageId: 'u2', userText: 'My puppy loves the beach' });
    const res = await recallEpisodes(u.id, 'automobile', { routes: ['raw'], limit: 1 });
    expect(res.map((e) => e.id)).toEqual(['raw:u1#0']);
    expect(res[0].vector_score).toBeGreaterThan(0.9);
  });

  it('只开 episodes（对话工具 / MCP 的口径）看不到原文；缺省全开时碎片与原文都在', async () => {
    const u = freshUser();
    addEpisode(u.id, { type: 'important_info', source: 'text', contentRaw: 'I own a Tesla Model 3' });
    await ingestTurnRaw(u.id, { conversationId: 'c', userMessageId: 'u1', userText: 'the Tesla needs new tires' });
    const onlyEp = await recallEpisodes(u.id, 'Tesla', { routes: ['episodes'] });
    expect(onlyEp.every((e) => e.kind !== 'raw')).toBe(true);
    expect(onlyEp).toHaveLength(1);
    const own = await recallOwnEpisodes(u.id, 'Tesla');
    expect(own.every((e) => e.kind !== 'raw')).toBe(true);
    const all = await recallEpisodes(u.id, 'Tesla');
    expect(all.map((e) => e.kind || 'episode').sort()).toEqual(['episode', 'raw']);
  });

  it('带可见性谓词（MCP 共享范围）时强制只走 episodes——原文没有共享范围语义', async () => {
    const u = freshUser();
    await ingestTurnRaw(u.id, { conversationId: 'c', userMessageId: 'u1', userText: 'secret plan about the Tesla' });
    const res = await recallEpisodes(u.id, 'Tesla', { routes: ['episodes', 'raw'], visible: () => true });
    expect(res).toEqual([]);
  });
});

describe('⑤ 删除', () => {
  it('删对话连带删它的原文与向量；别的对话不动', async () => {
    const u = freshUser();
    await ingestTurnRaw(u.id, { conversationId: 'gone', userMessageId: 'g1', userText: 'my passport expires soon' });
    await ingestTurnRaw(u.id, { conversationId: 'kept', userMessageId: 'k1', userText: 'my passport photo is ready' });
    expect(removeRawForConversation(u.id, 'gone')).toBe(1);
    expect(listRawEntries(u.id).map((e) => e.id)).toEqual(['raw:k1#0']);
    expect(searchRawByVector(u.id, fakeVec('passport'), { topK: 5 }).map((e) => e.id)).toEqual(['raw:k1#0']);
  });

  it('wipeUserMemory 连根删', async () => {
    const u = freshUser();
    await ingestTurnRaw(u.id, { conversationId: 'c', userMessageId: 'w1', userText: 'my dog is called Rex' });
    wipeUserMemory(u.id);
    expect(listRawEntries(u.id)).toEqual([]);
    expect(searchRawByVector(u.id, fakeVec('dog'), { topK: 5 })).toEqual([]);
  });
});
