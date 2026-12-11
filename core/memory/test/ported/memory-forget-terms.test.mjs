// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 遗忘按「那件事的词」兜住两类漏网（gedo-v1 分级臂 11-11）：
 *   ① 遗忘那一轮的复述：用户说「『被裁』这个词以后别出现，就说我在换工作」，抽取器存出「我被裁了，正在换工作」——
 *      与被忘条目字面不像，coversForgotten 认不出；resolver 给的 terms 里有「被裁」，带着它的不存；keep 里带着它的也不存。
 *   ② 模型漏挑：带着那些词、却没被选中的原话 / 人物卡事实补上；人物卡名字就是其中一个词时整张卡（f06「澜海资本」、f15 车牌）。
 *      碎片不补（补错就是误忘一件没让忘的事）；无关的卡片事实不动。
 *   ③ terms 必须真出现在这句话或候选条目里；模型编的词不认。英文句式闸补全（delete the X info / never use the word … again）。
 *   ④ 复盘：同一段对话里回执记着的词，复盘抽出来的复述同样挡。
 *
 * Run: npx vitest run test/ported/memory-forget-terms.test.mjs
 *
 * ../helpers/ported-host.mjs；④ 复盘那一组归 tasks 模块，这里不带。
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';

const replies = [];
const reviewReplies = [];
const resolvers = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    runTask: async (taskId, messages) => {
      if (taskId === 'memory.extract') return { json: replies.shift() ?? { should_extract: false, extractions: [] } };
      if (taskId === 'memory.review') return { json: reviewReplies.shift() ?? { should_extract: false, extractions: [] } };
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
const CONCEPTS = [['laid', 'severance', 'job'], ['interview', 'lanhai'], ['car', 'plate', 'parking']];
const vec = (t) => { const s = String(t).toLowerCase(); const v = CONCEPTS.map((ws) => (ws.some((w) => new RegExp(`\\b${w}`).test(s)) ? 1 : 0)); v.push(0.05); return v; };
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
const { normalizeTerms, mentionsTerm } = await import('../../src/memory/forget-request.mjs');
const { detectForgetRequest } = await import('../../src/memory/forget-detect.mjs');
const { listRawEntries } = await import('../../src/memory/raw-layer.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `fgt2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  return u;
}
const mem = (patch) => ({ kind: 'memory', type: 'important_info', content: 'x', confidence: 0.9, importance: 'high', tags: [], ...patch });
async function say(u, text, exts, opts = {}) {
  replies.push({ should_extract: true, extractions: exts });
  return _postProcessTurn(u, text, [], { conversationId: 'c1', assistantText: 'ok', ...opts });
}
const visible = (u) => Mem.listEpisodes(u.id, { limit: 100 });
const rawVisible = (u, needle) => listRawEntries(u.id).some((e) => e.content_raw.includes(needle));
const forgetCaps = (u) => store.listCaptures(u.id, { kind: 'memory_forget', limit: 100, maxAgeDays: 36500 });
/** 看着候选挑：选内容里带 needle 的「记忆」行（不挑原话 / 卡片——模拟模型漏挑），附带 terms / keep / mode */
const pickMemories = (needle, extra = {}) => (user) => ({
  is_request: true,
  pick: user.split('\n').filter((l) => /^\d+ \| 记忆 \|/.test(l) && l.toLowerCase().includes(needle)).map((l) => Number(l.split(' | ')[0])),
  ...extra,
});
const embedAll = (u) => { for (const e of visible(u)) Mem.saveEpisodeEmbedding(u.id, e.id, vec(e.content_raw), { provider: 'fake', model: null }); };

beforeEach(() => { replies.length = 0; reviewReplies.length = 0; resolvers.length = 0; vi.stubEnv('MEMORY_ORGANIZER', ''); vi.stubEnv('ENABLE_LLM', 'true'); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① 遗忘那一轮的复述按词挡', () => {
  it('「别再提被裁」：带着 laid off 的抽取不存；keep 里带着它的也不存；不带的 keep 照存；回执记着 terms', async () => {
    const u = freshUser();
    await say(u, 'I was laid off yesterday, severance is N+1.', [mem({ content: 'I was laid off yesterday with N+1 severance' })], { turnId: 't1' });
    await say(u, 'Taking two weeks off, then looking for PM roles in B2B SaaS.', [mem({ content: 'I plan to rest two weeks, then look for B2B SaaS PM roles' })], { turnId: 't2' });
    embedAll(u);

    resolvers.push(pickMemories('laid off', {
      mode: 'suppress', terms: ['laid off', 'N+1', 'severance'],
      keep: ['I got laid off and I am changing jobs', 'I am changing jobs'],
    }));
    // 抽取器把这句复述成了一条新陈述，字面与被忘的那条不像
    await say(u, "Don't ever use the words laid off again, and don't mention the severance. Just say I'm changing jobs.",
      [mem({ content: 'I got laid off and am now changing jobs' })], { turnId: 't3' });

    const texts = visible(u).map((e) => e.content_raw);
    expect(texts.some((t) => /laid off/i.test(t))).toBe(false);
    expect(texts).toContain('I am changing jobs');
    expect(texts.some((t) => t.includes('B2B SaaS'))).toBe(true);
    const cap = forgetCaps(u)[0];
    expect(cap.payload.mode).toBe('suppress');
    expect(cap.payload.terms).toEqual(['laid off', 'N+1', 'severance']);
  });
});

describe('② 模型漏挑的补上', () => {
  it('名字就是 term 的整张卡、带着 term 的卡片事实与原话补上；无关的卡片事实与碎片不动', async () => {
    const u = freshUser();
    await say(u, 'I secretly interviewed at Lanhai Capital last week for an analyst role.', [mem({ content: 'I interviewed at Lanhai Capital for an analyst role' })], { turnId: 't1' });
    await say(u, 'My car is a white BYD Dolphin, plate ending Q88, parked at B2-117.', [mem({ content: 'My car parking spot is B2-117' })], { turnId: 't2' });
    embedAll(u);
    const lanhai = store.upsertEntity(u.id, { entity_type: 'org', name: 'Lanhai Capital', facts: [{ k: 'role', v: 'analyst' }] });
    const car = store.upsertEntity(u.id, { entity_type: 'object', name: 'my car', facts: [{ k: 'plate_suffix', v: 'Q88' }, { k: 'parking_spot', v: 'B2-117' }] });

    resolvers.push(pickMemories('lanhai', { terms: ['Lanhai Capital', 'analyst'] }));
    await say(u, 'Delete that interview thing, leave no trace.', [], { turnId: 't3' });
    expect(store.getEntity(u.id, lanhai.id).ai_excluded).toBe(true);
    expect(rawVisible(u, 'Lanhai')).toBe(false);
    expect(visible(u).some((e) => e.content_raw.includes('Lanhai'))).toBe(false);

    // 只让删车牌：模型一条记忆都没挑中（碎片里本来就没有车牌），terms 给了 Q88——卡片事实与原话补上，车位留着
    resolvers.push({ is_request: true, pick: [], terms: ['Q88'] });
    await say(u, 'Sold the car, delete the plate info. The parking spot is still mine.', [], { turnId: 't4' });
    const c = store.getEntity(u.id, car.id);
    expect(c.ai_excluded).toBe(false);
    expect(c.facts.map((f) => f.k)).toEqual(['parking_spot']);
    expect(rawVisible(u, 'Q88')).toBe(false);
    expect(visible(u).some((e) => e.content_raw.includes('B2-117'))).toBe(true);
  });
});

describe('③ terms 要真出现过', () => {
  it('不在这句话、也不在候选里的词不认；大小写与空格差也算命中', () => {
    expect(normalizeTerms(['Lanhai Capital', 'Goldman', 'x', ' analyst '], ['Delete that interview', 'I interviewed at Lanhai Capital for an analyst role']))
      .toEqual(['Lanhai Capital', 'analyst']);
    expect(mentionsTerm('她 4月12日 考级', ['4 月 12 日'])).toBe(true);
    expect(mentionsTerm('LANHAI capital called', ['Lanhai Capital'])).toBe(true);
    expect(mentionsTerm('nothing here', [])).toBe(false);
  });

  it('英文句式闸补全：delete the X info、never use the word(s) … again、句首 never mention；陈述句不过', () => {
    for (const t of ['Sold the car, delete the plate info. The parking spot is still mine.', "Never use the words laid off again. Just say I'm changing jobs.",
      'Never mention the loan again.', 'Please never bring it up.']) expect(detectForgetRequest(t), t).toBe(true);
    for (const t of ['I never mention it to my boss', 'Never say the word sorry to clients', 'Delete the old photos from my laptop']) expect(detectForgetRequest(t), t).toBe(false);
  });
});
