// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 谁写的谁读回（记忆即服务方案 §4，契约 1.7，mcp/memory-reads.mjs）：
 *   ① include_sessions：只合进**这条连接自己**写进来的会话原话；别的连接的、Gedo 自己的对话一个字都不出；不传时原话不出；
 *   ② 原话那条：kind session_turn、authority transcript、带日期的 content、助手标成连接名、session_id 是对方自己的会话号；
 *   ③ 共享范围比碎片更严：敏感类 / 点名的人 / 「只给概括」的连接——原话不给；脱敏照旧作用于原话；
 *   ④ 原文账本：来源记忆被忘掉（藏起来）的那一轮，检索与整段读回都不出；
 *   ⑤ 不开新参数时信封与 1.6 相同（没有 kind / score / content）；render:'answer' 给碎片也带日期；
 *   ⑥ 整段读回 readOwnSession：只认自己的会话号；被藏 / 范围外的轮不出、说一句「有的没给」。
 *
 * Run: npx vitest run test/ported/memory-session-readback.test.mjs
 *
 * Store 换成 ../helpers/ported-host.mjs（建账号落在假端口种子上；外部会话与消息经适配器落进假 conversations 端口）。
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';

const CONCEPTS = [['puppy', 'dog', 'biscuit'], ['tokyo', 'shibuya', 'hotel'], ['diabetes', 'insulin', 'clinic']];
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
const { ingestTurnRaw } = await import('../../src/memory/raw-layer.mjs');
const { hideRawSources } = await import('../../src/memory/raw-hidden.mjs');
const { searchMemories, readOwnSession, AUTHORITY_ORDER } = await import('../../src/mcp/memory-reads.mjs');
const Share = await import('../../src/lib/share-scope.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `rb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  users.push(u);
  return u;
}
beforeEach(() => { vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'off'); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

const AT = '2026-05-08T10:00:00.000Z';
/** 一段外部会话：对话行 + 原文层（as_own 那样落），返回对话 id。 */
async function session(u, sourceKey, sessionId, turns, { label = 'Claude Code' } = {}) {
  const conv = store.upsertExternalSession(u.id, { sourceKey, sessionId, label, policy: 'as_own' });
  // 消息 id 带上用户：PG 文档表里 conversationMessages 的主键是消息 id、全库唯一（生产走 session-ingest 的 xm_<哈希>，
  // 按对话 id 算、不会撞）；这里几个用例都用 s-1，不带用户的话 STORE_BACKEND=postgres 下第二个用例就主键重复。
  const mid = (kind, i) => `${u.id}:${sessionId}-${kind}${i}`;
  const rows = [];
  turns.forEach(([userText, reply], i) => {
    rows.push({ id: mid('u', i), role: 'user', content: userText, created_at: AT.replace('10:00', `10:0${i}`), metadata: { request_id: `req-${sessionId}` } });
    rows.push({ id: mid('a', i), role: 'assistant', content: reply, created_at: AT.replace('10:00:00', `10:0${i}:30`), metadata: {} });
  });
  store.appendExternalMessages(conv.id, u.id, rows);
  for (const [i, [userText, reply]] of turns.entries()) {
    await ingestTurnRaw(u.id, {
      conversationId: conv.id, turnId: mid('u', i), userMessageId: mid('u', i), assistantMessageId: mid('a', i),
      userText, assistantText: reply, createdAt: AT.replace('10:00', `10:0${i}`), sourceKey,
    });
  }
  return conv.id;
}
const own = { includeSessions: true, sourceKey: 'pat:A', assistantLabel: 'Claude Code' };
const turnsOf = (r) => r.items.filter((x) => x.kind === 'session_turn');

describe('① 只合进它自己写的', () => {
  it('别的连接的、Gedo 自己的对话不出；不传时原话不出', async () => {
    const u = freshUser();
    await session(u, 'pat:A', 'a-1', [['My puppy Biscuit loves the beach', 'Cute!']]);
    await session(u, 'pat:B', 'b-1', [['My puppy hates baths', 'Ha.']]);
    await ingestTurnRaw(u.id, { conversationId: 'gedo-chat', turnId: 'g1', userMessageId: 'g1u', assistantMessageId: 'g1a', userText: 'The puppy vet visit is Monday', assistantText: 'Noted.' });
    const r = await searchMemories(u.id, { query: 'puppy', limit: 10, ...own });
    expect(r.schema).toBe('gedo/v1#evidence');
    expect(r.sessions).toBe(1);
    expect(turnsOf(r).map((x) => x.session_id)).toEqual(['a-1']);
    expect(JSON.stringify(r)).not.toContain('baths');
    expect(JSON.stringify(r)).not.toContain('vet visit');
    const plain = await searchMemories(u.id, { query: 'puppy', limit: 10 });
    expect(plain.items.filter((x) => x.kind === 'session_turn')).toEqual([]);
    // 带 include_sessions 但没给来源键：等于没开
    const noKey = await searchMemories(u.id, { query: 'puppy', limit: 10, includeSessions: true });
    expect(turnsOf(noKey)).toEqual([]);
  });
});

describe('② 原话那条的形状', () => {
  it('kind / authority / 带日期的 content / 连接名 / 会话号', async () => {
    const u = freshUser();
    await session(u, 'pat:A', 'trip-7', [['Find me a hotel in Shibuya for the 12th', 'Booked Hotel Koe.']]);
    const env = await searchMemories(u.id, { query: 'hotel shibuya', limit: 5, ...own });
    const [t] = turnsOf(env);
    expect(t).toMatchObject({ kind: 'session_turn', authority: 'transcript', session_id: 'trip-7', created_at: AT });
    expect(t.content).toBe('[2026-05-08 (Fri) 10:00] User: Find me a hotel in Shibuya for the 12th\nClaude Code: Booked Hotel Koe.');
    expect(t.cite).toBe('From a conversation you saved to Gedo on 2026-05-08');
    expect(env.authority_order).toEqual([...AUTHORITY_ORDER, 'transcript']);
    expect(AUTHORITY_ORDER).not.toContain('transcript');
  });
});

describe('③ 范围与脱敏', () => {
  it('敏感类不给；「只给概括」的连接一轮原话都不给；脱敏作用于原话', async () => {
    const u = freshUser();
    await session(u, 'pat:A', 's-1', [
      ['My clinic adjusted my insulin dose for diabetes', 'Noted.'],
      ['Book the Shibuya hotel, my phone is 13800138000', 'Done.'],
    ]);
    const def = await searchMemories(u.id, { query: 'insulin clinic', limit: 10, ...own });
    expect(JSON.stringify(turnsOf(def))).not.toContain('insulin');
    const full = await searchMemories(u.id, { query: 'insulin clinic', limit: 10, ...own, share: { ...Share.DEFAULT_SHARE, sensitive: 'full' } });
    expect(JSON.stringify(turnsOf(full))).toContain('insulin');
    const summary = await searchMemories(u.id, { query: 'hotel', limit: 10, ...own, share: { ...Share.DEFAULT_SHARE, detail: 'summary' } });
    expect(turnsOf(summary)).toEqual([]);
    const [hotel] = turnsOf(await searchMemories(u.id, { query: 'hotel shibuya', limit: 10, ...own }));
    expect(hotel.content).not.toContain('13800138000');
    const raw = turnsOf(await searchMemories(u.id, { query: 'hotel shibuya', limit: 10, ...own, redactPii: false }));
    expect(raw[0].content).toContain('13800138000');
  });
});

describe('④ 原文账本', () => {
  it('来源记忆被忘掉的那一轮：检索与整段读回都不出', async () => {
    const u = freshUser();
    const convId = await session(u, 'pat:A', 's-1', [['My puppy Biscuit loves the beach', 'Cute!'], ['Find a hotel in Tokyo', 'Sure.']]);
    hideRawSources(u.id, { id: 'ep-forgotten', evidence: [{ kind: 'turn', conversation_id: convId, turn_id: `${u.id}:s-1-u0` }] }, 'deleted');
    const r = await searchMemories(u.id, { query: 'puppy biscuit', limit: 10, ...own });
    expect(JSON.stringify(turnsOf(r))).not.toContain('Biscuit');
    const back = readOwnSession(u.id, 'pat:A', 's-1', { assistantLabel: 'Claude Code' });
    expect(back.turns.map((t) => t.user)).toEqual(['Find a hotel in Tokyo']);
    expect(back.notice).toBe('some_turns_not_shared');
  });

  it('候选那一档的证据（session:<request_id>）被藏：那一批的原话也不读回', async () => {
    const u = freshUser();
    const convId = await session(u, 'pat:A', 's-2', [['I want to move to Lisbon next year', 'Exciting.']]);
    hideRawSources(u.id, { id: 'ep-from-candidate', evidence: [{ kind: 'turn', conversation_id: convId, turn_id: 'session:req-s-2' }] }, 'ai_excluded');
    expect(readOwnSession(u.id, 'pat:A', 's-2').turns).toEqual([]);
  });
});

describe('⑤ 不开新参数与 1.6 相同；render answer', () => {
  it('缺省：没有 kind / score / content；answer：碎片也带日期', async () => {
    const u = freshUser();
    Mem.addEpisode(u.id, { type: 'important_info', contentRaw: 'My puppy is called Biscuit', createdAt: AT, writeOrigin: 'inbox_confirm' });
    const plain = await searchMemories(u.id, { query: 'puppy biscuit', limit: 5 });
    expect(plain.schema).toBe('gmp/v0.2#episodes');
    expect(plain.items[0]).not.toHaveProperty('kind');
    expect(plain.items[0]).not.toHaveProperty('content');
    expect(plain.items[0]).not.toHaveProperty('score');
    const ans = await searchMemories(u.id, { query: 'puppy biscuit', limit: 5, render: 'answer' });
    expect(ans.items[0]).toMatchObject({ kind: 'memory', content: '[2026-05-08 (Fri) 10:00] My puppy is called Biscuit' });
    expect(typeof ans.items[0].score).toBe('number');
  });
});

describe('⑥ 整段读回', () => {
  it('只认它自己的会话号；助手标成连接名', async () => {
    const u = freshUser();
    await session(u, 'pat:A', 's-9', [['hello there', 'hi!']]);
    expect(readOwnSession(u.id, 'pat:B', 's-9')).toBeNull();
    expect(readOwnSession(u.id, 'pat:A', 'nope')).toBeNull();
    const r = readOwnSession(u.id, 'pat:A', 's-9', { assistantLabel: 'Claude Code' });
    expect(r.turns).toEqual([{ at: '2026-05-08T10:00:00.000Z', user: 'hello there', reply: 'hi!', speaker: 'Claude Code' }]);
  });
});
