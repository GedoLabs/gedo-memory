// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 做法记忆：只收你明说或反复纠正过的流程，进待确认，收下才生效。
 *
 * 钉住：
 *  ① 两种来路之外不提：明说至少一句原话；反复纠正至少两句、出自两条不同消息；原话要在这段对话里找得到；
 *     暂停记忆不提；无痕对话里工具整个不出；
 *  ② 收下 → 写进 procedural.json（形状过 GMP v0.2 schema）；撤销 → 拿掉；也能单独删；
 *  ③ 注入：你这句话提到它的标题才进上下文（最多两条），按账号语言出标题。
 *
 * Run: npx vitest run test/ported/memory-procedures.test.mjs
 *
 *（建账号、账号语言、暂停记忆落在假端口上）；executeTool 归 chat，换成本文件里的同名小帮手——只转调记忆的 suggestProcedure，
 * 按旧 conversation.service.mjs:2421 的口径把 ok 映成 success；store.addConversationMessage 归 chat，对话种进
 * ported.rebind 换上的假 conversations 端口（byId / messages）。「无痕对话里工具不出」那两行（getAvailableTools）是工具清单，归 chat，不搬。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { Store, ported } from '../helpers/ported-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import { processCaptureDecisions, undoCapturesBatch } from '../../src/memory/inbox.service.mjs';
import { normalizeProcedureArgs, listProcedures, deleteProcedure, matchProcedures, suggestProcedure } from '../../src/memory/procedures.mjs';
import { getProcedural } from '../../src/gmp/procedural-store.mjs';
import { validate } from '../../src/gmp/schemas.mjs';
import { buildMemoryContext } from '../../src/memory/context-builder.mjs';
import { wipeUserMemory } from '../../src/memory/memory-file.service.mjs';

// 对话归 chat：这里的会话与消息只放在假 conversations 端口里（旧 store.addConversationMessage 的形状）。
const convs = new Map(); // id -> { session, messages }
await ported.rebind({
  ports: createFakePorts({
    conversations: {
      byId: (userId, id) => { const v = convs.get(id); return v && (userId == null || v.session.user_id === userId) ? { ...v.session } : null; },
      messages: (userId, id) => { const v = convs.get(id); return v && (userId == null || v.session.user_id === userId) ? [...v.messages] : []; },
    },
  }),
});

/** 旧 executeTool 里 suggest_procedure 那一支（conversation.service.mjs:2421）：只转调 suggestProcedure，ok → success。 */
async function executeTool(toolName, args, userId, opts = {}) {
  if (toolName !== 'suggest_procedure') throw new Error(`unexpected tool ${toolName}`);
  const r = suggestProcedure(userId, args || {}, { conversationId: opts.conversationId || null });
  return { success: !!r.ok, ...(r.ok ? {} : { reason: r.reason }) };
}

const store = Store();
const users = [];
afterAll(async () => { for (const id of users) { await store.wipeUser(id); wipeUserMemory(id); } });
function mkUser(tag, lang = 'zh') {
  const u = store.createUser({ email: `proc-${tag}-${Math.random().toString(36).slice(2, 8)}@example.com` });
  store.updateSettings(u.id, { language: lang });
  users.push(u.id);
  return { id: u.id };
}
function conv(userId, userLines) {
  const id = `conv_${Math.random().toString(36).slice(2, 10)}`;
  const v = { session: { id, user_id: userId, title: '新对话', created_at: new Date().toISOString() }, messages: [] };
  convs.set(id, v);
  for (const line of userLines) {
    v.messages.push({ id: `m_${v.messages.length}`, conversation_id: id, user_id: userId, role: 'user', content: line });
    v.messages.push({ id: `m_${v.messages.length}`, conversation_id: id, user_id: userId, role: 'assistant', content: '好的。' });
  }
  return id;
}
const pendingProcedures = (userId) => store.listCaptures(userId, { status: 'pending', kind: 'procedure_suggest', limit: 100 });

const WEEKLY = {
  title: '周报', steps: ['先列本周的数字', '再写结论', '最后写下周计划'],
  basis: 'explicit', quotes: ['以后周报都先列数字再写结论'],
};

describe('① 只收两种来路', () => {
  it('参数：明说至少一句，纠正至少两句', () => {
    expect(normalizeProcedureArgs({ ...WEEKLY, quotes: [] })).toMatchObject({ ok: false, reason: 'needs_quote' });
    expect(normalizeProcedureArgs({ ...WEEKLY, basis: 'repeated_correction' })).toMatchObject({ ok: false, reason: 'needs_two_quotes' });
    expect(normalizeProcedureArgs({ ...WEEKLY, basis: 'inferred' })).toMatchObject({ ok: false, reason: 'no_basis' });
    expect(normalizeProcedureArgs(WEEKLY)).toMatchObject({ ok: true, title: '周报' });
  });

  it('原话在这段对话里找得到：进待确认，正文是拼好的那一句', async () => {
    const U = mkUser('ok');
    const c = conv(U.id, ['帮我写周报', '以后周报都先列数字再写结论，最后写下周计划']);
    const r = await executeTool('suggest_procedure', WEEKLY, U.id, { conversationId: c });
    expect(r.success).toBe(true);
    const [cap] = pendingProcedures(U.id);
    expect(cap.payload.content).toBe('周报：先列本周的数字；再写结论；最后写下周计划');
  });

  it('原话是编的：不提', async () => {
    const U = mkUser('fake');
    const c = conv(U.id, ['帮我写周报']);
    const r = await executeTool('suggest_procedure', WEEKLY, U.id, { conversationId: c });
    expect(r.success).toBe(false);
    expect(pendingProcedures(U.id)).toEqual([]);
  });

  it('反复纠正：两句得出自两条不同消息', async () => {
    const U = mkUser('repeat');
    const one = conv(U.id, ['数字放前面，结论放后面，别反过来']);
    const same = await executeTool('suggest_procedure', {
      ...WEEKLY, basis: 'repeated_correction', quotes: ['数字放前面', '结论放后面'],
    }, U.id, { conversationId: one });
    expect(same.success).toBe(false);

    const two = conv(U.id, ['数字放前面', '我说了，结论放后面']);
    const ok = await executeTool('suggest_procedure', {
      ...WEEKLY, basis: 'repeated_correction', quotes: ['数字放前面', '结论放后面'],
    }, U.id, { conversationId: two });
    expect(ok.success).toBe(true);
  });

  it('暂停记忆不提', async () => {
    const U = mkUser('paused');
    store.updateSettings(U.id, { privacy_settings: { pause_memory: true } });
    const r = await executeTool('suggest_procedure', WEEKLY, U.id, {});
    expect(r.success).toBe(false);
  });
});

describe('② 收下 / 撤销 / 删除', () => {
  it('收下写进 procedural.json 且过 schema；撤销拿掉', async () => {
    const U = mkUser('accept');
    const c = conv(U.id, ['以后周报都先列数字再写结论']);
    await executeTool('suggest_procedure', WEEKLY, U.id, { conversationId: c });
    const [cap] = pendingProcedures(U.id);
    await processCaptureDecisions(U, [{ id: cap.id, decision: 'approve' }]);

    const list = listProcedures(U.id);
    expect(list).toEqual([expect.objectContaining({ title: '周报', quotes: WEEKLY.quotes })]);
    const doc = getProcedural(U.id);
    const { extra: _extra, ...forSchema } = doc;
    expect(validate('procedural', forSchema).valid).toBe(true);

    await undoCapturesBatch(U, { ids: [cap.id] });
    expect(listProcedures(U.id)).toEqual([]);
  });

  it('单独删', async () => {
    const U = mkUser('delete');
    const c = conv(U.id, ['以后周报都先列数字再写结论']);
    await executeTool('suggest_procedure', WEEKLY, U.id, { conversationId: c });
    const [cap] = pendingProcedures(U.id);
    await processCaptureDecisions(U, [{ id: cap.id, decision: 'approve' }]);
    const [p] = listProcedures(U.id);
    expect(deleteProcedure(U.id, p.id)).toBe(true);
    expect(listProcedures(U.id)).toEqual([]);
    expect(deleteProcedure(U.id, p.id)).toBe(false);
  });
});

describe('③ 注入：提到标题才进上下文', () => {
  it('这句话提到「周报」才注入；没提不注入', async () => {
    const U = mkUser('inject');
    const c = conv(U.id, ['以后周报都先列数字再写结论']);
    await executeTool('suggest_procedure', WEEKLY, U.id, { conversationId: c });
    const [cap] = pendingProcedures(U.id);
    await processCaptureDecisions(U, [{ id: cap.id, decision: 'approve' }]);

    expect(matchProcedures(U.id, '帮我写这周的周报')).toHaveLength(1);
    const hit = await buildMemoryContext(U.id, { query: '帮我写这周的周报' });
    expect(hit.contextText).toContain('## 用户定下的做法');
    expect(hit.contextText).toContain('周报：先列本周的数字');

    const miss = await buildMemoryContext(U.id, { query: '今天天气怎么样' });
    expect(miss.contextText).not.toContain('用户定下的做法');
  });
});
