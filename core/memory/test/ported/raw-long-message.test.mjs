// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 长消息与规则：
 *   ① 分块按整段装：段落不拆、句子不从中间切；中文句子之间不加空格；单句超长才硬切；拼回来与原文一致；
 *   ② 长轮次拆成分段单元：后半截的事实（此前一问一答的文字与向量都只到前 3000 字）关键词、向量都找得回，
 *      内容是那一段、标出第几段；短轮次的单元与键照旧；window 模式以那一段为中心；
 *   ③ 对话里的原文上下文对准命中的那一段，而不是从开头截；
 *   ④ 做法按语义补：标题对不上、说的就是它的也注入；不沾边的不注入；没有查询向量时只按标题。
 *
 * Run: npx vitest run test/ported/raw-long-message.test.mjs
 *
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

const CONCEPTS = [['puppy', 'dog', 'biscuit'], ['reimburse', 'expense', '报销', '签字'], ['zebra', 'okapi'], ['weather', 'rain']];
const vec = (t) => { const s = String(t).toLowerCase(); const v = CONCEPTS.map((ws) => (ws.some((w) => s.includes(w)) ? 1 : 0)); v.push(0.05); return v; };
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async (q) => vec(q),
    embedTextBatch: async (texts) => texts.map(vec),
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: CONCEPTS.length + 1, created_at: new Date().toISOString(), source_hash: null }),
    embedEpisode: async () => false,
    activeEmbeddingModel: () => 'fake-embed',
  };
});

const { chunkRawText, ingestTurnRaw, RAW_CHUNK_CHARS, baseUnitKey, searchRawPairsByKeyword } = await import('../../src/memory/raw-layer.mjs');
const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { buildRawContext } = await import('../../src/memory/raw-context.mjs');
const { matchProceduresSemantic, applyProcedure, deleteProcedure } = await import('../../src/memory/procedures.mjs');
const { wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const created = [];
const uid = (s) => { const u = `rawlong-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`; created.push(u); return u; };
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => { for (const u of created) wipeUserMemory(u); });

describe('① 分块按整段装', () => {
  it('段落整段装；装不下另起一块；拼回与原文一致', () => {
    const para = (i) => `Section ${i}. ${'The committee reviews every request carefully. '.repeat(12).trim()}`;
    const text = [1, 2, 3, 4, 5].map(para).join('\n\n');
    const chunks = chunkRawText(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(RAW_CHUNK_CHARS);
      expect(c.startsWith('Section ')).toBe(true); // 每块都从段首开始：没有段落被拆开
    }
    expect(chunks.join('\n\n')).toBe(text);
  });

  it('中文长段按句装，句间不加空格；单句超长才硬切', () => {
    const zh = '报销单笔超过五百元要部门经理签字。'.repeat(120);
    const chunks = chunkRawText(zh);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(RAW_CHUNK_CHARS);
      expect(c.endsWith('。')).toBe(true);
      expect(c).not.toContain(' ');
    }
    expect(chunks.join('')).toBe(zh);
    const blob = 'x'.repeat(RAW_CHUNK_CHARS * 2 + 10);
    expect(chunkRawText(blob).map((c) => c.length)).toEqual([RAW_CHUNK_CHARS, RAW_CHUNK_CHARS, 10]);
  });
});

/** 一段很长的用户消息：前面全是无关的填充，事实在最后一段。 */
function longMessage() {
  const filler = Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}. ${'Nothing notable happened in the office today, just meetings and email. '.repeat(18).trim()}`);
  return [...filler, 'Final note: my neighbour adopted a zebra named Clementine last spring.'].join('\n\n');
}

describe('② 长轮次拆成分段单元', () => {
  it('后半截的事实：关键词与向量都找得回，内容是那一段、标出第几段', async () => {
    const U = uid('tail');
    const text = longMessage();
    expect(text.length).toBeGreaterThan(3000 + 1500);
    await ingestTurnRaw(U, { conversationId: 'c1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', userText: text, assistantText: 'Noted.' });

    // 只看关键词路（假向量里只含填充词的问句会和填充段余弦为 1，融合后的名次说明不了关键词路）
    const kw = searchRawPairsByKeyword(U, 'Clementine', { limit: 3 });
    expect(kw).toHaveLength(1);
    expect(kw[0].content_raw).toContain('Clementine');

    const byKeyword = await recallEpisodes(U, 'zebra Clementine', { routes: ['raw'], limit: 3 });
    expect(byKeyword[0].content_raw).toContain('Clementine');
    expect(byKeyword[0].content_raw).toMatch(/^User \(part \d+\/\d+ of a long message\): /);
    expect(byKeyword[0]).toMatchObject({ kind: 'raw', role: 'pair', conversation_id: 'c1', message_id: 'u1' });
    expect(byKeyword[0].parts).toBeGreaterThan(1);

    const byVector = await recallEpisodes(U, 'what animal did the neighbour get, an okapi?', { routes: ['raw'], limit: 3 });
    expect(byVector[0].content_raw).toContain('zebra');
    expect(baseUnitKey(byVector[0].id.slice('raw:pair:'.length))).toBe('t:t1');
  });

  it('短轮次照旧：一个单元、键不变、没有段号', async () => {
    const U = uid('short');
    await ingestTurnRaw(U, { conversationId: 'c2', turnId: 't2', userMessageId: 'u2', assistantMessageId: 'a2', userText: 'My puppy Biscuit turned two', assistantText: 'Happy birthday Biscuit!' });
    const [hit] = await recallEpisodes(U, 'puppy', { routes: ['raw'], limit: 3 });
    expect(hit.id).toBe('raw:pair:t:t2');
    expect(hit.content_raw).toBe('User: My puppy Biscuit turned two\nAssistant: Happy birthday Biscuit!');
    expect(hit.parts).toBeUndefined();
  });

  it('window 模式以那一段为中心，前后轮标 [context]', async () => {
    const U = uid('win');
    await ingestTurnRaw(U, { conversationId: 'c3', turnId: 't0', userMessageId: 'u0', assistantMessageId: 'a0', userText: 'Morning! Rain again.', assistantText: 'Bring an umbrella.' });
    await ingestTurnRaw(U, { conversationId: 'c3', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', userText: longMessage(), assistantText: 'Noted.' });
    vi.stubEnv('MEMORY_RAW_WINDOW', 'window');
    const [hit] = await recallEpisodes(U, 'zebra Clementine', { routes: ['raw'], limit: 1 });
    expect(hit.content_raw).toContain('Clementine');
    expect(hit.content_raw).toContain('[context] User: Morning! Rain again.');
    expect(hit.content_raw).not.toContain('Paragraph 1.'); // 中心是那一段，不是整条长消息
  });
});

describe('③ 对话里的原文上下文对准命中的那一段', () => {
  it('命中最后一段时显示那一段，标「长消息中的一段」', async () => {
    const U = uid('ctx');
    await ingestTurnRaw(U, { conversationId: 'c1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', userText: longMessage(), assistantText: 'Noted.' });
    const out = await buildRawContext(U, { query: 'zebra Clementine', queryEmbedding: vec('zebra'), maxTokens: 3000 });
    expect(out.text).toContain('（长消息中的一段）');
    expect(out.text).toContain('Clementine');
    expect(out.text).not.toContain('Paragraph 1.');
  });
});

describe('④ 做法按语义补', () => {
  const capture = (title, ruleText) => ({ payload: { title, rule_text: ruleText, quotes: ['以后都这样'] } });

  it('标题对不上、说的就是它：注入；不沾边：不注入；没有查询向量：只按标题', async () => {
    const U = uid('proc');
    const id = applyProcedure(U, capture('报销规则', '报销规则：单笔超过 500 元要部门经理签字；发票当月交'));
    applyProcedure(U, capture('周报格式', '周报格式：先列数字再写结论'));

    const hit = await matchProceduresSemantic(U, '这笔要谁签字？', vec('这笔要谁签字？'));
    expect(hit.map((r) => r.id)).toEqual([id]);

    expect(await matchProceduresSemantic(U, 'how is my puppy', vec('how is my puppy'))).toEqual([]);
    expect(await matchProceduresSemantic(U, '这笔要谁签字？', null)).toEqual([]);

    const byTitle = await matchProceduresSemantic(U, '帮我按周报格式写', null);
    expect(byTitle.map((r) => r.title)).toEqual(['周报格式']);

    expect(deleteProcedure(U, id)).toBe(true);
    expect(await matchProceduresSemantic(U, '这笔要谁签字？', vec('这笔要谁签字？'))).toEqual([]);
  });
});
