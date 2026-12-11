// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对方是个真人（B6，src/memory/counterpart.mjs）：
 *   ① 提示：对方的话进用户消息后面，系统提示多一段「他的事用第三人称、挂到他名下」；不给 counterpart 时一个字都不多；
 *   ② 对方还没有人物卡：他的事一律进待确认、带人物行（再重要也不直落）；收下时建卡并挂上；
 *   ③ 已有人物卡（名字 / 别名逐字对上）：挂上、照常分级（high 直落）；「Mel」不挂到「Melanie」；
 *   ④ 用户本人的事照旧；⑤ 原话出自对方那一句也算核验通过。
 *
 * Run: npx vitest run test/ported/memory-counterpart.test.mjs
 *
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';

const replies = [];
const prompts = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    runTask: async (taskId, messages) => {
      if (taskId === 'memory.extract') { prompts.push(JSON.stringify(messages)); return { json: replies.shift() ?? { should_extract: false, extractions: [] } }; }
      if (taskId === 'memory.records.extract') return { json: { records: [] } };
      return { json: { should_extract: false, extractions: [] } };
    },
  }),
}));
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedTextBatch: async (t) => t.map(() => null), embedQuery: async () => null, embedEpisode: async () => false };
});

const { Store } = await import('../helpers/ported-host.mjs');
const { _postProcessTurn } = await import('../../src/services/conversation.service.mjs');
const { processCaptureDecisions } = await import('../../src/memory/inbox.service.mjs');
const { exactPersonCard, aboutCounterpart } = await import('../../src/memory/counterpart.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `cp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  return u;
}
const mem = (patch) => ({ kind: 'memory', type: 'important_info', content: 'x', confidence: 0.9, importance: 'high', tags: [], ...patch });
const CAROLINE = { name: 'Caroline', text: 'I adopted a dog named Max last week!' };
async function turn(u, text, exts, opts = {}) {
  replies.push({ should_extract: true, extractions: exts });
  return _postProcessTurn(u, text, [], { conversationId: 'c1', turnId: `t-${Math.random().toString(36).slice(2, 7)}`, ...opts });
}
const eps = (u) => Mem.listEpisodes(u.id, { limit: 100 });
const pending = (u) => store.listCaptures(u.id, { status: 'pending', limit: 100 });

beforeEach(() => { replies.length = 0; prompts.length = 0; vi.stubEnv('MEMORY_ORGANIZER', 'on'); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① 提示', () => {
  it('给了对方：他的话与规则都在；没给：一个字不多', async () => {
    const u = freshUser();
    await turn(u, 'Oh nice, congrats!', [], { counterpart: CAROLINE });
    expect(prompts[0]).toContain('对方（Caroline）这一轮说：I adopted a dog named Max last week!');
    expect(prompts[0]).toContain('这一轮的对方是一个真人：Caroline');
    await turn(u, 'Oh nice, congrats!', []);
    expect(prompts[1]).not.toContain('这一轮的对方是一个真人');
    expect(prompts[1]).not.toContain('这一轮说：');
    expect(prompts[1]).not.toContain('Caroline');
  });
});

describe('② 还没有人物卡 → 待确认，收下才建卡', () => {
  it('再重要也不直落；收下时建卡并挂上', async () => {
    const u = freshUser();
    await turn(u, 'Oh nice, congrats!', [
      mem({ content: 'Caroline adopted a dog named Max', entity_names: ['Caroline'], evidence_span: 'I adopted a dog named Max last week' }),
    ], { counterpart: CAROLINE });
    expect(eps(u)).toHaveLength(0);
    const [c] = pending(u);
    expect(c.payload).toMatchObject({ content: 'Caroline adopted a dog named Max', person: { name: 'Caroline' } });
    expect(c.evidence[0].excerpt).toBe('I adopted a dog named Max last week'); // ⑤ 原话出自对方那一句

    await processCaptureDecisions(u, [{ id: c.id, decision: 'approve' }]);
    const card = exactPersonCard(u.id, 'Caroline');
    expect(card).toBeTruthy();
    const [ep] = eps(u);
    expect(ep.content_raw).toBe('Caroline adopted a dog named Max');
    expect(ep.entity_ids).toContain(card.id);
  });
});

describe('③ 已有人物卡 → 挂上、照常分级', () => {
  it('high 直落并挂卡；「Mel」不挂「Melanie」', async () => {
    const u = freshUser();
    const card = store.upsertEntity(u.id, { entity_type: 'person', name: 'Caroline', source: 'manual' });
    store.upsertEntity(u.id, { entity_type: 'person', name: 'Melanie', source: 'manual' });
    await turn(u, 'Wow, a new job?', [
      mem({ content: 'Caroline started a new job as a counselor', entity_names: ['Caroline'] }),
    ], { counterpart: { name: 'Caroline', text: 'I started a new job as a counselor.' } });
    const [ep] = eps(u);
    expect(ep.content_raw).toBe('Caroline started a new job as a counselor');
    expect(ep.entity_ids).toContain(card.id);
    expect(pending(u)).toHaveLength(0);
    expect(exactPersonCard(u.id, 'Mel')).toBeNull();
  });
});

describe('④ 用户本人的事照旧', () => {
  it('第一人称的、提到对方的：不算对方的事', () => {
    const cp = { name: 'Caroline', text: 'hi' };
    expect(aboutCounterpart({ content: 'Caroline moved to Boston', entity_names: [] }, cp)).toBe(true);
    expect(aboutCounterpart({ content: 'She loves painting', entity_names: ['Caroline'] }, cp)).toBe(true);
    expect(aboutCounterpart({ content: 'I went hiking with Caroline', entity_names: ['Caroline'] }, cp)).toBe(false);
    expect(aboutCounterpart({ content: '我和 Caroline 去爬山', entity_names: ['Caroline'] }, cp)).toBe(false);
  });

  it('同一轮里用户自己的事照常直落', async () => {
    const u = freshUser();
    await turn(u, 'Congrats! I just got back from Tokyo', [
      mem({ content: 'Caroline adopted a dog named Max', entity_names: ['Caroline'] }),
      mem({ content: 'I just got back from Tokyo' }),
    ], { counterpart: CAROLINE });
    expect(eps(u).map((e) => e.content_raw)).toEqual(['I just got back from Tokyo']);
    expect(pending(u).map((c) => c.payload.content)).toEqual(['Caroline adopted a dog named Max']);
  });
});
