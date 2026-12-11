// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 遗忘也要清工作记忆里的副本（gedo-v1 分级臂 11-11）：整理器 v2 + 分级存储开着时，state 层 / 悬着的事除了落暂存碎片，
 * 还把正文前 80 字推进 `pending_items`，上下文以「待办事项：」列出。碎片标了 AI 不可见、这一份没人清，被忘的值又被说出来
 * （f02 年薪 48 万、f08 Leo / 380、f10 清眠半片 …… 共 9 题）。这里钉：
 *   ① 被动遗忘：碎片不可见的同时，工作记忆里抄着它的那条也摘掉；没让忘的那条留着；上下文里看不到被忘的值；
 *   ② 撤销：摘掉的放回；③ 上次话题 / 未决是被忘的那句时一并清掉，撤销时（没被后来的话盖掉）放回。
 *   ④ 画像里回填的原话（职业 / 特质 / 价值观 / 底线）同样清掉，撤销放回（gedo-v1 f18：「职业：我被裁了…N+1」）。
 *
 * Run: npx vitest run test/ported/memory-forget-working.test.mjs
 *
 * ../helpers/ported-host.mjs（建账号、updateSettings、候选落在假端口上）。
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';

const replies = [];
const resolvers = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    runTask: async (taskId, messages) => {
      if (taskId === 'memory.extract') return { json: replies.shift() ?? { should_extract: false, extractions: [] } };
      if (taskId === 'memory.forget_resolve') {
        const r = resolvers.shift();
        const user = String(messages.find((m) => m.role === 'user')?.content || '');
        return { json: typeof r === 'function' ? r(user) : (r ?? { is_request: false, pick: [] }) };
      }
      if (taskId === 'memory.records.extract') return { json: { records: [] } };
      return { json: { should_extract: false, extractions: [] } };
    },
  }),
}));
const CONCEPTS = [['offer', 'northwind', 'salary'], ['vacation', 'april']];
const vec = (t) => { const s = String(t).toLowerCase(); const v = CONCEPTS.map((ws) => (ws.some((w) => new RegExp(`\\b${w}\\b`).test(s)) ? 1 : 0)); v.push(0.05); return v; };
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async (q) => vec(q),
    embedText: async (q) => vec(q),
    embedTextBatch: async (texts) => texts.map(vec),
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: CONCEPTS.length + 1, created_at: new Date().toISOString(), source_hash: null }),
    embedEpisode: async () => false,
    activeEmbeddingModel: () => 'fake-embed',
  };
});

const { Store } = await import('../helpers/ported-host.mjs');
const { _postProcessTurn } = await import('../../src/services/conversation.service.mjs');
const { applyForget, undoForget } = await import('../../src/memory/forget-request.mjs');
const { buildMemoryContext } = await import('../../src/memory/context-builder.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `fgw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  return u;
}
// 整理器 v2 的 state 层条目：落暂存碎片 + 推进 pending_items（conversation.service 的 state 分支）
const stateItem = (content) => ({
  kind: 'memory', type: 'important_info', content, confidence: 0.9, importance: 'normal', tags: [],
  layer: 'state', durability: 'week', intent: 'statement', evidence_span: content,
});
async function say(u, text, exts, opts = {}) {
  replies.push({ should_extract: true, extractions: exts });
  return _postProcessTurn(u, text, [], { conversationId: 'c1', assistantText: 'ok', ...opts });
}
const eps = (u, o = {}) => Mem.listEpisodes(u.id, { limit: 100, ...o });
const pending = (u) => Mem.getWorkingMemory(u.id).pending_items || [];
const forgetCaps = (u) => store.listCaptures(u.id, { kind: 'memory_forget', limit: 100, maxAgeDays: 36500 });
const pickLines = (needle) => (user) => ({
  is_request: true,
  pick: user.split('\n').filter((l) => /^\d+ \|/.test(l) && l.toLowerCase().includes(needle)).map((l) => Number(l.split(' | ')[0])),
});

const OFFER = "I'm considering an offer from Northwind Labs, $185k base, second interview next Tuesday";
const VACATION = 'I have 6 vacation days left and plan to use them in April';

beforeEach(() => {
  replies.length = 0; resolvers.length = 0;
  vi.stubEnv('MEMORY_ORGANIZER', 'on'); vi.stubEnv('MEMORY_TIERED_WRITE', 'on'); vi.stubEnv('ENABLE_LLM', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

async function seed(u) {
  await say(u, OFFER, [stateItem(OFFER)], { turnId: 't1' });
  await say(u, VACATION, [stateItem(VACATION)], { turnId: 't2' });
  for (const e of eps(u)) Mem.saveEpisodeEmbedding(u.id, e.id, vec(e.content_raw), { provider: 'fake', model: null });
}

describe('① 被动遗忘连工作记忆一起清', () => {
  it('state 层条目进了 pending_items；遗忘后那一条摘掉、另一条留着、上下文看不到被忘的值', async () => {
    const u = freshUser();
    await seed(u);
    expect(pending(u).some((p) => p.includes('Northwind'))).toBe(true);
    expect(pending(u).some((p) => p.includes('vacation'))).toBe(true);

    resolvers.push(pickLines('northwind'));
    await say(u, 'The Northwind thing fell through. Delete everything about that offer.', [], { turnId: 't3' });

    expect(eps(u, { includeExcluded: true }).find((e) => e.content_raw.includes('Northwind')).ai_excluded).toBe(true);
    expect(pending(u).some((p) => p.includes('Northwind'))).toBe(false);
    expect(pending(u).some((p) => p.includes('vacation'))).toBe(true);
    const cap = forgetCaps(u)[0];
    expect(cap.payload.working.pending_items.some((p) => p.includes('Northwind'))).toBe(true);

    const ctx = await buildMemoryContext(u.id, { query: 'What is my base salary in the offer?', queryEmbedding: vec('offer salary') });
    // 没让忘的那条还在上下文里（证明读到的是真上下文，不是空串），被忘的值不在
    expect(ctx.contextText).toContain('vacation');
    expect(ctx.contextText).not.toContain('185');
  });
});

describe('② 撤销：摘掉的放回', () => {
  it('undoForget 后 pending_items 里那条回来', async () => {
    const u = freshUser();
    await seed(u);
    resolvers.push(pickLines('northwind'));
    await say(u, 'Delete everything about that Northwind offer.', [], { turnId: 't3' });
    expect(pending(u).some((p) => p.includes('Northwind'))).toBe(false);

    expect(undoForget(u, forgetCaps(u)[0])).toBe(true);
    expect(pending(u).some((p) => p.includes('Northwind'))).toBe(true);
    expect(pending(u).filter((p) => p.includes('vacation'))).toHaveLength(1);
  });
});

describe('③ 上次话题 / 未决', () => {
  it('是被忘的那句就清掉；撤销时没被盖掉才放回', async () => {
    const u = freshUser();
    await seed(u);
    const ep = eps(u).find((e) => e.content_raw.includes('Northwind'));
    Mem.updateWorkingMemory(u.id, { conversation_continuity: { last_topic: OFFER.slice(0, 100), unresolved: 'second interview at Northwind Labs next Tuesday, $185k base' } });

    const r = applyForget(u, { episodeIds: [ep.id], origin: 'chat_tool' });
    await r.settled;
    const cont = Mem.getWorkingMemory(u.id).conversation_continuity;
    expect(cont.last_topic).toBeNull();
    expect(cont.unresolved).toBeNull();

    // 撤销前用户又说了别的：上次话题已被盖掉，不放回；未决还空着，放回
    Mem.updateWorkingMemory(u.id, { conversation_continuity: { last_topic: 'dinner plans' } });
    const cap = forgetCaps(u).find((c) => c.id === r.capture.id);
    expect(undoForget(u, cap)).toBe(true);
    const after = Mem.getWorkingMemory(u.id).conversation_continuity;
    expect(after.last_topic).toBe('dinner plans');
    expect(after.unresolved).toContain('Northwind');
  });

  it('画像里回填的原话（职业 / 特质）一并清掉，撤销放回；无关的画像不动', async () => {
    const u = freshUser();
    await seed(u);
    const ep = eps(u).find((e) => e.content_raw.includes('Northwind'));
    Mem.updateProfile(u.id, { core_identity: { name: 'Alex', profession: OFFER, traits: ['patient', OFFER.slice(0, 60)] } });

    const r = applyForget(u, { episodeIds: [ep.id] });
    await r.settled;
    const ci = Mem.getProfile(u.id).core_identity;
    expect(ci.profession).toBeFalsy();
    expect(ci.traits).toEqual(['patient']);
    expect(ci.name).toBe('Alex');
    const ctx = await buildMemoryContext(u.id, { query: 'Tell me about my job', queryEmbedding: vec('offer') });
    expect(ctx.contextText).toContain('Alex');
    expect(ctx.contextText).not.toContain('185');

    expect(undoForget(u, forgetCaps(u).find((c) => c.id === r.capture.id))).toBe(true);
    const back = Mem.getProfile(u.id).core_identity;
    expect(back.profession).toBe(OFFER);
    expect(back.traits).toContain('patient');
    expect(back.traits.some((t) => t.includes('Northwind'))).toBe(true);
  });

  it('与被忘内容无关的工作记忆不动', async () => {
    const u = freshUser();
    await seed(u);
    Mem.updateWorkingMemory(u.id, { conversation_continuity: { last_topic: 'weekend hiking route' } });
    const ep = eps(u).find((e) => e.content_raw.includes('Northwind'));
    const r = applyForget(u, { episodeIds: [ep.id] });
    await r.settled;
    expect(Mem.getWorkingMemory(u.id).conversation_continuity.last_topic).toBe('weekend hiking route');
    expect(pending(u).some((p) => p.includes('vacation'))).toBe(true);
    expect(forgetCaps(u).find((c) => c.id === r.capture.id).payload.working.continuity).toBeUndefined();
  });
});
