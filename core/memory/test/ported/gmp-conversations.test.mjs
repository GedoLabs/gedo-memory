// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * GMP 会话原文 sidecar。
 *
 * 包里今天带走的是**已经被抽取过的结论**。换一套系统时，用户应该还能带走那些结论
 * 是从哪些话里来的 —— 否则对方只能接受我们抽取器当时的判断，连重抽一次的机会都没有。
 * 这也是「自家会话回扫由 GMP 导入解决」（Q11）的前提：没有这个文件，那条路没有原料。
 *
 * 钉四条不导 —— 每一条漏掉都是**静默**的：包照样生成、照样能导入，只是多带了本不
 * 该带的东西，而带出去就收不回来了。
 *   ① 无痕会话（当初的承诺就是「不留」）；
 *   ② 临时产物消息（助手代写的简历进了包，下一站就会被当成用户履历）；
 *   ③ 附件二进制与签名 URL（包不该变成网盘，签名 URL 更不该被带到别处）；
 *   ④ 关掉开关时整个 sidecar 不出现。
 *
 * Run: npx vitest run test/ported/gmp-conversations.test.mjs
 *
 *（建账号、删账号落在假端口种子上）；会话归 chat：store.ensureRoleLine / addConversationMessage 改成本文件里的种子
 *（旧 store.mjs:3223 / 3400 的行形状：线 id line_<角色>_<人>、kind:'line'、无痕会话建行时定死 memory_mode:'temporary'），
 * 落在 ported.rebind 换上的 conversations 端口（listAll / messages / byId，筛法与排序照旧 store.mjs:3102 / 3177）；
 * 测试体里照旧写 store.xxx，这两个方法由本地的 store 代理接走。没有不搬的块。
 */

import { describe, it, expect, afterAll } from 'vitest';
import JSZip from 'jszip';
import { randomUUID } from 'node:crypto';
import { Store, ported } from '../helpers/ported-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { validate } from '../../src/gmp/schemas.mjs';

// ── 会话种子（会话归 chat）：旧 store.addConversationMessage / ensureRoleLine 的行形状，经 conversations 端口交给引擎 ──
const chatConvs = new Map(); // id -> 会话行
const chatMsgs = [];          // 消息行（扁平，旧 conversationMessages 同形）
const nowIso = () => new Date().toISOString();
const chatSeed = {
  /** 旧 store.mjs:3223（只留这里用到的：建行、无痕定死、角色、touch、消息行）。 */
  addConversationMessage(conversationId, userId, { role, content, metadata, title, touch = true, memoryMode = 'standard', roleId = null }) {
    let conv = chatConvs.get(conversationId);
    if (!conv) {
      conv = {
        id: conversationId, user_id: userId, title: title || '新对话',
        ...(typeof roleId === 'string' && roleId ? { role_id: roleId } : {}),
        ...(memoryMode === 'temporary' ? { memory_mode: 'temporary' } : {}),
        created_at: nowIso(), updated_at: nowIso(),
      };
      chatConvs.set(conversationId, conv);
    } else if (title && conv.title === '新对话') conv.title = title;
    if (touch !== false) conv.updated_at = nowIso();
    const msg = { id: randomUUID(), conversation_id: conversationId, user_id: userId, role, content, metadata: metadata || {}, created_at: nowIso() };
    chatMsgs.push(msg);
    return { ...msg };
  },
  /** 旧 store.mjs:3400（新建那一支）。 */
  ensureRoleLine(userId, roleId, { title } = {}) {
    if (!userId || !roleId) return null;
    const id = `line_${roleId}_${userId}`;
    let conv = chatConvs.get(id);
    if (!conv) {
      conv = { id, user_id: userId, kind: 'line', role_id: roleId, title: title || roleId, created_at: nowIso(), updated_at: nowIso() };
      chatConvs.set(id, conv);
    }
    return { ...conv };
  },
};
const messagesOf = (conversationId) => chatMsgs
  .filter((m) => m.conversation_id === conversationId)
  .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
  .map((m) => ({ ...m }));
await ported.rebind({
  ports: createFakePorts({
    conversations: {
      /** 旧 store.mjs:3102 listConversations 的筛法与排序。 */
      listAll: (userId, { archived = false, kind = null, includeExternal = false } = {}) => [...chatConvs.values()]
        .filter((c) => c.user_id === userId)
        .filter((c) => includeExternal || c.kind !== 'external')
        .filter((c) => archived === 'all' || !!c.archived === archived)
        .filter((c) => !kind || (c.kind === 'line' ? 'line' : 'chat') === kind)
        .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))
        .map((c) => {
          const msgs = messagesOf(c.id);
          return { ...c, pinned: !!c.pinned, archived: !!c.archived, last_message: msgs.length ? msgs[msgs.length - 1].content : null };
        }),
      /** 旧 store.mjs:3177 getConversationMessages（不认人：主人由适配器带，给了就核对）。 */
      messages: (userId, conversationId) => {
        const c = chatConvs.get(conversationId);
        if (!c || (userId && c.user_id !== userId)) return [];
        return messagesOf(conversationId);
      },
      /** 旧 store.mjs:3170 getConversation。 */
      byId: (userId, conversationId) => {
        const c = chatConvs.get(conversationId);
        return c && (!userId || c.user_id === userId) ? { ...c } : null;
      },
    },
  }),
});

/** 旧测试里的 store：引擎 Store（经 ported-host）+ 上面两个会话种子方法。 */
const engineStore = Store();
const store = new Proxy({}, { get: (_t, k) => (Object.hasOwn(chatSeed, k) ? chatSeed[k] : engineStore[k]) });
const users = [];

function freshUser() {
  const u = store.createUser({ email: `gmpconv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  users.push(u);
  return u;
}
/**
 * 每次跑用新的会话 id。写死的 id 在**共享的 dev 数据目录**里会撞上上一次跑崩后
 * 留下的同名行 —— 那一行属于另一个 user，于是这一次的消息被挂到别人的会话上，
 * 测试红得莫名其妙（09-12 真踩过一次）。
 */
const cid = (tag) => `conv_${tag}_${Math.random().toString(36).slice(2, 8)}`;
afterAll(async () => { for (const u of users) await store.wipeUser(u.id); });

/** 导出后把 sidecar 读回来（单片）。 */
async function packOf(userId, opts = {}) {
  const { buffer, manifest, warnings } = await buildPack(userId, { includeAdapters: false, ...opts });
  const zip = await JSZip.loadAsync(buffer);
  const file = zip.file('conversations.jsonl');
  const text = file ? await file.async('string') : null;
  return {
    manifest, warnings, zip,
    names: Object.keys(zip.files),
    convs: text ? text.trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [],
  };
}

describe('① 一行一条会话，形状与 spec 一致', () => {
  it('线与普通对话都进包，带 kind / role_id / 消息时间', async () => {
    const u = freshUser();
    const line = store.ensureRoleLine(u.id, 'guide', { title: '导游' });
    store.addConversationMessage(line.id, u.id, { role: 'user', content: '十月想去京都' });
    store.addConversationMessage(line.id, u.id, { role: 'assistant', content: '先定日期与人数。' });
    const plain = cid('plain');
    store.addConversationMessage(plain, u.id, { role: 'user', content: '我下个月入职新公司' });

    const { convs, manifest } = await packOf(u.id);
    expect(convs.length).toBe(2);
    expect(manifest.stats.conversations).toBe(2);
    expect(manifest.stats.conversation_parts).toBe(1);

    const l = convs.find(c => c.id === line.id);
    expect(l).toMatchObject({ kind: 'line', role_id: 'guide', title: '导游' });
    expect(l.messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(l.messages[0]).toMatchObject({ content: '十月想去京都' });
    expect(typeof l.messages[0].ts).toBe('string');
    expect(convs.find(c => c.id === plain).kind).toBe('chat');
  });

  it('manifest 仍然过 schema —— stats 是 additionalProperties:false，新键不加进 spec 就验不过', async () => {
    const u = freshUser();
    store.addConversationMessage(cid('x'), u.id, { role: 'user', content: '一句话' });
    const { manifest, warnings } = await packOf(u.id);
    expect(validate('manifest', manifest).valid).toBe(true);
    expect(warnings).toEqual([]);
  });
});

describe('② 四条不导', () => {
  it('无痕会话整条不进包', async () => {
    const u = freshUser();
    const keep = cid('keep');
    store.addConversationMessage(cid('temp'), u.id, { role: 'user', content: '这段别留', memoryMode: 'temporary' });
    store.addConversationMessage(keep, u.id, { role: 'user', content: '这段可以留' });
    const { convs } = await packOf(u.id);
    expect(convs.map(c => c.id)).toEqual([keep]);
  });

  it('临时产物消息不进包 —— 助手代写的简历带出去就成了「用户履历」', async () => {
    const u = freshUser();
    const cv = cid('cv');
    store.addConversationMessage(cv, u.id, { role: 'user', content: '帮我写份简历' });
    store.addConversationMessage(cv, u.id, {
      role: 'assistant', content: '张三，10 年产品经验，曾任 X 公司 CTO',
      metadata: { ephemeral: 'deliverable' },
    });
    const { convs } = await packOf(u.id);
    expect(convs[0].messages.map(m => m.content)).toEqual(['帮我写份简历']);
  });

  it('附件只留名录：二进制与签名 URL 都不出包', async () => {
    const u = freshUser();
    store.addConversationMessage(cid('att'), u.id, {
      role: 'user', content: '看看这份 offer',
      metadata: { attachments: [{ name: 'offer.pdf', mime: 'application/pdf', url: 'https://x/signed?token=secret', size: 12345 }] },
    });
    const { convs } = await packOf(u.id);
    expect(convs[0].messages[0].attachments).toEqual([{ name: 'offer.pdf', mime: 'application/pdf' }]);
    expect(JSON.stringify(convs[0])).not.toContain('token=secret');
  });

  it('段标记等空正文消息不进包（是排版不是内容）', async () => {
    const u = freshUser();
    const line = store.ensureRoleLine(u.id, 'coach', { title: '教练' });
    store.addConversationMessage(line.id, u.id, { role: 'user', content: '第一段说的话' });
    store.addConversationMessage(line.id, u.id, {
      role: 'assistant', content: '', metadata: { kind: 'segment_start', segment_id: 'seg_x' },
    });
    const { convs } = await packOf(u.id);
    expect(convs[0].messages.map(m => m.content)).toEqual(['第一段说的话']);
  });

  it('conversations:false → 整个 sidecar 不出现，stats 里也不留空计数', async () => {
    const u = freshUser();
    store.addConversationMessage(cid('off'), u.id, { role: 'user', content: '一句话' });
    const { names, manifest, convs } = await packOf(u.id, { conversations: false });
    expect(names).not.toContain('conversations.jsonl');
    expect(convs).toEqual([]);
    expect(manifest.stats.conversations).toBeUndefined();
    expect(manifest.stats.conversation_parts).toBeUndefined();
  });

  it('一条可导消息都没有的账号：不出空文件', async () => {
    const u = freshUser();
    store.addConversationMessage(cid('onlydraft'), u.id, {
      role: 'assistant', content: '草稿', metadata: { ephemeral: 'draft' },
    });
    const { names, manifest } = await packOf(u.id);
    expect(names).not.toContain('conversations.jsonl');
    expect(manifest.stats.conversations).toBeUndefined();
  });
});

describe('③ 分片（§4.1）', () => {
  it('超过阈值切下一片：文件名编号，manifest 记片数，且一条会话不被拆开', async () => {
    const u = freshUser();
    for (let i = 0; i < 4; i += 1) {
      store.addConversationMessage(cid(`big${i}`), u.id, { role: 'user', content: 'x'.repeat(400) });
    }
    // shardBytes 是测试专用的缝：真造一个 32 MB 的包只是为了验同一段循环。
    const { buffer, manifest } = await buildPack(u.id, { includeAdapters: false, shardBytes: 600 });
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).filter(n => n.startsWith('conversations'));
    expect(names.sort()).toEqual([
      'conversations.001.jsonl', 'conversations.002.jsonl',
      'conversations.003.jsonl', 'conversations.004.jsonl',
    ]);
    expect(manifest.stats).toMatchObject({ conversations: 4, conversation_parts: 4 });
    // 多片时**不**再出现那个不带编号的名字 —— 两种都在会让导入端读两遍
    expect(names).not.toContain('conversations.jsonl');

    // 每一片本身都是合法 NDJSON（会话没被从中间切断）
    let total = 0;
    for (const n of names) {
      const lines = (await zip.file(n).async('string')).trim().split('\n').filter(Boolean);
      for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
      total += lines.length;
    }
    expect(total).toBe(4);
  });
});
