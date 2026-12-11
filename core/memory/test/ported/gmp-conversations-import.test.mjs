// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 会话原文导入：当作一份来源，不直落碎片。
 *
 * 三条判断合起来才是这一批的意思：
 *   ① 包里的 `episodes.jsonl` 是对方账号**已经确认过**的事实 → 直落照旧；
 *      `conversations.jsonl` 是**原料**，一半还是助手在说话 → 走导入管线，
 *      照常过分块 / 提取 / 自动收下三道闸。两条路不能混。
 *   ② **一包一来源**：按会话拆成几十个来源会把「我的资料」冲垮，
 *      也会让 archiveFilesLimit（30 个）一次导入就见底。
 *   ③ **不写回对话记录**（Q12）：导入的会话是原料与档案，不是用户在本账号的
 *      对话历史。写回去的话「其他对话」列表里会多出几十条他从没在这里聊过的对话。
 *
 * Run: npx vitest run test/ported/gmp-conversations-import.test.mjs
 */

/*
 * （建账号、设置落在假端口种子上）；对话与消息归 chat，用文件顶上的本地表顶替 conversations 端口。
 * 没搬：④「回顾这段对话」（POST /v1/conversations/:id/review 的路由归 chat；它调的 conversationsToSource 在 ③ 里已测）。
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { Store, ported } from '../helpers/ported-host.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { importPack } from '../../src/gmp/importer.mjs';
import * as SourceStore from '../../src/memory/source-store.mjs';
import { parseSourceInput } from '../../src/services/source-parsers/index.mjs';
import { conversationsToSource, conversationToDoc } from '../../src/services/conversations-source.service.mjs';
import { parseGedoConversations, looksLikeGedo } from '../../src/services/source-parsers/chat/gedo.mjs';

// 对话与消息归 chat（旧 store 的 conversations / conversationMessages）。记忆经 conversations 端口读它们（导出时列全部对话、取消息）——
// 用一张本地表顶上端口的 listAll / byId / messages，addConversationMessage 照旧 store 的做法：第一条消息顺手建对话行。
const { createFakePorts } = await import('../../host/fake-ports.mjs');
const __convs = new Map();   // id → { row, messages }
const __now = () => new Date().toISOString();
function addConversationMessage(conversationId, userId, { role, content, metadata = {} }) {
  let c = __convs.get(conversationId);
  if (!c) { c = { row: { id: conversationId, user_id: userId, title: null, kind: 'chat', archived: false, created_at: __now(), updated_at: __now() }, messages: [] }; __convs.set(conversationId, c); }
  const msg = { id: `msg_${Math.random().toString(36).slice(2, 12)}`, conversation_id: conversationId, user_id: userId, role, content, metadata, created_at: __now() };
  c.messages.push(msg); c.row.updated_at = msg.created_at;
  return { ...msg };
}
await ported.rebind({ ports: createFakePorts({ conversations: {
  listAll: (userId) => [...__convs.values()].filter((c) => c.row.user_id === userId).map((c) => ({ ...c.row })),
  byId: (userId, id) => { const c = __convs.get(id); return c && (!userId || c.row.user_id === userId) ? { ...c.row } : null; },
  messages: (_userId, id) => (__convs.get(id)?.messages ?? []).map((m) => ({ ...m })),
} }) });

const store = Store();
const users = [];
const tag = () => Math.random().toString(36).slice(2, 8);

function freshUser(prefix) {
  const u = store.createUser({ email: `${prefix}-${Date.now()}-${tag()}@t.dev`, password_hash: null });
  users.push(u);
  return u;
}
const cid = (t) => `conv_${t}_${tag()}`;
afterAll(async () => { for (const u of users) await store.wipeUser(u.id); });

/** 造一个带两条会话的源账号，导出成包。 */
async function packWithTwoConversations() {
  const src = freshUser('impsrc');
  const a = cid('a');
  addConversationMessage(a, src.id, { role: 'user', content: '我在犹豫要不要换城市' });
  addConversationMessage(a, src.id, { role: 'assistant', content: '顾虑是什么？' });
  addConversationMessage(cid('b'), src.id, { role: 'user', content: 'Netflix 涨价了' });
  const { buffer } = await buildPack(src.id, { includeAdapters: false });
  return { src, buffer };
}

describe('① 一包一来源，走管线不直落', () => {
  it('导入后是 1 个 chat_export 来源（platform=gedo，channel=gmp），排队等抽取', async () => {
    const { buffer } = await packWithTwoConversations();
    const dst = freshUser('impdst');
    const summary = await importPack(dst.id, buffer);

    expect(summary.conversations_queued).toBe(2);
    expect(summary.conversations_source_id).toMatch(/^src_/);
    expect(summary.warnings).toEqual([]);

    const sources = SourceStore.listSources(dst.id);
    expect(sources.length).toBe(1);
    expect(sources[0]).toMatchObject({
      id: summary.conversations_source_id,
      type: 'chat_export',
      platform: 'gedo',
      status: 'queued',
    });
    expect(sources[0].origin).toMatchObject({ channel: 'gmp', conv_count: 2 });
    expect(sources[0].purposes).toEqual({ archive: true, extract: true });
    // 会话没有变成碎片 —— 它们要先过确认漏斗
    expect(summary.episodes_added).toBe(0);
  });

  it('Q12：不写回本账号的对话记录', async () => {
    const { buffer } = await packWithTwoConversations();
    const dst = freshUser('impq12');
    await importPack(dst.id, buffer);
    expect(store.listConversations(dst.id, { archived: 'all' })).toEqual([]);
  });

  it('dryRun 只报数不建来源', async () => {
    const { buffer } = await packWithTwoConversations();
    const dst = freshUser('impdry');
    const summary = await importPack(dst.id, buffer, { dryRun: true });
    expect(summary.conversations_queued).toBe(2);
    expect(summary.conversations_source_id).toBeNull();
    expect(SourceStore.listSources(dst.id)).toEqual([]);
  });

  it('没有 sidecar 的老包照旧导入（计数为 0，不报警告）', async () => {
    const src = freshUser('impold');
    const { buffer } = await buildPack(src.id, { includeAdapters: false, conversations: false });
    const dst = freshUser('impold2');
    const summary = await importPack(dst.id, buffer);
    expect(summary.conversations_queued).toBe(0);
    expect(summary.conversations_source_id).toBeNull();
    expect(summary.warnings).toEqual([]);
  });
});

describe('② gedo 解析分支', () => {
  it('落库的原文能被解析器认出来 —— 连平台提示都不用给', async () => {
    const { buffer } = await packWithTwoConversations();
    const dst = freshUser('impparse');
    const summary = await importPack(dst.id, buffer);
    const raw = fs.readFileSync(SourceStore.rawPath(dst.id, summary.conversations_source_id));

    const parsed = await parseSourceInput({ buffer: raw, type: 'chat_export' });
    expect(parsed.kind).toBe('conversations');
    expect(parsed.convs.length).toBe(2);
    // 与复盘抽取同一套「我 / AI」称呼：两条路读到的东西必须一样
    expect(parsed.convs.map(c => c.text).join('\n')).toContain('我: 我在犹豫要不要换城市');
    expect(parsed.convs.map(c => c.text).join('\n')).toContain('AI: 顾虑是什么？');
  });

  it('形状探测要两个条件同时成立 —— 只有 messages[].role 不算数', () => {
    const ok = [{ id: 'c', kind: 'chat', messages: [{ role: 'user', content: 'x' }] }];
    expect(looksLikeGedo(ok)).toBe(true);
    expect(looksLikeGedo({ items: ok })).toBe(true);
    expect(looksLikeGedo(ok[0])).toBe(true);                                  // 单条会话对象
    // OpenAI 系的各种文件里 messages[].role 到处都是，单凭它认「这是自家的」太松
    expect(looksLikeGedo([{ messages: [{ role: 'user', content: 'x' }] }])).toBe(false);
    expect(looksLikeGedo([{ kind: 'chat' }])).toBe(false);
    expect(looksLikeGedo([])).toBe(false);
    expect(looksLikeGedo(null)).toBe(false);
  });

  it('空正文的消息不进原文，整条会话没内容就不出现', () => {
    const convs = parseGedoConversations([
      { id: 'a', kind: 'chat', title: '有内容', updated_at: '2026-09-01T00:00:00Z', messages: [{ role: 'user', content: '一句话' }, { role: 'assistant', content: '  ' }] },
      { id: 'b', kind: 'line', title: '全空', messages: [{ role: 'user', content: '' }] },
    ]);
    expect(convs.length).toBe(1);
    expect(convs[0]).toMatchObject({ title: '有内容', text: '我: 一句话' });
    expect(convs[0].updated_at).toBe(Date.parse('2026-09-01T00:00:00Z'));
  });

  it('NDJSON（一行一个对象）也认 —— sidecar 本来就是这个形状', async () => {
    const ndjson = [
      { id: 'a', kind: 'chat', title: 'A', messages: [{ role: 'user', content: '第一条会话' }] },
      { id: 'b', kind: 'chat', title: 'B', messages: [{ role: 'user', content: '第二条会话' }] },
    ].map(c => JSON.stringify(c)).join('\n');
    const parsed = await parseSourceInput({ text: ndjson, type: 'chat_export' });
    expect(parsed.kind).toBe('conversations');
    expect(parsed.convs.map(c => c.title)).toEqual(['A', 'B']);
  });
});

describe('③ conversationsToSource 本身', () => {
  it('一条会话也能单独建来源（R3「回顾这段对话」走同一个函数）', () => {
    const u = freshUser('c2s');
    const out = conversationsToSource(u.id, [
      { id: 'x', kind: 'chat', title: '就这一段', messages: [{ id: 'm1', role: 'user', content: '算了，不搬了' }] },
    ], { origin: { channel: 'manual', conversation_id: 'x' }, purposes: { archive: false, extract: true } });

    expect(out.conv_count).toBe(1);
    // archive:false 是「只抽取不留档案」—— createSource 此前把它写死成 true
    expect(out.source.purposes).toEqual({ archive: false, extract: true });
    expect(out.source.origin).toMatchObject({ channel: 'manual', conversation_id: 'x', conv_count: 1 });
    expect(fs.existsSync(SourceStore.rawPath(u.id, out.source.id))).toBe(true);
  });

  it('没有一条可用会话时不建空来源', () => {
    const u = freshUser('c2sempty');
    expect(conversationsToSource(u.id, [])).toBeNull();
    expect(conversationsToSource(u.id, [{ id: 'x', kind: 'chat' }])).toBeNull();      // 没有 messages
    expect(conversationsToSource(u.id, [{ id: 'x', messages: [] }])).toBeNull();
    expect(SourceStore.listSources(u.id)).toEqual([]);
  });
});

