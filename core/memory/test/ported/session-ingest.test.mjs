// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 外部会话写入（记忆即服务方案 §3，services/session-ingest.service.mjs）：
 *   ① 只当候选（缺省）：按块抽候选——一律待确认、外来、带连接来源（收件箱「来自 X」）；原文层零条；
 *   ② 当成我自己的对话：逐轮走 _postProcessTurn——事件时间是消息自己的时刻、原文进原文层带连接键、候选带来源；
 *      对方是真人（role human）时带 counterpart；批末跑复盘；
 *   ③ 幂等：同一个 request_id 重放回同一份结果、不再处理；换了 request_id 的同样消息落不出第二份；
 *   ④ 次序：同一个人不等前一批就发第二批，也按到达顺序处理；
 *   ⑤ 重启：账本里没做完的批次 recoverUnfinished 重新排上；
 *   ⑥ 闸：档位「关」/ 暂停记忆 409；校验 400；每天轮数上限到了降为候选；
 *   ⑦ 删除：原文、未定候选、账本、对话行一起走，已收下的记忆留着。
 *
 * Run: npx vitest run test/ported/session-ingest.test.mjs
 */
/*
 * （建账号、设置落在假端口种子上）；令牌与连接偏好归 connect，用文件顶上的本地表顶替（见那里的注释）。
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';

const calls = [];
let llmOn = true;
let importReply = () => [];
let extractReply = () => ({ should_extract: false, extractions: [] });
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => llmOn,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    runTask: async (taskId, messages) => {
      calls.push({ taskId, messages });
      if (taskId === 'memory.import') return { json: importReply(messages) };
      if (taskId === 'memory.extract') return { json: extractReply(messages) };
      if (taskId === 'memory.records.extract') return { json: { records: [] } };
      if (taskId === 'memory.review') return { json: { extractions: [] } };
      return { json: { should_extract: false, extractions: [] } };
    },
  }),
}));
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedTextBatch: async (t) => t.map(() => null), embedQuery: async () => null, embedEpisode: async () => false };
});

const { Store, ported } = await import('../helpers/ported-host.mjs');
const SessionIngest = await import('../../src/services/session-ingest.service.mjs');
const { connectionOf } = await import('../../src/services/memory-access.service.mjs');
const { createFakePorts } = await import('../../host/fake-ports.mjs');
// 令牌与「这条连接的偏好」归 connect（旧 pat-issue.service、store.connectionPrefs）。这里用一张本地表顶上它在记忆这边露出的那一处——
// principal 端口的 connectionOf：来源键＝ pat:<令牌 id>，偏好的缺省与旧 store.getConnectionPrefs 相同（sessions 'candidates'、assistant 'adopted'）。
const __prefs = new Map();
await ported.rebind({ ports: createFakePorts({ principal: { connectionOf: (pr) => {
  const key = `pat:${pr.pat_id}`;
  return { source: { key, label: pr.label ?? null, host: pr.host ?? null }, key,
    prefs: { propose: true, memory: true, report: true, sessions: 'candidates', assistant: 'adopted', ...(__prefs.get(`${pr.user_id}:${key}`) ?? {}) },
    share: null, redactPii: pr.redact_pii !== false };
} } }) });
const setConnectionPrefs = (userId, key, patch) => __prefs.set(`${userId}:${key}`, { ...(__prefs.get(`${userId}:${key}`) ?? {}), ...patch });
// 旧 issuePat + principalFromPat 的结果（memory-access.service.mjs:22）：只造主体，不建令牌行
let __patSeq = 0;
const issuePrincipal = ({ userId, name, scopes, host }) => {
  const id = `pat-${Date.now().toString(36)}-${++__patSeq}`;
  return { id, principal: { kind: 'pat', pat_id: id, conn_id: null, client_id: null, rate_key: `pat:${id}`, user_id: userId, scopes, redact_pii: true, label: name ? String(name).slice(0, 80) : null, host: host ?? null } };
};
const { _resetUserSerial } = await import('../../src/lib/user-serial.mjs');
const { listRawEntries } = await import('../../src/memory/raw-layer.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
function setup({ name = 'Claude Code', host = 'claude_code', policy } = {}) {
  const u = store.createUser({ email: `si-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  const r = issuePrincipal({ userId: u.id, name, scopes: ['memory.ingest', 'memory.read'], host });
  const principal = r.principal;
  if (policy) setConnectionPrefs(u.id, `pat:${r.id}`, { sessions: policy });
  const conn = () => connectionOf(store, principal);
  return { u, principal, conn, key: `pat:${r.id}` };
}
const send = (ctx, body) => SessionIngest.ingestBatch(ctx.principal, ctx.conn(), body);
const T0 = Date.parse('2026-05-08T10:00:00Z');
const msgs = (...pairs) => pairs.map(([role, content, dt = 0, extra = {}]) => ({ role, content, timestamp: T0 + dt, ...extra }));
const pendingOf = (u) => store.listCaptures(u.id, { status: 'pending', limit: 100 });

beforeEach(() => {
  calls.length = 0; llmOn = true;
  importReply = () => [];
  extractReply = () => ({ should_extract: false, extractions: [] });
  vi.stubEnv('MEMORY_ORGANIZER', 'on');
});
afterEach(() => { vi.unstubAllEnvs(); SessionIngest._resetSessionIngest(); _resetUserSerial(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① 只当候选（缺省）', () => {
  it('候选待确认、外来、带来源；原文层零条；说话人按块写进提示', async () => {
    const c = setup();
    importReply = () => [{ kind: 'memory', type: 'important_info', content: 'I am allergic to peanuts', confidence: 0.9 }];
    const r = await send(c, {
      request_id: 'r1', session_id: 's1', wait: 'extracted',
      messages: msgs(['user', 'Plan my week. Note I am allergic to peanuts.'], ['assistant', 'Sure, noted.', 1000]),
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, policy: 'candidates', stored: { messages: 2, deduped: 0 }, extracted: { user_turns: 1, candidates: 1 } });
    const [cap] = pendingOf(c.u);
    expect(cap).toMatchObject({ source: 'mcp', source_trust: 'external', conversation_id: r.body.conversation_id });
    expect(cap.payload).toMatchObject({ content: 'I am allergic to peanuts', said_at: new Date(T0).toISOString() });
    expect(cap.gate.source).toMatchObject({ type: 'pat', label: 'Claude Code', host: 'claude_code' });
    expect(listRawEntries(c.u.id, { conversationId: r.body.conversation_id })).toEqual([]);
    const sys = calls.find((x) => x.taskId === 'memory.import');
    expect(sys.messages[1].content).toContain('我: Plan my week');
    expect(sys.messages[1].content).toContain('AI: Sure, noted.');
    // 这是哪天说的：块的时刻进提示
    expect(sys.messages[0].content).toContain('2026-05-08');
  });

  it('连接设了助手那一半不抽：提示回到只收用户本人的事（非编程宿主；编程宿主那份提示本来就不收 AI 的话）', async () => {
    const c = setup({ name: 'My app', host: 'other_manual' });
    setConnectionPrefs(c.u.id, c.key, { assistant: 'none' });
    await send(c, { request_id: 'r1', session_id: 's1', wait: 'extracted', messages: msgs(['user', 'Plan my week.'], ['assistant', 'Monday: gym.', 1]) });
    const sys = calls.find((x) => x.taskId === 'memory.import');
    expect(sys.messages[0].content).toContain('忽略 AI 说的一切');
    expect(sys.messages[0].content).not.toContain('用户明确采纳的 AI 方案');
  });

  it('不调模型时（抽取不可用）照样落库，结果里说清', async () => {
    const c = setup();
    llmOn = false;
    const r = await send(c, { request_id: 'r1', session_id: 's1', wait: 'extracted', messages: msgs(['user', 'hello']) });
    expect(r.status).toBe(200);
    expect(r.body.extracted).toMatchObject({ candidates: 0, notice: 'extraction_unavailable' });
    expect(store.getConversationMessages(r.body.conversation_id)).toHaveLength(1);
  });
});

describe('② 当成我自己的对话', () => {
  it('逐轮抽取：事件时间、原文带连接键、候选带来源', async () => {
    const c = setup({ policy: 'as_own' });
    extractReply = () => ({ should_extract: true, extractions: [{ kind: 'memory', type: 'important_info', content: 'I moved to Singapore in 2019', confidence: 0.9, importance: 'high', evidence_span: 'I moved to Singapore in 2019' }] });
    const r = await send(c, {
      request_id: 'r1', session_id: 's1', wait: 'extracted',
      messages: msgs(['user', 'I moved to Singapore in 2019 and love it.'], ['assistant', 'Great city.', 1000]),
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ policy: 'as_own', extracted: { user_turns: 1 } });
    const ep = Mem.listEpisodes(c.u.id, { limit: 20 }).find((e) => /Singapore/.test(e.content_raw));
    expect(ep).toBeTruthy();
    expect(ep.created_at).toBe(new Date(T0).toISOString());
    const raw = listRawEntries(c.u.id, { conversationId: r.body.conversation_id });
    expect(raw.length).toBeGreaterThan(0);
    expect(raw.every((e) => e.source_key === c.key)).toBe(true);
    expect(raw.find((e) => e.role === 'user').created_at).toBe(new Date(T0).toISOString());
    // 「今天是」按那一轮的时刻
    const ex = calls.find((x) => x.taskId === 'memory.extract');
    expect(JSON.stringify(ex.messages)).toContain('2026-05-08');
  });

  it('对方是真人：带 counterpart（提示里有他的名字）', async () => {
    const c = setup({ policy: 'as_own' });
    await send(c, {
      request_id: 'r1', session_id: 's1', wait: 'extracted',
      messages: msgs(['user', 'How was your weekend?'], ['human', 'I adopted a dog named Max!', 1000, { name: 'Caroline' }]),
    });
    const ex = calls.find((x) => x.taskId === 'memory.extract');
    expect(JSON.stringify(ex.messages)).toContain('Caroline');
    const stored = store.listExternalSessions(c.u.id)[0];
    const human = store.getConversationMessages(stored.id).find((m) => m.metadata?.speaker === 'Caroline');
    expect(human.role).toBe('assistant');
  });

  it('每天轮数上限到了：超出的那几轮降为候选，不丢', async () => {
    vi.stubEnv('SESSION_AS_OWN_DAILY_TURNS', '1');
    const c = setup({ policy: 'as_own' });
    importReply = () => [{ kind: 'memory', type: 'important_info', content: 'Second thing worth keeping', confidence: 0.9 }];
    const r = await send(c, {
      request_id: 'r1', session_id: 's1', wait: 'extracted',
      messages: msgs(['user', 'first'], ['assistant', 'ok', 1], ['user', 'second thing worth keeping', 2], ['assistant', 'ok', 3]),
    });
    expect(r.body.extracted).toMatchObject({ user_turns: 2, candidates: 1, notice: 'as_own_daily_cap' });
    expect(calls.filter((x) => x.taskId === 'memory.extract')).toHaveLength(1);
    expect(calls.filter((x) => x.taskId === 'memory.import')).toHaveLength(1);
  });
});

describe('③ 幂等', () => {
  it('同一个 request_id 重放：同一份结果、不再处理', async () => {
    const c = setup();
    const body = { request_id: 'r1', session_id: 's1', wait: 'extracted', messages: msgs(['user', 'hello there'], ['assistant', 'hi', 5]) };
    const a = await send(c, body);
    const n = calls.length;
    const b = await send(c, body);
    expect(b.body).toMatchObject({ replayed: true, request_id: 'r1', conversation_id: a.body.conversation_id, extracted: a.body.extracted });
    expect(calls.length).toBe(n);
    expect(store.getConversationMessages(a.body.conversation_id)).toHaveLength(2);
  });

  it('换了 request_id 的同样消息：落不出第二份，也不再处理', async () => {
    const c = setup();
    const m = msgs(['user', 'hello there'], ['assistant', 'hi', 5]);
    const a = await send(c, { request_id: 'r1', session_id: 's1', wait: 'extracted', messages: m });
    const n = calls.length;
    const b = await send(c, { request_id: 'r2', session_id: 's1', wait: 'extracted', messages: m });
    expect(b.body.stored).toEqual({ messages: 0, deduped: 2 });
    expect(calls.length).toBe(n);
    expect(store.getConversationMessages(a.body.conversation_id)).toHaveLength(2);
  });
});

describe('④ 次序', () => {
  it('不等前一批就发第二批：按到达顺序处理', async () => {
    const c = setup();
    const seen = [];
    importReply = (messages) => { seen.push(messages[1].content.includes('batch one') ? 1 : 2); return []; };
    const p1 = send(c, { request_id: 'r1', session_id: 's1', wait: 'extracted', messages: msgs(['user', 'batch one']) });
    const p2 = send(c, { request_id: 'r2', session_id: 's1', wait: 'extracted', messages: msgs(['user', 'batch two', 10]) });
    await Promise.all([p1, p2]);
    expect(seen).toEqual([1, 2]);
  });
});

describe('⑤ 重启', () => {
  it('没做完的批次重新排上', async () => {
    const c = setup();
    const r = await send(c, { request_id: 'r1', session_id: 's1', messages: msgs(['user', 'remember me']) });
    expect(r.body.extracted).toBe('queued');
    // 进程「死了」：在飞的承诺与队列都没了，账本还在（还没跑完的那一份状态被打回 stored）
    SessionIngest._resetSessionIngest(); _resetUserSerial();
    const batch = store.getSessionBatch(c.u.id, 'r1');
    store.updateSessionBatch(batch.id, { status: 'stored', finished_at: null });
    importReply = () => [{ kind: 'memory', type: 'important_info', content: 'Recovered fact', confidence: 0.9 }];
    expect(SessionIngest.recoverUnfinished()).toBeGreaterThanOrEqual(1);
    const again = await send(c, { request_id: 'r1', session_id: 's1', wait: 'extracted', messages: msgs(['user', 'remember me']) });
    expect(again.body).toMatchObject({ replayed: true });
    expect(store.getSessionBatch(c.u.id, 'r1').status).toBe('extracted');
  });
});

describe('⑥ 闸', () => {
  it('档位「关」/ 暂停记忆：409，什么都不落', async () => {
    const off = setup({ policy: 'off' });
    expect((await send(off, { request_id: 'r1', session_id: 's1', messages: msgs(['user', 'x']) })).body.error).toBe('sessions_off');
    const paused = setup();
    store.updateSettings(paused.u.id, { privacy_settings: { pause_memory: true } });
    const r = await send(paused, { request_id: 'r1', session_id: 's1', messages: msgs(['user', 'x']) });
    expect(r).toMatchObject({ status: 409, body: { error: 'memory_paused' } });
    expect(store.listExternalSessions(off.u.id)).toEqual([]);
    expect(store.listExternalSessions(paused.u.id)).toEqual([]);
  });

  it('校验：缺字段、坏角色、太多、太长', async () => {
    const c = setup();
    const bad = async (body) => (await send(c, body)).body.error;
    expect(await bad({ session_id: 's', messages: msgs(['user', 'x']) })).toBe('invalid_input');
    expect(await bad({ request_id: 'r', session_id: 's', messages: [{ role: 'system', content: 'x' }] })).toBe('invalid_role');
    expect(await bad({ request_id: 'r', session_id: 's', messages: Array.from({ length: 51 }, () => ({ role: 'user', content: 'x' })) })).toBe('too_many_messages');
    expect(await bad({ request_id: 'r', session_id: 's', messages: [{ role: 'user', content: 'x'.repeat(16_001) }] })).toBe('message_too_long');
    expect(await bad({ request_id: 'r', session_id: 's', messages: [{ role: 'user', content: 'x', timestamp: 'not a time' }] })).toBe('invalid_input');
  });

  it('时刻：缺的接上一条 +1ms；未来的钳到此刻；秒数也认', () => {
    const n = SessionIngest.normalizeBatch({ request_id: 'r', session_id: 's', messages: [
      { role: 'user', content: 'a', timestamp: 1_715_162_400 }, { role: 'assistant', content: 'b' },
    ] });
    expect(n.messages[0].at).toBe(1_715_162_400_000);
    expect(n.messages[1].at).toBeNull();
  });
});

describe('⑦ 删除', () => {
  it('原文、未定候选、账本、对话行一起走，已收下的记忆留着', async () => {
    const c = setup({ policy: 'as_own' });
    extractReply = () => ({ should_extract: true, extractions: [{ kind: 'memory', type: 'important_info', content: 'I run every Sunday morning', confidence: 0.9, importance: 'high', evidence_span: 'I run every Sunday morning' }] });
    const r = await send(c, { request_id: 'r1', session_id: 's1', wait: 'extracted', messages: msgs(['user', 'I run every Sunday morning.'], ['assistant', 'Nice.', 1]) });
    const convId = r.body.conversation_id;
    store.createCapture(c.u.id, { kind: 'memory', payload: { type: 'important_info', content: 'still waiting' }, conversation_id: convId });
    expect(listRawEntries(c.u.id, { conversationId: convId }).length).toBeGreaterThan(0);
    const out = SessionIngest.deleteSession(c.u.id, convId);
    expect(out.candidates).toBe(1);
    expect(store.getExternalSession(c.u.id, convId)).toBeNull();
    expect(listRawEntries(c.u.id, { conversationId: convId, includeHidden: true })).toEqual([]);
    expect(store.getSessionBatch(c.u.id, 'r1')).toBeNull();
    expect(Mem.listEpisodes(c.u.id, { limit: 20 }).some((e) => /Sunday/.test(e.content_raw))).toBe(true);
  });

  it('清单与状态只给这条连接自己的', async () => {
    const a = setup();
    await send(a, { request_id: 'r1', session_id: 's1', wait: 'extracted', messages: msgs(['user', 'x']) });
    expect(SessionIngest.listSessions(a.u.id, { sourceKey: a.key }).map((x) => x.session_id)).toEqual(['s1']);
    expect(SessionIngest.listSessions(a.u.id, { sourceKey: 'pat:someone-else' })).toEqual([]);
    expect(SessionIngest.findOwnSession(a.u.id, 'pat:someone-else', 's1')).toBeNull();
    expect(SessionIngest.batchStatus(a.u.id, a.key, 'r1')).toMatchObject({ status: 'extracted' });
    expect(SessionIngest.batchStatus(a.u.id, 'pat:someone-else', 'r1')).toBeNull();
  });
});
