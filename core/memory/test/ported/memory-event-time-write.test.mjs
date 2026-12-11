// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 写入链路按消息发生的时刻：
 *   ① `_postProcessTurn(…, { now })`：抽取与记录草稿提示里的「今天是」、原文条目、直落与 provisional 碎片的
 *      created_at 都是那一刻，碎片落进那个月的文件；候选的 created_at 仍是真实时钟（否则一进收件箱就过期）；
 *   ② 不给 now：与此前一致（此刻）；
 *   ③ 复盘 `analyzeConversation(…, { now })` 的「今天是」也跟着走；
 *   ④ resolveNow：epoch ms / ISO / Date 都认，认不出的退回此刻。
 *
 * Run: npx vitest run test/ported/memory-event-time-write.test.mjs
 *
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const replies = [];
const prompts = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    runTask: async (taskId, messages) => {
      prompts.push({ taskId, text: JSON.stringify(messages) });
      if (taskId === 'memory.extract') return { json: replies.shift() ?? { should_extract: false, extractions: [] } };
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
const { analyzeConversation } = await import('../../src/services/extract.service.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');
const { listRawEntries } = await import('../../src/memory/raw-layer.mjs');
const { resolveNow } = await import('../../src/lib/timezone.mjs');
const { dataPath } = await import('../../src/lib/data-dir.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  return u;
}
const mem = (patch) => ({ kind: 'memory', type: 'important_info', content: 'x', confidence: 0.9, importance: 'normal', tags: [], ...patch });
const THEN = '2023-05-08T10:00:00.000Z';
const today = () => new Date().toISOString().slice(0, 10);

beforeEach(() => { replies.length = 0; prompts.length = 0; vi.stubEnv('MEMORY_TIERED_WRITE', 'on'); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① 给了 now：按那一刻', () => {
  it('「今天是」、原文、碎片、月份文件都是那一刻；候选仍是真实时钟', async () => {
    const u = freshUser();
    replies.push({
      should_extract: true,
      extractions: [
        mem({ content: 'My sister moved to Tokyo for grad school', importance: 'high' }),
        mem({ content: 'I usually take the window seat', confidence: 0.7 }),
      ],
    });
    await _postProcessTurn(u, 'My sister moved to Tokyo for grad school. I usually take the window seat.', [], {
      conversationId: 'c1', turnId: 't1', assistantText: 'Nice!', now: Date.parse(THEN),
    });

    const ext = prompts.find((p) => p.taskId === 'memory.extract');
    expect(ext.text).toContain('今天是 2023-05-08');
    const rec = prompts.find((p) => p.taskId === 'memory.records.extract');
    if (rec) expect(rec.text).toContain('2023-05-08');

    const raw = listRawEntries(u.id);
    expect(raw.length).toBeGreaterThan(0);
    expect(raw.every((e) => e.created_at === THEN)).toBe(true);

    const eps = Mem.listEpisodes(u.id, { limit: 100 });
    expect(eps.length).toBe(2);
    for (const e of eps) expect(e.created_at.slice(0, 10)).toBe('2023-05-08');
    expect(fs.existsSync(path.join(dataPath('memories', u.id), 'episodes', '2023-05.jsonl'))).toBe(true);

    const caps = store.listCaptures(u.id, { limit: 100, maxAgeDays: 36500 });
    expect(caps.length).toBeGreaterThan(0);
    for (const c of caps) expect(String(c.created_at).slice(0, 10)).toBe(today());
  });
});

describe('② 不给 now：此刻（与此前一致）', () => {
  it('提示、原文、碎片都是今天', async () => {
    const u = freshUser();
    replies.push({ should_extract: true, extractions: [mem({ content: 'I adopted a cat named Miso', importance: 'high' })] });
    await _postProcessTurn(u, 'I adopted a cat named Miso', [], { conversationId: 'c2', turnId: 't2', assistantText: 'Cute' });
    expect(prompts.find((p) => p.taskId === 'memory.extract').text).toContain(`今天是 ${today()}`);
    expect(listRawEntries(u.id).every((e) => e.created_at.slice(0, 10) === today())).toBe(true);
    expect(Mem.listEpisodes(u.id, { limit: 10 })[0].created_at.slice(0, 10)).toBe(today());
  });
});

describe('③ 复盘的「今天是」', () => {
  it('analyzeConversation 跟 now 走', async () => {
    await analyzeConversation('我: 下个月搬家\nAI: 好的', { timezone: 'UTC', now: THEN });
    expect(prompts.at(-1).text).toContain('今天是 2023-05-08');
  });
});

describe('④ resolveNow', () => {
  it('认 epoch ms / ISO / Date；认不出退回此刻', () => {
    expect(resolveNow(Date.parse(THEN)).toISOString()).toBe(THEN);
    expect(resolveNow(THEN).toISOString()).toBe(THEN);
    expect(resolveNow(new Date(THEN)).toISOString()).toBe(THEN);
    for (const v of [null, undefined, '', 'not a date', NaN, new Date('x')]) {
      expect(Math.abs(resolveNow(v).getTime() - Date.now())).toBeLessThan(5000);
    }
  });
});
