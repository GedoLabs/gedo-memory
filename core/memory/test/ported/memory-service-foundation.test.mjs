// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆即服务第 0 批地基（方案 §3.1 / §3.2 / §4.2）：
 *   ① runSerial：同一个人按调用顺序一个接一个；不同的人并行；前一个失败不挡后一个；全局名额封顶；
 *   ② 外部会话：确定性 id（同连接同会话号同一段、两条连接撞号不相干）；消息收调用方的 id 与时刻、重发跳过；
 *      不进对话列表 / 分页 / 搜索，导出带上；连接偏好多一档 sessions（缺省只当候选，认不出的值不改）；
 *   ③ 批次账本：request_id 撞了回已有那一行；没做完的按先来后到列出；删一段会话连账本与未定候选一起清；
 *   ④ recall 的 rawScope：带共享范围谓词（外部读者）时原文路只在放行的对话里找、每条再过 visible；
 *      不给 rawScope 照旧只走碎片；rawScope 不带收口谓词不算数。
 *
 * Run: npx vitest run test/ported/memory-service-foundation.test.mjs
 *
 * Store 换成 ../helpers/ported-host.mjs（建账号落在假端口种子上，③ 的外部会话经假 conversations 端口建）；externalSessionId 只有 ② 用，不再 import。
 * ② 整段不搬：外部会话的存储（确定性 id、_created、标题、last_event_at、消息落库）、对话列表 / 分页 / 搜索归 chat，
 * 连接偏好（getConnectionPrefs / setConnectionPrefs）归 connect。① 第一条标 it.skip（适配器没导出 _stats），
 * afterEach 里的 _resetUserSerial 因此改成 ?.() 调用（适配器也没导出它）。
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

const { runSerial, _resetUserSerial, _stats } = await import('../../src/lib/user-serial.mjs');
const { Store } = await import('../helpers/ported-host.mjs');
const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { ingestTurnRaw } = await import('../../src/memory/raw-layer.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `msf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  users.push(u);
  return u;
}
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
beforeEach(() => { vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'off'); });
afterEach(() => { vi.unstubAllEnvs(); _resetUserSerial?.(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① runSerial', () => {
  it('同一个人按调用顺序；不同的人交错；失败不挡后面', async () => { // 待修（适配器）：src/lib/user-serial.mjs 只导出 runSerial，_stats / _resetUserSerial 没抄过来
    const log = [];
    const job = (who, i, ms, fail = false) => () => tick(ms).then(() => { log.push(`${who}${i}`); if (fail) throw new Error('boom'); return i; });
    const a1 = runSerial('A', job('a', 1, 30));
    const a2 = runSerial('A', job('a', 2, 1, true));
    const a3 = runSerial('A', job('a', 3, 1));
    const b1 = runSerial('B', job('b', 1, 5));
    await expect(a2).rejects.toThrow('boom');
    expect(await a1).toBe(1);
    expect(await a3).toBe(3);
    await b1;
    expect(log.filter((x) => x.startsWith('a'))).toEqual(['a1', 'a2', 'a3']);
    // B 不等 A：B 的 5ms 任务在 A 的 30ms 第一件之前结束
    expect(log.indexOf('b1')).toBeLessThan(log.indexOf('a1'));
    expect(_stats().users).toBe(0);
  });

  it('全局名额封顶', async () => {
    vi.stubEnv('SESSION_INGEST_CONCURRENCY', '2');
    let live = 0; let peak = 0;
    const job = () => async () => { live += 1; peak = Math.max(peak, live); await tick(10); live -= 1; };
    await Promise.all(['u1', 'u2', 'u3', 'u4', 'u5'].map((u) => runSerial(u, job())));
    expect(peak).toBe(2);
  });
});

describe('③ 批次账本', () => {
  it('request_id 幂等；没做完的按先来后到；删会话连带', () => {
    const u = freshUser();
    const conv = store.upsertExternalSession(u.id, { sourceKey: 'pat:A', sessionId: 's1' });
    const b1 = store.addSessionBatch(u.id, { request_id: 'r1', conversation_id: conv.id, source_key: 'pat:A', policy: 'candidates', message_ids: ['m1'] });
    const dup = store.addSessionBatch(u.id, { request_id: 'r1', conversation_id: conv.id, source_key: 'pat:A', policy: 'as_own' });
    expect(dup._existing).toBe(true);
    expect(dup.id).toBe(b1.id);
    expect(dup.policy).toBe('candidates');
    const b2 = store.addSessionBatch(u.id, { request_id: 'r2', conversation_id: conv.id, source_key: 'pat:A', policy: 'candidates' });
    store.updateSessionBatch(b1.id, { status: 'extracted', finished_at: new Date().toISOString(), result: { turns_by_policy: { as_own: 3 } } });
    const open = store.listUnfinishedSessionBatches().filter((b) => b.user_id === u.id);
    expect(open.map((b) => b.id)).toEqual([b2.id]);
    expect(store.countSessionTurns(u.id, { sourceKey: 'pat:A' })).toBe(3);
    expect(store.getSessionBatch(u.id, 'r1').status).toBe('extracted');

    store.createCapture(u.id, { kind: 'memory', payload: { type: 'important_info', content: 'from that session' }, conversation_id: conv.id });
    store.createCapture(u.id, { kind: 'memory', status: 'confirmed', payload: { type: 'important_info', content: 'kept as history' }, conversation_id: conv.id });
    expect(store.deleteCapturesByConversation(u.id, conv.id)).toBe(1);
    expect(store.deleteSessionBatchesByConversation(u.id, conv.id)).toBe(2);
    expect(store.getSessionBatch(u.id, 'r1')).toBeNull();
  });
});

describe('④ recall 的 rawScope', () => {
  async function seed(U) {
    await ingestTurnRaw(U, { conversationId: 'ext_A', turnId: 'a1', userMessageId: 'a1u', assistantMessageId: 'a1a', userText: 'My puppy Biscuit loves the beach', assistantText: 'Cute!', sourceKey: 'pat:A' });
    await ingestTurnRaw(U, { conversationId: 'ext_B', turnId: 'b1', userMessageId: 'b1u', assistantMessageId: 'b1a', userText: 'My puppy also hates baths', assistantText: 'Ha.', sourceKey: 'pat:B' });
    await ingestTurnRaw(U, { conversationId: 'gedo_chat', turnId: 'g1', userMessageId: 'g1u', assistantMessageId: 'g1a', userText: 'The puppy vet visit is Monday', assistantText: 'Noted.' });
  }
  const NONE = () => true;

  it('外部读者：只在放行的对话里找，每条再过 visible', async () => {
    const u = freshUser(); await seed(u.id);
    const onlyA = await recallEpisodes(u.id, 'puppy', { routes: ['episodes', 'raw'], limit: 10, visible: NONE, rawScope: { allowConversation: (id) => id === 'ext_A' } });
    expect(onlyA.filter((x) => x.kind === 'raw').map((x) => x.conversation_id)).toEqual(['ext_A']);
    expect(onlyA[0].source_key).toBe('pat:A');
    const hidden = await recallEpisodes(u.id, 'puppy', { routes: ['episodes', 'raw'], limit: 10, visible: NONE, rawScope: { allowConversation: (id) => id === 'ext_A', visible: () => false } });
    expect(hidden.filter((x) => x.kind === 'raw')).toEqual([]);
  });

  it('不给 rawScope（或不带收口谓词）：带 visible 的照旧只走碎片', async () => {
    const u = freshUser(); await seed(u.id);
    const noScope = await recallEpisodes(u.id, 'puppy', { routes: ['episodes', 'raw'], limit: 10, visible: NONE });
    expect(noScope.filter((x) => x.kind === 'raw')).toEqual([]);
    const badScope = await recallEpisodes(u.id, 'puppy', { routes: ['episodes', 'raw'], limit: 10, visible: NONE, rawScope: { visible: () => true } });
    expect(badScope.filter((x) => x.kind === 'raw')).toEqual([]);
  });

  it('自家读者（不带 visible）：三段都在，与此前相同', async () => {
    const u = freshUser(); await seed(u.id);
    const all = await recallEpisodes(u.id, 'puppy', { routes: ['raw'], limit: 10 });
    expect(new Set(all.map((x) => x.conversation_id))).toEqual(new Set(['ext_A', 'ext_B', 'gedo_chat']));
  });
});
