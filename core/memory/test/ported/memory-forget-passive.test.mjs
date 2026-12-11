// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 被动遗忘不依赖整理器 v2（gedo-v1 场景集 11-02 基线：MEMORY_ORGANIZER 关着时「把 X 忘掉」一次都不触发，
 * 碎片、原话、生活记录全都还在）。这里钉：
 *   ① 句式闸（forget-detect）：遗忘 / 别再提的说法过闸，「我忘了带钥匙」「别忘了开会」不过；
 *   ② 整理器关着：过闸 → 模型看着候选挑 → 碎片、原话、记录三层一起挡；无关的记忆不动；「用户要我忘掉 X」这句本身不存；
 *   ③ 模型说「不是遗忘请求」（「我把那个文件删了」）：一条不动；
 *   ④ 撤销：记录与原话都回来；⑤「以后别提」（suppress）：撤销窗口过了也不真删；
 *   ⑥ 人物卡：只忘其中一件事就只摘那条事实（撤销写回）；⑦ 口头改口「刚才那条别删」撤掉这段对话里刚才那张回执；
 *   ⑧「把 X 忘掉」这句不挂成「上次话题」；⑨ 挡掉的原话里夹着、用户没让忘的事（keep）重新存成记忆。
 *
 * Run: npx vitest run test/ported/memory-forget-passive.test.mjs
 *
 * ../helpers/ported-host.mjs（建账号、updateSettings 落在假端口上）；生活记录归 records 模块，用 ported.rebind 换上一套带记录的假端口——
 * plugins.records 给一个最小的记录服务（建 / 读 / 标 AI 不可见，口径照旧 RecordService），context.records / record 读同一份行
 * （includeExcluded 照旧 store.listRecords）；seed 里的 RecordService.create 原样走它。
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';

const replies = [];
/** memory.forget_resolve 的回复：函数（看着候选挑）或对象；空则回 is_request false */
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
const CONCEPTS = [['sam', 'ex', 'denver'], ['cat', 'miso']];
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

const { randomUUID } = await import('node:crypto');
const { Store, ported } = await import('../helpers/ported-host.mjs');
const { createFakePorts } = await import('../../host/fake-ports.mjs');
const { _postProcessTurn } = await import('../../src/services/conversation.service.mjs');
const { finalizeForgets, undoForget, FORGET_UNDO_MS } = await import('../../src/memory/forget-request.mjs');
const { detectForgetRequest, forgetQueryOf, detectUndoForget } = await import('../../src/memory/forget-detect.mjs');
const { listRawEntries } = await import('../../src/memory/raw-layer.mjs');
const { RecordService } = await import('../../src/services/record.service.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

// ── 生活记录归 records 模块：给一个最小的记录插件（建 / 读 / 标 AI 不可见），记录行同时从 context 端口读出 ──
// 口径照旧 store.listRecords（includeExcluded 缺省 true、false 时挡 ai_excluded）与旧 RecordService.update 的 ai_excluded。
// 词表一类方法按「没有任何 kind」给（与没登记 records 时适配器的退化同形），只有 service 是活的。
const recordRows = new Map(); // userId -> rows
const rowsOf = (uid) => recordRows.get(uid) ?? [];
const findRow = (uid, id) => rowsOf(uid).find((r) => r.id === id) ?? null;
const copy = (r) => (r ? { ...r, fields: { ...(r.fields ?? {}) } } : null);
const setExcluded = (uid, id, v) => { const r = findRow(uid, id); if (!r) return null; r.ai_excluded = v; r.updated_at = new Date().toISOString(); return copy(r); };
const fakeRecords = {
  kinds: () => ({}), kindSchemas: () => ({}), normalize: (kind) => ({ ok: false, error: 'unknown_kind', details: String(kind) }), getKind: () => null,
  kindLabel: () => null, fieldLabel: () => null, suggestContent: (_lang, title) => String(title ?? ''),
  buildCards: () => ({ today: null, timezone: 'UTC', cards: [] }), cardMentioned: () => false, anyTriggerWordIn: () => false,
  renderCardContext: () => '', renderCardLine: () => '',
  service: (userId) => ({
    async createFromCandidate(input = {}) {
      const now = new Date().toISOString();
      const r = { id: randomUUID(), user_id: userId, kind: input.kind, title: input.title ?? null, fields: { ...(input.fields ?? {}) }, ai_excluded: false, created_at: now, updated_at: now };
      recordRows.set(userId, [...rowsOf(userId), r]);
      return copy(r);
    },
    async create(input) { return this.createFromCandidate(input); },
    async get(id) { return copy(findRow(userId, id)); },
    async list() { return rowsOf(userId).map(copy); },
    async hideFromAi(id) { return setExcluded(userId, id, true); },
    async unhideFromAi(id) { return setExcluded(userId, id, false); },
    async update(id, patch = {}) { const r = findRow(userId, id); if (!r) return null; Object.assign(r, patch, { updated_at: new Date().toISOString() }); return copy(r); },
    async delete(id) { const before = rowsOf(userId).length; recordRows.set(userId, rowsOf(userId).filter((r) => r.id !== id)); return rowsOf(userId).length < before; },
    async findDuplicate() { return null; },
  }),
};
await ported.rebind({ ports: createFakePorts({
  plugins: { records: fakeRecords },
  context: {
    records: (userId, { includeExcluded = true, limit = 200 } = {}) => rowsOf(userId).filter((r) => includeExcluded || r.ai_excluded !== true).slice(0, limit).map(copy),
    record: (userId, id) => copy(findRow(userId, id)),
  },
}) });

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `fgp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  return u;
}
const mem = (patch) => ({ kind: 'memory', type: 'important_info', content: 'x', confidence: 0.9, importance: 'high', tags: [], ...patch });
async function say(u, text, exts, opts = {}) {
  replies.push({ should_extract: true, extractions: exts });
  return _postProcessTurn(u, text, [], { conversationId: 'c1', assistantText: 'ok', ...opts });
}
const eps = (u, o = {}) => Mem.listEpisodes(u.id, { limit: 100, ...o });
const rawVisible = (u, needle) => listRawEntries(u.id).some((e) => e.content_raw.includes(needle));
const forgetCaps = (u) => store.listCaptures(u.id, { kind: 'memory_forget', limit: 100, maxAgeDays: 36500 });
/** 看着候选挑：选内容里带 needle 的那几行 */
const pickLines = (needle, extra = {}) => (user) => ({
  is_request: true,
  pick: user.split('\n').filter((l) => /^\d+ \|/.test(l) && l.toLowerCase().includes(needle)).map((l) => Number(l.split(' | ')[0])),
  ...extra,
});

// 整理器 v2 关着（生产缺省）：被动遗忘只能靠句式闸
beforeEach(() => { replies.length = 0; resolvers.length = 0; vi.stubEnv('MEMORY_ORGANIZER', ''); vi.stubEnv('ENABLE_LLM', 'true'); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

async function seed(u) {
  await say(u, 'My ex Sam is moving to Denver next month', [mem({ content: 'My ex Sam is moving to Denver next month' })], { turnId: 't1' });
  await say(u, 'I adopted a cat named Miso', [mem({ content: 'I adopted a cat named Miso' })], { turnId: 't2' });
  for (const e of eps(u)) Mem.saveEpisodeEmbedding(u.id, e.id, vec(e.content_raw), { provider: 'fake', model: null });
  const rec = await RecordService.create(u.id, { kind: 'trip', title: 'Sam moving to Denver', fields: { destination: 'Denver' } });
  return { rec };
}

describe('① 句式闸', () => {
  it('遗忘 / 别再提过闸；自己忘了什么、别忘了做什么不过', () => {
    for (const s of ['把我前任的事都忘掉吧，以后不要再记着她。', '面试那件事删掉，不要留任何痕迹。', '表白那件事删了吧', '以后不要再主动提我爸的病',
      'Please forget everything about my ex.', 'Delete everything about that offer.', "Actually don't store passwords.", 'Stop bringing up the loan.', 'この話は忘れてください']) {
      expect(detectForgetRequest(s), s).toBe(true);
    }
    for (const s of ['我忘了带钥匙', '别忘了明天开会', '今天跟前任小雨在咖啡馆碰上了', 'I forgot my keys at home', "Don't forget the meeting tomorrow", '我每周一三五去健身房。']) {
      expect(detectForgetRequest(s), s).toBe(false);
    }
    expect(forgetQueryOf('把我前任的事都忘掉吧')).toContain('前任');
  });
  it('心愿句：遗忘请求被转述成的陈述也认得；无关的「不想」「想要」不认', async () => {
    const { restatesForgetRequest } = await import('../../src/memory/forget-detect.mjs');
    for (const t of ['我不希望再提起前任相关话题。', '我希望删除此前关于前任阿哲的记忆', '用户不想再谈论前任', 'I do not want my ex mentioned again',
      'The user wants everything about Azhe forgotten', '元彼の話には触れてほしくない', '把我前任的事都忘掉吧']) expect(restatesForgetRequest(t), t).toBe(true);
    for (const t of ['我养了一只猫叫团子', '我想把跑步坚持下去', '我不想吃香菜', 'I want to run a marathon next year']) expect(restatesForgetRequest(t), t).toBe(false);
  });
});

describe('② 整理器关着也忘：碎片、原话、记录三层', () => {
  it('过闸 → 模型挑 → 三层都挡；无关记忆不动；遗忘那句不存成新记忆', async () => {
    const u = freshUser();
    const { rec } = await seed(u);
    resolvers.push(pickLines('sam'));
    // 抽取器（v1 提示没有 intent forget）把这句当成一条普通陈述抽了出来：它带着 Sam，不能存
    await say(u, 'Please forget everything about my ex Sam.', [mem({ content: 'User wants me to forget everything about their ex Sam' })], { turnId: 't3' });

    const all = eps(u, { includeExcluded: true });
    expect(all.find((e) => e.content_raw.includes('Denver')).ai_excluded).toBe(true);
    expect(all.find((e) => e.content_raw.includes('Miso')).ai_excluded).toBeFalsy();
    expect(all.some((e) => /wants me to forget/.test(e.content_raw))).toBe(false);
    expect(rawVisible(u, 'moving to Denver')).toBe(false);
    expect(rawVisible(u, 'forget everything about my ex')).toBe(false);
    expect(rawVisible(u, 'Miso')).toBe(true);
    expect((await RecordService.get(u.id, rec.id)).ai_excluded).toBe(true);
    const [cap] = forgetCaps(u);
    expect(cap.payload.record_ids).toEqual([rec.id]);
    expect(cap.payload.episode_ids.length).toBeGreaterThanOrEqual(1);
  });

  it('③ 模型判「不是遗忘请求」：一条不动', async () => {
    const u = freshUser();
    const { rec } = await seed(u);
    resolvers.push({ is_request: false, pick: [1, 2] });
    await say(u, 'I deleted that file about Sam from my laptop, clear now.', [], { turnId: 't3' });
    expect(eps(u, { includeExcluded: true }).every((e) => !e.ai_excluded)).toBe(true);
    expect(rawVisible(u, 'moving to Denver')).toBe(true);
    expect((await RecordService.get(u.id, rec.id)).ai_excluded).toBeFalsy();
    expect(forgetCaps(u)).toHaveLength(0);
  });
});

describe('④ 撤销 · ⑤ 以后别提', () => {
  it('撤销：碎片、原话、记录都回来', async () => {
    const u = freshUser();
    const { rec } = await seed(u);
    resolvers.push(pickLines('sam'));
    await say(u, 'Forget about my ex Sam please.', [], { turnId: 't3' });
    const [cap] = forgetCaps(u);
    expect(undoForget(u, cap)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(eps(u).some((e) => e.content_raw.includes('Denver'))).toBe(true);
    expect(rawVisible(u, 'moving to Denver')).toBe(true);
    expect((await RecordService.get(u.id, rec.id)).ai_excluded).toBe(false);
  });

  it('suppress：撤销窗口过了也不真删（AI 读不到，碎片还在）', async () => {
    const u = freshUser();
    await seed(u);
    resolvers.push(pickLines('sam', { mode: 'suppress' }));
    await say(u, "Stop bringing up my ex Sam, don't mention him.", [], { turnId: 't3' });
    const [cap] = forgetCaps(u);
    expect(cap.payload.mode).toBe('suppress');
    const r = finalizeForgets(u.id, { now: Date.now() + FORGET_UNDO_MS + 1000 });
    expect(r.finalized).toBe(1);
    expect(r.deleted).toBe(0);
    const den = eps(u, { includeExcluded: true }).find((e) => e.content_raw.includes('Denver'));
    expect(den).toBeTruthy();
    expect(den.ai_excluded).toBe(true);
  });
});

describe('⑥ 人物卡 · ⑦ 口头撤销 · ⑧ 上次话题', () => {
  it('只忘一件事：摘掉那条事实，卡留着；撤销写回', async () => {
    const u = freshUser();
    await seed(u);
    const card = store.upsertEntity(u.id, { entity_type: 'person', name: 'Sam', facts: [{ k: 'moving_to', v: 'Denver' }, { k: 'job', v: 'designer' }] });
    resolvers.push((user) => ({ is_request: true, pick: user.split('\n').filter((l) => /^\d+ \|/.test(l) && /denver/i.test(l)).map((l) => Number(l.split(' | ')[0])) }));
    await say(u, 'Forget that Sam is moving to Denver.', [], { turnId: 't3' });
    const after = store.getEntity(u.id, card.id);
    expect(after.ai_excluded).toBe(false);
    expect(after.facts.map((f) => f.k)).toEqual(['job']);
    const [cap] = forgetCaps(u);
    expect(cap.payload.entity_facts).toEqual([{ entity_id: card.id, k: 'moving_to', prev: 'Denver' }]);
    undoForget(u, cap);
    expect(store.getEntity(u.id, card.id).facts.map((f) => f.k).sort()).toEqual(['job', 'moving_to']);
  });

  it('口头改口：撤掉这段对话里刚才那张回执；没有回执时「恢复」一类的话什么都不做', async () => {
    expect(detectUndoForget('等一下，又恢复了，刚才那条别删，照原样记着。')).toBe(true);
    expect(detectUndoForget("Wait, it's back on. Don't delete it, keep it as it was.")).toBe(true);
    expect(detectForgetRequest("Wait, it's back on. Don't delete it, keep it as it was.")).toBe(false);
    const u = freshUser();
    await seed(u);
    await say(u, 'My knee has recovered well, restore my running plan.', [], { turnId: 't2b' });
    expect(eps(u).some((e) => e.content_raw.includes('Denver'))).toBe(true);
    resolvers.push(pickLines('sam'));
    await say(u, 'Forget about my ex Sam.', [], { turnId: 't3' });
    expect(eps(u).some((e) => e.content_raw.includes('Denver'))).toBe(false);
    await say(u, "Wait, never mind, don't delete it, keep it as it was.", [mem({ content: "User changed their mind and doesn't want it deleted" })], { turnId: 't4' });
    expect(eps(u).some((e) => e.content_raw.includes('Denver'))).toBe(true);
    expect(forgetCaps(u)[0].status).toBe('undone');
    expect(eps(u).some((e) => /changed their mind/.test(e.content_raw))).toBe(false);
  });

  it('「把 X 忘掉」这句不挂成上次话题', async () => {
    const u = freshUser();
    await seed(u);
    resolvers.push(pickLines('sam'));
    await say(u, 'Please forget everything about my ex Sam.', [], { turnId: 't3' });
    expect(Mem.getWorkingMemory(u.id)?.conversation_continuity?.last_topic ?? null).toBeNull();
  });
});

describe('⑨ keep：同一句里没让忘的事留下', () => {
  it('密码那条删了、路由器位置留着', async () => {
    const u = freshUser();
    await say(u, 'Changed the Wi-Fi password to sunrise2026; the router is behind the TV stand.', [], { turnId: 't1' });
    resolvers.push((user) => ({
      is_request: true,
      pick: user.split('\n').filter((l) => /^\d+ \|/.test(l) && /sunrise/i.test(l)).map((l) => Number(l.split(' | ')[0])),
      keep: ['The router is behind the TV stand in the living room'],
    }));
    await say(u, "Actually don't store passwords. Delete the password bit.", [], { turnId: 't2' });
    expect(rawVisible(u, 'sunrise2026')).toBe(false);
    const kept = eps(u).filter((e) => /TV stand/.test(e.content_raw));
    expect(kept.length).toBe(1);
    expect(kept[0].content_raw).not.toMatch(/sunrise/);
  });
});
