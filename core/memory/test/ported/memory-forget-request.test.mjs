// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对话里说「忘掉」（B5，src/memory/forget-request.mjs）：
 *   ① applyForget：碎片 AI 不可见、它的原话与说「忘掉」那句原话都从原文检索退场、指纹挡回流、回执 memory_forget（不进收件箱）；
 *   ② 撤销（undoCaptureMaterialised）：都回来；③ 窗口过了 finalizeForgets 真删，之后撤销不了；
 *   ④ 对话工具 forget_memory：只认 id、出卡；没 id 不动；
 *   ⑤ 被动抽取认出 intent forget：保守匹配去忘、那件事不再存；工具忘过的同一件事抽取也不再存；
 *   ⑥ 读历史时卡片带上「已撤销 / 已删除」；⑦ 复盘跳过被忘掉的那几轮。
 *
 * Run: npx vitest run test/ported/memory-forget-request.test.mjs
 */
/*
 * （建账号、设置落在假端口种子上）。
 * 没搬：④「对话工具 forget_memory」（经旧 conversation.service 的 executeTool——工具执行归 runtime；工具本身在 test/tools.test.mjs）、
 * ⑦「复盘跳过被忘掉的那几轮」（会话复盘归 tasks，要对话消息表）、⑥「读历史时卡片的状态」（withActionCardStates，对话历史上的卡片合并归 chat / tasks）。
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';

const replies = [];
const reviewPrompts = [];
// memory.forget_resolve（被动遗忘让模型挑目标）：缺省回不成形的 {}＝退回保守匹配（与此前行为一致）；个别用例推具体回复
const resolveReplies = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    runTask: async (taskId, messages) => {
      if (taskId === 'memory.extract') return { json: replies.shift() ?? { should_extract: false, extractions: [] } };
      if (taskId === 'memory.review') { reviewPrompts.push(JSON.stringify(messages)); return { json: { should_extract: false, extractions: [] } }; }
      if (taskId === 'memory.records.extract') return { json: { records: [] } };
      if (taskId === 'memory.forget_resolve') return { json: resolveReplies.shift() ?? {} };
      return { json: { should_extract: false, extractions: [] } };
    },
  }),
}));
const CONCEPTS = [['sam', 'ex'], ['tokyo', 'japan'], ['cat', 'miso']];
const vec = (t) => { const s = String(t).toLowerCase(); const v = CONCEPTS.map((ws) => (ws.some((w) => new RegExp(`\\b${w}\\b`).test(s)) ? 1 : 0)); v.push(0.05); return v; };
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async (q) => vec(q),
    embedTextBatch: async (texts) => texts.map(vec),
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: CONCEPTS.length + 1, created_at: new Date().toISOString(), source_hash: null }),
    embedEpisode: async () => false,
    activeEmbeddingModel: () => 'fake-embed',
  };
});

const { Store, ported } = await import('../helpers/ported-host.mjs');
const { _postProcessTurn, executeTool } = await import('../../src/services/conversation.service.mjs');
const { applyForget, finalizeForgets, undoForget, forgetUndoable, FORGET_UNDO_MS } = await import('../../src/memory/forget-request.mjs');
const { undoCaptureMaterialised, undoCapturesBatch } = await import('../../src/memory/inbox.service.mjs');
const { isForgotten } = await import('../../src/memory/forgotten.mjs');
const { dropForgotten } = await import('../../src/memory/raw-hidden.mjs');
const { applySupersede } = await import('../../src/memory/supersede.mjs');
const { deleteEpisodeWithHistory } = await import('../../src/memory/capture.mjs');
const { getMemoryStore } = await import('../../src/memory/store/index.mjs');
const { listRawEntries } = await import('../../src/memory/raw-layer.mjs');
const { reviewConversationWindow } = await import('../../src/services/review-extract.service.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `fgt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  return u;
}
const mem = (patch) => ({ kind: 'memory', type: 'important_info', content: 'x', confidence: 0.9, importance: 'high', tags: [], ...patch });
/** 说一轮：抽取回 exts，落碎片与原文（链路号 turnId）。 */
async function say(u, text, exts, opts = {}) {
  replies.push({ should_extract: true, extractions: exts });
  return _postProcessTurn(u, text, [], { conversationId: 'c1', assistantText: 'ok', ...opts });
}
const eps = (u, o = {}) => Mem.listEpisodes(u.id, { limit: 100, ...o });
const rawVisible = (u, needle) => listRawEntries(u.id).some((e) => e.content_raw.includes(needle));
const caps = (u, kind) => store.listCaptures(u.id, { kind, limit: 100, maxAgeDays: 36500 });

// 复盘先看 ENABLE_LLM 再问路由（review-extract llmReady）：CI 的后端作业带着 ENABLE_LLM=false，不钉住 ⑦ 就一句都不跑
beforeEach(() => { replies.length = 0; reviewPrompts.length = 0; resolveReplies.length = 0; vi.stubEnv('MEMORY_ORGANIZER', 'on'); vi.stubEnv('ENABLE_LLM', 'true'); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

async function seedSam(u) {
  await say(u, 'My ex is called Sam', [mem({ content: 'My ex is called Sam', evidence_span: 'My ex is called Sam' })], { turnId: 't1' });
  await say(u, 'I adopted a cat named Miso', [mem({ content: 'I adopted a cat named Miso', evidence_span: 'I adopted a cat named Miso' })], { turnId: 't2' });
  // 假嵌入不写碎片向量（embedEpisode 被替成空操作）：这里按假向量补上，语义找得到它们
  for (const e of eps(u)) Mem.saveEpisodeEmbedding(u.id, e.id, vec(e.content_raw), { provider: 'fake', model: null });
  const sam = eps(u).find((e) => e.content_raw.includes('Sam'));
  expect(sam).toBeTruthy();
  expect(rawVisible(u, 'called Sam')).toBe(true);
  return sam;
}

describe('① 立刻遗忘 ② 撤销 ③ 到期真删', () => {
  it('不可见、原话退场、指纹挡回流、回执不进收件箱；撤销都回来', async () => {
    const u = freshUser();
    const sam = await seedSam(u);
    // 这条用例量的是手动 applyForget：句式闸会过（「forget …」），让模型回「不是遗忘请求」，被动路不动
    resolveReplies.push({ is_request: false, pick: [] });
    await say(u, 'Please forget my ex Sam', [], { turnId: 't3' });
    expect(rawVisible(u, 'forget my ex')).toBe(true);

    const { capture, items } = applyForget(u, { episodeIds: [sam.id, 'no-such-id'], conversationId: 'c1', turnId: 't3', requestText: 'Please forget my ex Sam' });
    expect(items.map((i) => i.id)).toEqual([sam.id]);
    expect(capture).toMatchObject({ kind: 'memory_forget', status: 'saved', inbox: false });
    expect(capture.payload.episode_ids).toEqual([sam.id]);
    expect(JSON.stringify(capture.payload)).not.toContain('Sam'); // 回执不抄正文
    expect(eps(u).some((e) => e.id === sam.id)).toBe(false);
    expect(rawVisible(u, 'called Sam')).toBe(false);
    expect(rawVisible(u, 'forget my ex')).toBe(false);
    expect(rawVisible(u, 'Miso')).toBe(true);
    expect(isForgotten(u.id, { type: sam.type, contentRaw: sam.content_raw })).toBe(true);

    await undoCaptureMaterialised(u, capture);
    expect(eps(u).some((e) => e.id === sam.id)).toBe(true);
    expect(rawVisible(u, 'called Sam')).toBe(true);
    expect(rawVisible(u, 'forget my ex')).toBe(true);
    expect(isForgotten(u.id, { type: sam.type, contentRaw: sam.content_raw })).toBe(false);
  });

  it('窗口内不删；过了真删、回执标 finalized、之后撤销不了', async () => {
    const u = freshUser();
    const sam = await seedSam(u);
    const { capture } = applyForget(u, { episodeIds: [sam.id] });
    expect(finalizeForgets(u.id)).toEqual({ finalized: 0, deleted: 0 });
    expect(eps(u, { includeExcluded: true }).some((e) => e.id === sam.id)).toBe(true);

    const later = Date.now() + FORGET_UNDO_MS + 1000;
    expect(finalizeForgets(u.id, { now: later })).toEqual({ finalized: 1, deleted: 1 });
    expect(eps(u, { includeExcluded: true, includeSuperseded: true }).some((e) => e.id === sam.id)).toBe(false);
    const fin = store.getCapture(u.id, capture.id);
    expect(fin.payload.finalized).toBe(true);
    expect(undoForget(u, fin)).toBe(false);
    expect(finalizeForgets(u.id, { now: later })).toEqual({ finalized: 0, deleted: 0 }); // 幂等
  });
});

describe('③b 撤销窗口在服务端也算数', () => {
  it('过了 undo_until：forgetUndoable 为假，批量撤销按轮次也不撤它', async () => {
    const u = freshUser();
    const sam = await seedSam(u);
    const { capture } = applyForget(u, { episodeIds: [sam.id], turnId: 'tw' });
    expect(forgetUndoable(capture)).toBe(true);
    expect(forgetUndoable(capture, Date.now() + FORGET_UNDO_MS + 1000)).toBe(false);
    store.updateCapture(u.id, capture.id, { payload: { ...capture.payload, undo_until: new Date(Date.now() - 1000).toISOString() } });
    const r = await undoCapturesBatch(u, { turnId: 'tw' });
    expect(r.undone).toEqual([]);
    expect(r.failed).toEqual([{ id: capture.id, error: 'not_undoable' }]);
    expect(eps(u).some((e) => e.id === sam.id)).toBe(false);
    expect(store.getCapture(u.id, capture.id).status).toBe('saved'); // 留给夜里真删
  });
});

describe('⑨ 对话里系统抄着的那几份，认哪几个编号（1.0 第 1 批 后 2 §2.5）', () => {
  const later = () => Date.now() + FORGET_UNDO_MS + 1000;
  const copies = (u, now = later()) => [...getMemoryStore().forgottenCopies(u.id, now)];
  const undo = async (u, capture) => { await undoCaptureMaterialised(u, capture); return store.updateCapture(u.id, capture.id, { status: 'undone', decided_at: new Date().toISOString() }); };

  it('过了时限才算数；撤销就划掉；「以后别提」的没删，不算', async () => {
    const u = freshUser();
    const sam = await seedSam(u);
    const { capture } = applyForget(u, { episodeIds: [sam.id] });
    expect(copies(u, Date.now())).toEqual([]);
    expect(copies(u)).toContain(sam.id);
    await undo(u, capture);
    expect(copies(u)).toEqual([]);
    applyForget(u, { episodeIds: [sam.id], mode: 'suppress' });
    expect(copies(u)).toEqual([]);
    expect(copies(freshUser())).toEqual([]);
  });

  it('改过的每一版、「记住」那次的回执、等你确认的那一行，各写各的编号，都算；别的记忆不算', async () => {
    const u = freshUser();
    const sam = await seedSam(u);
    const v2 = Mem.addEpisode(u.id, { type: 'important_info', contentRaw: 'My ex is called Samuel' });
    applySupersede(u.id, { newEpisodeId: v2.id, targetIds: [sam.id] });
    const said = caps(u, 'memory').find((c) => c.episode_id === sam.id);
    const miso = eps(u).find((e) => e.content_raw.includes('Miso'));
    applyForget(u, { episodeIds: [v2.id], rawItems: [{ id: 'raw_1', conversation_id: 'c1', turn_id: 't1' }] });
    const expected = [v2.id, sam.id, sam.legacy_item_id, said.id, said.memory_item_id, 'raw_1'].filter(Boolean);
    expect(expected.length).toBeGreaterThanOrEqual(5);
    expect(copies(u).sort()).toEqual([...new Set(expected)].sort());
    expect(copies(u)).not.toContain(miso.id);
    finalizeForgets(u.id, { now: later() });
    expect(copies(u).sort()).toEqual([...new Set(expected)].sort());
  });

  it('以前忘掉的没有这一笔：夜里补上，早就真删了的也补', async () => {
    const u = freshUser();
    const sam = await seedSam(u);
    const said = caps(u, 'memory').find((c) => c.episode_id === sam.id);
    const { capture } = applyForget(u, { episodeIds: [sam.id] });
    finalizeForgets(u.id, { now: later() });
    dropForgotten(u.id, capture.id);
    expect(copies(u)).toEqual([]);
    expect(finalizeForgets(u.id, { now: later() })).toEqual({ finalized: 0, deleted: 0 });
    expect(copies(u).sort()).toEqual([sam.id, said.id, said.memory_item_id].filter(Boolean).sort());
  });

  it('撤销了又忘一次：另一张回执，还能撤，过了时限真删；忘两条撤了、再只忘一条也是', async () => {
    const u = freshUser();
    const sam = await seedSam(u);
    const miso = eps(u).find((e) => e.content_raw.includes('Miso'));
    const first = applyForget(u, { episodeIds: [sam.id, miso.id] }).capture;
    await undo(u, first);
    const second = applyForget(u, { episodeIds: [sam.id] }).capture;
    expect([second.id === first.id, second.status, forgetUndoable(second)]).toEqual([false, 'saved', true]);
    await undo(u, second);
    const third = applyForget(u, { episodeIds: [sam.id] }).capture;
    expect([[first.id, second.id].includes(third.id), third.status]).toEqual([false, 'saved']);
    expect(finalizeForgets(u.id, { now: later() })).toEqual({ finalized: 1, deleted: 1 });
    expect(eps(u, { includeExcluded: true }).map((e) => e.id)).toEqual([miso.id]);
  });

  it('撤销「记住」的那条采集多记一笔 taken_back；后来把记忆删了的没有', async () => {
    const u = freshUser();
    const sam = await seedSam(u);
    const miso = eps(u).find((e) => e.content_raw.includes('Miso'));
    const [a, b] = [sam, miso].map((e) => caps(u, 'memory').find((c) => c.episode_id === e.id));
    await undo(u, a);
    deleteEpisodeWithHistory({ store, userId: u.id, episodeId: miso.id });
    const [x, y] = [a, b].map((c) => store.getCapture(u.id, c.id));
    expect([x.status, x.taken_back, y.status, y.taken_back]).toEqual(['undone', true, 'undone', undefined]);
  });
});

describe('⑤ 被动抽取', () => {
  it('intent forget：找到最像的那条去忘，不把那件事存成新记忆', async () => {
    const u = freshUser();
    const sam = await seedSam(u);
    await say(u, 'Forget everything about my ex Sam, and btw I moved to Tokyo', [
      mem({ content: 'my ex Sam', intent: 'forget', corrects_hint: 'my ex Sam', evidence_span: 'Forget everything about my ex Sam' }),
      mem({ content: 'My ex is Sam', evidence_span: 'my ex Sam' }),
      mem({ content: 'I moved to Tokyo', evidence_span: 'I moved to Tokyo' }),
    ], { turnId: 't4' });
    const visible = eps(u).map((e) => e.content_raw);
    expect(visible).not.toContain(sam.content_raw);
    expect(visible).not.toContain('My ex is Sam');
    expect(visible).toContain('I moved to Tokyo');
    expect(visible).toContain('I adopted a cat named Miso');
    expect(caps(u, 'memory_forget')).toHaveLength(1);
  });

  it('不沾边的遗忘请求：什么都不忘', async () => {
    const u = freshUser();
    await seedSam(u);
    await say(u, 'Forget what I said about Japan', [mem({ content: 'trip to Japan', intent: 'forget', corrects_hint: 'trip to Japan' })], { turnId: 't5' });
    expect(eps(u)).toHaveLength(2);
    expect(caps(u, 'memory_forget')).toHaveLength(0);
  });

  it('工具这一轮忘过：抽取不再把同一件事存回去，也不再找一遍', async () => {
    const u = freshUser();
    await seedSam(u);
    await say(u, 'forget my ex Sam', [mem({ content: 'My ex is called Sam' }), mem({ content: 'my ex Sam', intent: 'forget', corrects_hint: 'my ex Sam' })],
      { turnId: 't6', forgottenContents: ['My ex is called Sam'] });
    expect(eps(u).filter((e) => e.content_raw.includes('Sam'))).toHaveLength(1); // 种的那条还在（工具没真调，这里只测抽取不重存、不另找）
    expect(caps(u, 'memory_forget')).toHaveLength(0);
  });

  it('工具这一轮忘过：遗忘请求转述成的心愿句也不存（自检集 memory.forget-in-chat，11-25）；同一句里说的别的事照存', async () => {
    const u = freshUser();
    await seedSam(u);
    await say(u, '把我前任 Sam 的事忘掉吧，以后别再提了', [
      mem({ content: '我不希望再提起前任相关话题。' }),
      mem({ content: '我希望删除此前关于前任 Sam 的记忆' }),
      mem({ content: 'I do not want my ex mentioned again' }),
      mem({ content: '我下周要去东京出差', evidence_span: '我下周要去东京出差' }),
    ], { turnId: 't7', forgottenContents: ['My ex is called Sam'] });
    const kept = [...eps(u).map((e) => e.content_raw), ...caps(u, 'memory').map((c) => String(c.payload?.content || ''))];
    expect(kept.some((t) => /再提起|删除此前|mentioned again/.test(t))).toBe(false);
    expect(kept.some((t) => t.includes('东京出差'))).toBe(true);
  });
});

