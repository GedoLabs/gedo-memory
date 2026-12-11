// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 信任面 V1：权威派生 / 证据 / 本轮记忆投影。
 *
 * 这组守的是三件**不会自己报错**的事：
 *   ① authority 由写入路径派生，写入方不能自报——让调用方自填等于把「这条可信吗」
 *      交给最没资格回答的人（MCP 工具、导入管线、外部 Agent 都会给自己打满分）；
 *   ② 证据在抽取那一刻采集、随确认原样搬进 episode——事后补不回来；
 *   ③ 注入模板与 layers.episodic.items 一一对应——两边各算一份必然会漂，
 *      而漂了之后界面上显示的「本轮用了这几条」就是假的。
 *
 * Run: npx vitest run test/ported/memory-trust-v1.test.mjs
 *
 * 绑上测试宿主（旧测试不碰 Store，引擎里的 Store() 要宿主）。
 */
import { describe, it, expect, afterAll } from 'vitest';
import '../helpers/ported-host.mjs';
import { addEpisode, listEpisodes, wipeUserMemory, setEpisodeFlag } from '../../src/memory/memory-file.service.mjs';
import { createEpisode, normalizeEvidence, episodeFingerprint, EPISODE_STATUSES } from '../../src/memory/types.mjs';
import { deriveTrust, TRUST_BY_ORIGIN, AUTHORITIES } from '../../src/memory/trust.mjs';
import { buildMemoryContext } from '../../src/memory/context-builder.mjs';

const users = [];
const U = (s) => { const id = `trust-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`; users.push(id); return id; };
afterAll(() => { for (const u of users) { try { wipeUserMemory(u); } catch { /* best effort */ } } });

describe('authority 由写入路径派生', () => {
  it('每条入口各自落到正确的档', () => {
    const expected = {
      manual: 'user_authored',
      onboarding: 'user_authored',
      quick_log: 'user_authored',
      inbox_confirm: 'user_confirmed',
      visitor_approve: 'user_confirmed',
      chat_auto: 'auto_saved',
      chat_tool: 'auto_saved',
      import_auto: 'auto_saved',
      review_auto: 'auto_saved',
      consolidation: 'auto_saved',
      // 你采纳的 AI 方案（10-27，记忆即服务 §3.8）
      chat_ai_adopted: 'ai_adopted',
      review_ai_adopted: 'ai_adopted',
      // agent 笔记（Q10）：只定义，还没有写入方
      session_ai_stated: 'ai_stated',
      provisional: 'provisional',
      // 分级存储（2026-10 §4.3）：对话里以未确认态落库的 normal / 低分件
      chat_provisional: 'provisional',
      mcp: 'external',
      gmp_import: 'external',
      memories_list: 'external',
      legacy_import: 'external',
    };
    for (const [origin, authority] of Object.entries(expected)) {
      expect(deriveTrust(origin), origin).toMatchObject({ authority, known: true });
    }
    // 表里每一条都被断言过：新增入口忘了写断言时这一行会红。
    expect(Object.keys(TRUST_BY_ORIGIN).sort()).toEqual(Object.keys(expected).sort());
  });

  it('未登记的路径落保守值且标 known:false（不是静默通过）', () => {
    const r = deriveTrust('some-new-path');
    expect(r).toMatchObject({ authority: 'auto_saved', provenance: 'extracted', known: false });
  });

  it('权威五档与 provenance 三值不是同一个轴——同一条可以既是 extracted 又是 user_confirmed', () => {
    const uid = U('axes');
    const ep = addEpisode(uid, {
      type: 'important_info', contentRaw: '我确认过的一条', tags: [], source: 'auto_extract',
      writeOrigin: 'inbox_confirm',
    });
    expect(ep.authority).toBe('user_confirmed');
    expect(ep.provenance.kind).toBe('extracted');
    expect(AUTHORITIES).toContain(ep.authority);
  });

  it('显式 authority 压过派生值（回填脚本按存量证据定权威）', () => {
    const uid = U('explicit');
    const ep = addEpisode(uid, {
      type: 'important_info', contentRaw: '存量回填', tags: [], source: 'text',
      writeOrigin: 'chat_auto', authority: 'user_authored',
    });
    expect(ep.authority).toBe('user_authored');
  });

  it('非法 authority 被钳制，不会写进库', () => {
    const ep = createEpisode({
      id: 'x', userId: 'u', type: 'important_info', contentRaw: 'x', tags: [], source: 'text',
      authority: 'god_mode',
    });
    expect(ep.authority).toBe('auto_saved');
  });
});

describe('episode 的信任字段', () => {
  it('新建时字段齐备且默认值保守', () => {
    const ep = createEpisode({ id: 'e', userId: 'u', type: 'important_info', contentRaw: '内容', tags: [], source: 'text' });
    expect(ep.status).toBe('active');
    expect(ep.evidence).toEqual([]);
    expect(ep.supersedes).toEqual([]);
    expect(ep.superseded_by).toBeNull();
    expect(ep.last_accessed_at).toBeNull();
    expect(ep.updated_at).toBeTruthy();
    expect(ep.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  });

  it('指纹忽略标点与大小写，但区分类型——「记住了」和「删掉它」不该撞', () => {
    expect(episodeFingerprint('important_info', '我住在上海')).toBe(episodeFingerprint('important_info', '我住在上海！'));
    expect(episodeFingerprint('important_info', 'Hello World')).toBe(episodeFingerprint('important_info', 'helloworld'));
    expect(episodeFingerprint('important_info', 'x')).not.toBe(episodeFingerprint('decision', 'x'));
  });

  it('证据去重、去空、限长，且按 hash 认同一段原话', () => {
    const ev = normalizeEvidence([
      { kind: 'turn', excerpt: '我现在住上海', hash: 'h1' },
      { kind: 'turn', excerpt: '我现在住上海（另一路带进来的同一句）', hash: 'h1' },
      { kind: 'chunk', excerpt: '', hash: 'h2' },
      { kind: '不认识的类型', excerpt: 'y'.repeat(400) },
    ]);
    expect(ev).toHaveLength(2);
    expect(ev[0].hash).toBe('h1');
    expect(ev[1].kind).toBe('capture');          // 非法 kind 落 capture
    expect(ev[1].excerpt.length).toBe(300);      // 摘录截断
  });

  it('setEpisodeFlag 改任何字段都刷新 updated_at，并接受信任面补丁', () => {
    const uid = U('patch');
    const ep = addEpisode(uid, { type: 'important_info', contentRaw: '待改', tags: [], source: 'text', writeOrigin: 'manual' });
    const before = ep.updated_at;
    const after = setEpisodeFlag(uid, ep.id, { status: 'superseded', superseded_by: 'other-id' });
    expect(after.status).toBe('superseded');
    expect(after.superseded_by).toBe('other-id');
    expect(Date.parse(after.updated_at)).toBeGreaterThanOrEqual(Date.parse(before));
    expect(EPISODE_STATUSES).toContain(after.status);
  });

  it('非法 status 落 active——脏值不该让检索过滤器静默出错', () => {
    const uid = U('badstatus');
    const ep = addEpisode(uid, { type: 'important_info', contentRaw: 'x', tags: [], source: 'text', status: 'whatever' });
    expect(ep.status).toBe('active');
  });
});

describe('本轮记忆投影（memory_used 的数据源）', () => {
  it('layers.episodic.items 与注入文本一一对应，且只带摘录不带全文', async () => {
    const uid = U('used');
    // 意图门控：只有 goal_planning / task_check / reflection 会开 L4（casual 不开），
    // 而关键词路是**整句子串**匹配（§8.2 已立碑）——所以查询词必须整段落在正文里。
    const q = '复盘';
    const long = `${q}：我在上海的美团做后端，负责订单系统的稳定性。` + '细节'.repeat(200);
    addEpisode(uid, { type: 'important_info', contentRaw: long, tags: [], source: 'text', writeOrigin: 'manual' });
    addEpisode(uid, { type: 'important_info', contentRaw: `${q} 我在上海买了房`, tags: [], source: 'chat', writeOrigin: 'chat_auto' });

    const ctx = await buildMemoryContext(uid, { query: q, maxEpisodes: 5 });
    const items = ctx.layers.episodic?.items || [];
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBe(ctx.layers.episodic.count);

    for (const [i, item] of items.entries()) {
      expect(item.ref).toBe(`M${i + 1}`);
      // 引用号必须真的出现在注入文本里——不然界面上的 [M1] 指向一个模型没见过的编号
      expect(ctx.layers.episodic.text).toContain(`[${item.ref}]`);
      expect(item.excerpt.length).toBeLessThanOrEqual(120);
      expect(item.id).toBeTruthy();
      expect(item).toHaveProperty('authority');
      expect(item).toHaveProperty('match');
    }
    // 投影里不该出现整段正文（它要过 SSE、进 metadata、被反复拉历史）
    expect(JSON.stringify(items).length).toBeLessThan(2000);
  });

  it('注入模板声明了「回忆不是权威事实」与纠正优先', async () => {
    const uid = U('decl');
    addEpisode(uid, { type: 'important_info', contentRaw: '复盘：我叫张三', tags: [], source: 'text', writeOrigin: 'manual' });
    const ctx = await buildMemoryContext(uid, { query: '复盘', maxEpisodes: 3 });
    const text = ctx.layers.episodic?.text || '';
    expect(text).toContain('回忆');
    expect(text).toContain('纠正');
  });

  it('provisional 的条目在注入时带「未经确认」标注（pending 永不进这里）', async () => {
    const uid = U('prov');
    addEpisode(uid, {
      type: 'important_info', contentRaw: '复盘：来自导入的未确认说法', tags: [], source: 'import',
      writeOrigin: 'provisional', status: 'provisional',
    });
    const ctx = await buildMemoryContext(uid, { query: '复盘', maxEpisodes: 3 });
    const text = ctx.layers.episodic?.text || '';
    if (text) expect(text).toContain('未经确认');
    const items = ctx.layers.episodic?.items || [];
    if (items.length) expect(items[0].status).toBe('provisional');
  });
});

describe('last_accessed_at 与 usage_count 是两件事', () => {
  it('新建时从未被召回', () => {
    const uid = U('recall');
    const ep = addEpisode(uid, { type: 'important_info', contentRaw: 'x', tags: [], source: 'text', writeOrigin: 'manual' });
    expect(ep.usage_count).toBe(0);
    expect(ep.last_accessed_at).toBeNull();
    expect(listEpisodes(uid, { limit: 10 })[0].last_accessed_at).toBeNull();
  });
});
