// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 原文层接进 Gedo 自己的对话（MEMPALACE_COMPARISON_2026-10 §4 第 1 条，memory/raw-context.mjs）与遗忘规则
 *（memory/raw-hidden.mjs）。用户 10-21 拍板：
 *   · 自己的 AI 找回别的对话里的原文 → 设置「参考过往对话」缺省开；原话标成未经确认的对话原文、不算记忆；
 *     无痕对话与暂停长期记忆照旧一条都不读不写；
 *   · 外部 AI（MCP）→ 只给确认过的（memory_search / profile_get 永远不出原文）；
 *   · 遗忘规则 →「连原话一起藏」：记忆被删 / 遗忘 / 标 AI 不可见，它出自的原话从原文检索里退场；改回可见就回来。
 *
 * Run: npx vitest run test/ported/raw-context.test.mjs
 */
/*
 * （建账号、设置落在假端口种子上）。
 * 没搬：⑤「设置写口」（PUT /v1/settings 的白名单归 account，它的 legacy-raw-context 已搬那一条）。
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async () => null,
    embedTextBatch: async (t) => t.map(() => null),
    embedEpisode: async () => false,
  };
});
vi.mock('../../src/services/extract.service.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    analyzeMessage: vi.fn(async () => ({ should_extract: false, extractions: [] })),
    analyzeRecordDrafts: vi.fn(async () => []),
  };
});

const { buildMemoryContext } = await import('../../src/memory/context-builder.mjs');
const { ingestTurnRaw, listRawEntries } = await import('../../src/memory/raw-layer.mjs');
const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { episodeFingerprint } = await import('../../src/memory/types.mjs');
const { addEpisode, setEpisodeFlag, deleteEpisode, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');
const { searchMemories, readProfile } = await import('../../src/mcp/memory-reads.mjs');
const { Store, ported } = await import('../helpers/ported-host.mjs');
const { _postProcessTurn } = await import('../../src/services/conversation.service.mjs');

const store = Store();
const users = [];
function freshUser(settings = {}) {
  const u = store.createUser({ email: `rawctx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC', ...settings });
  users.push(u);
  return u;
}
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { wipeUserMemory(u.id); await store.wipeUser(u.id); } });

const VISA_SAID = 'I paid 1,200 dollars for the Schengen visa at the embassy in Lisbon';

/** 一轮对话的原文 + 从这一轮抽出来的一条记忆（证据带链路号与原话指纹，与 _postProcessTurn 写的同形）。 */
async function seedTurnWithMemory(u, { conv = 'conv-old', turn = 'trace-visa', said = VISA_SAID, memory = 'I paid for a Schengen visa', withTurnId = true } = {}) {
  await ingestTurnRaw(u.id, {
    conversationId: conv, turnId: turn, userMessageId: `${turn}-u`, assistantMessageId: `${turn}-a`,
    userText: said, assistantText: 'Noted, that is a pricey visa.',
  });
  return addEpisode(u.id, {
    type: 'important_info', source: 'auto_extract', contentRaw: memory,
    evidence: [{ kind: 'turn', excerpt: said, hash: episodeFingerprint('turn', said), conversation_id: conv, ...(withTurnId ? { turn_id: turn } : {}) }],
  });
}

const ask = (u, opts = {}) => buildMemoryContext(u.id, { query: 'How much did I pay for the visa?', conversationId: 'conv-now', ...opts });

describe('① 对话上下文里多一层「过往对话原文」（缺省开）', () => {
  it('碎片命中 → 它出自的那一轮原话成对交给模型，标明未经确认、不是记忆', async () => {
    const u = freshUser();
    await seedTurnWithMemory(u);
    const ctx = await ask(u);
    expect(ctx.contextText).toContain('## 过往对话原文（未经确认）');
    expect(ctx.contextText).toContain('它们**不是记忆**');
    expect(ctx.contextText).toContain('1,200 dollars');
    expect(ctx.contextText).toContain('当时的回复：「Noted');
    expect(ctx.layers.raw_context.items[0]).toMatchObject({ ref: 'R1', conversation_id: 'conv-old', turn_id: 'trace-visa', via: 'episode' });
    expect(ctx.layers.raw_context.items[0].message_ids.sort()).toEqual(['trace-visa-a', 'trace-visa-u']);
    // 原文那一层不给 [M] 编号
    expect(ctx.layers.raw_context.text).not.toMatch(/\[M\d/);
  });

  it('碎片没覆盖到的：直接检索原文补上（via: search）', async () => {
    const u = freshUser();
    await ingestTurnRaw(u.id, { conversationId: 'conv-x', turnId: 't-x', userText: 'the visa interview is on the 14th at 9am', assistantText: 'Good luck.' });
    const ctx = await ask(u);
    expect(ctx.layers.raw_context.items.map((i) => i.via)).toEqual(['search']);
    expect(ctx.contextText).toContain('visa interview');
  });

  it('当前这段对话不出现在这一层（它本来就在上下文里）', async () => {
    const u = freshUser();
    await ingestTurnRaw(u.id, { conversationId: 'conv-now', turnId: 't-now', userText: 'my visa cost 900 euros', assistantText: 'ok' });
    const ctx = await ask(u);
    expect(ctx.layers.raw_context).toBeUndefined();
  });

  it('闲聊（门没开）不找', async () => {
    const u = freshUser();
    await seedTurnWithMemory(u);
    const ctx = await buildMemoryContext(u.id, { query: 'hi', conversationId: 'conv-now' });
    expect(ctx.layers.raw_context).toBeUndefined();
  });
});

describe('② 开关与预算', () => {
  it('设置「参考过往对话」关掉 → 没有这一层；没设过视为开', async () => {
    const off = freshUser({ reference_past_chats: false });
    await seedTurnWithMemory(off);
    expect((await ask(off)).layers.raw_context).toBeUndefined();
    const unset = freshUser();
    await seedTurnWithMemory(unset);
    expect((await ask(unset)).layers.raw_context).toBeTruthy();
  });

  it('MEMORY_RAW_CONTEXT=off 整层关', async () => {
    const u = freshUser();
    await seedTurnWithMemory(u);
    vi.stubEnv('MEMORY_RAW_CONTEXT', 'off');
    expect((await ask(u)).layers.raw_context).toBeUndefined();
  });

  it('MEMORY_RAW_CONTEXT_TOKENS：整对装、装不下就停，诊断里记一笔', async () => {
    const u = freshUser();
    for (let i = 0; i < 6; i++) {
      await ingestTurnRaw(u.id, { conversationId: `c${i}`, turnId: `t${i}`, userText: `visa note number ${i}: ${'x'.repeat(300)}`, assistantText: 'ok' });
    }
    vi.stubEnv('MEMORY_RAW_CONTEXT_TOKENS', '300');
    const small = await ask(u);
    expect(small.layers.raw_context.count).toBeGreaterThan(0);
    expect(small.layers.raw_context.count).toBeLessThan(6);
    expect(small.layers.raw_context.tokens).toBeLessThanOrEqual(300);
    expect(small.diagnostics.truncated.find((t) => t.layer === 'raw_context')).toBeTruthy();
    vi.stubEnv('MEMORY_RAW_CONTEXT_TOKENS', '6000');
    expect((await ask(u)).layers.raw_context.count).toBe(6);
  });

  it('暂停长期记忆 / 无痕对话：整体为空，原文一条都不读', async () => {
    const u = freshUser();
    await seedTurnWithMemory(u);
    expect((await ask(u, { memoryMode: 'temporary' })).contextText).toBe('');
    store.updateSettings(u.id, { privacy_settings: { pause_memory: true } });
    expect((await ask(u)).contextText).toBe('');
  });
});

describe('③ 遗忘规则：连原话一起藏', () => {
  it('删掉记忆 → 它出自的那一轮原话从原文检索与对话上下文里退场（不再回来）', async () => {
    const u = freshUser();
    const ep = await seedTurnWithMemory(u);
    expect(listRawEntries(u.id).length).toBe(2);
    deleteEpisode(u.id, ep.id);
    expect(listRawEntries(u.id)).toEqual([]);
    expect(listRawEntries(u.id, { includeHidden: true }).length).toBe(2);   // 原文还在，只是不给检索
    expect(await recallEpisodes(u.id, 'Schengen visa', { routes: ['raw'] })).toEqual([]);
    expect((await ask(u)).layers.raw_context).toBeUndefined();
  });

  it('标 AI 不可见 → 藏；改回可见 → 回来', async () => {
    const u = freshUser();
    const ep = await seedTurnWithMemory(u);
    setEpisodeFlag(u.id, ep.id, { ai_excluded: true });
    expect(listRawEntries(u.id)).toEqual([]);
    setEpisodeFlag(u.id, ep.id, { ai_excluded: false });
    expect(listRawEntries(u.id).length).toBe(2);
    expect((await ask(u)).contextText).toContain('1,200 dollars');
  });

  it('老证据没有链路号：按原话指纹对上同一轮', async () => {
    const u = freshUser();
    const ep = await seedTurnWithMemory(u, { withTurnId: false });
    setEpisodeFlag(u.id, ep.id, { ai_excluded: true });
    expect(listRawEntries(u.id)).toEqual([]);
  });

  it('同一轮还有别的轮次不受影响；别的对话里同一句话不受影响', async () => {
    const u = freshUser();
    const ep = await seedTurnWithMemory(u);
    await ingestTurnRaw(u.id, { conversationId: 'conv-other', turnId: 't-other', userText: VISA_SAID, assistantText: 'again?' });
    deleteEpisode(u.id, ep.id);
    expect(listRawEntries(u.id).map((e) => e.conversation_id)).toEqual(['conv-other', 'conv-other']);
  });

  it('回合后处理写的证据带链路号（对得上原文那一轮）；无痕对话一条原文都不写', async () => {
    const u = freshUser();
    await _postProcessTurn(u, 'I just moved to Porto', [], { conversationId: 'conv-p', turnId: 'trace-p', memoryMode: 'temporary' });
    expect(listRawEntries(u.id, { includeHidden: true })).toEqual([]);
    await _postProcessTurn(u, 'I just moved to Porto', [], { conversationId: 'conv-p', turnId: 'trace-p' });
    expect(listRawEntries(u.id).every((e) => e.turn_id === 'trace-p')).toBe(true);
  });
});

describe('④ 外部 AI（MCP）读不到原文', () => {
  it('memory_search 与 profile_get 的结果里没有原文层的内容', async () => {
    const u = freshUser();
    await ingestTurnRaw(u.id, { conversationId: 'c', turnId: 't', userText: 'zanzibarquartz is my wifi password hint', assistantText: 'zanzibarquartz noted' });
    addEpisode(u.id, { type: 'important_info', source: 'text', contentRaw: 'I like quartz crystals' });
    const search = await searchMemories(u.id, { query: 'zanzibarquartz quartz' });
    expect(JSON.stringify(search)).not.toContain('zanzibarquartz');
    expect(search.items.every((i) => !String(i.id || '').startsWith('raw:'))).toBe(true);
    expect(JSON.stringify(readProfile(u.id))).not.toContain('zanzibarquartz');
  });
});

