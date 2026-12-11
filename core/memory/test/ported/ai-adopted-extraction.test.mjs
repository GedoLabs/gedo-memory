// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 你采纳的 AI 方案：
 *   ① 提示：单轮 v2 允许「用户这一轮明确采纳了上一条助手回复」出条目、列出一律不出的几种；复盘 v2 第 8 类；v1 逐字节照旧；
 *   ② normalize：origin adopted 只认 memory、照抄的必须真是上一条助手回复的子串，核不上整条不要；用户自己说的 origin user；
 *   ③ 路由：core / high 直落、权威 ai_adopted、写入路径 chat_ai_adopted、content_struct.origin adopted；不填核心记忆点；
 *      normal 档（分级存储开着）落 provisional、带 origin；
 *   ④ 出口：MCP 给直落的 ai_adopted（authority 原样）、不给未确认的；阶梯里有这一档；
 *   ⑤ 导入的会话提示：收「用户采纳的 AI 方案」，不收没接的建议。
 *
 * Run: npx vitest run test/ported/ai-adopted-extraction.test.mjs
 *
 * （建账号与设置落在假端口种子上）。没有丢的块。
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';

const replies = [];
const seen = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    runTask: async (taskId, messages) => {
      seen.push({ taskId, messages });
      if (taskId === 'memory.extract' || taskId === 'memory.review') return { json: replies.shift() ?? { should_extract: false, extractions: [] } };
      if (taskId === 'memory.records.extract') return { json: { records: [] } };
      return { json: { should_extract: false, extractions: [] } };
    },
  }),
}));
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedTextBatch: async (t) => t.map(() => null), embedQuery: async () => null, embedEpisode: async () => false };
});

const { analyzeMessage, analyzeConversation } = await import('../../src/services/extract.service.mjs');
const { Store } = await import('../helpers/ported-host.mjs');
const { _postProcessTurn } = await import('../../src/services/conversation.service.mjs');
const { searchMemories, AUTHORITY_ORDER } = await import('../../src/mcp/memory-reads.mjs');
const { deriveTrust, AUTHORITIES } = await import('../../src/memory/trust.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `adopt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u);
  return u;
}
const PLAN = 'Day 1: Asakusa and Senso-ji. Day 2: Shibuya and Harajuku. Day 3: day trip to Nikko.';
const HISTORY = [
  { role: 'user', content: 'Plan three days in Tokyo for me.' },
  { role: 'assistant', content: `Here is a plan. ${PLAN} Budget about 60,000 yen.` },
];
const adoptedExt = (patch = {}) => ({
  kind: 'memory', type: 'important_info', content: 'I will follow the Tokyo plan: Asakusa, then Shibuya, then Nikko',
  evidence_span: PLAN, origin: 'adopted', confidence: 0.9, importance: 'high', layer: 'episodic', durability: 'month',
  record_hint: { kind: '', title: '' }, intent: 'statement', ...patch,
});
const lastStatic = () => seen.at(-1).messages[0]._blocks[0].text;

beforeEach(() => { replies.length = 0; seen.length = 0; vi.stubEnv('MEMORY_ORGANIZER', 'on'); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① 提示', () => {
  it('v2 单轮允许采纳、列出不出的几种；复盘第 8 类；v1 不提', async () => {
    replies.push({ should_extract: false, extractions: [] });
    await analyzeMessage('ok, go with that', HISTORY, { language: 'en', timezone: 'UTC' });
    const st = lastStatic();
    expect(st).toContain('明确采纳');
    expect(st).toContain('origin 填 adopted');
    expect(st).toContain('助手代写的成品');
    expect(st).toContain('"origin"');
    replies.push({ should_extract: false, extractions: [] });
    await analyzeConversation('我: 帮我排三天\nAI: 第一天…\n我: 好就这样', { language: 'zh', timezone: 'UTC' });
    expect(lastStatic()).toContain('用户采纳的 AI 方案');
    vi.stubEnv('MEMORY_ORGANIZER', 'off');
    replies.push({ should_extract: false, extractions: [] });
    await analyzeMessage('ok, go with that', HISTORY, { language: 'en', timezone: 'UTC' });
    expect(lastStatic()).not.toContain('origin 填 adopted');
  });
});

describe('② normalize', () => {
  it('照抄的是上一条助手回复里的话才留；核不上整条不要；用户自己的 origin user', async () => {
    replies.push({ should_extract: true, extractions: [
      adoptedExt(),
      adoptedExt({ content: 'I will visit Kyoto', evidence_span: 'Day 4: Kyoto by shinkansen.' }),
      { kind: 'memory', type: 'important_info', content: 'I love ramen', evidence_span: 'I love ramen', confidence: 0.9, importance: 'normal' },
    ] });
    const r = await analyzeMessage('ok, go with that. I love ramen', HISTORY, { language: 'en', timezone: 'UTC' });
    expect(r.extractions.map((e) => [e.content.slice(0, 20), e.origin])).toEqual([
      ['I will follow the To', 'adopted'],
      ['I love ramen', 'user'],
    ]);
  });

  it('只有 memory 能是 adopted；关着整理器时没有 origin 这个键', async () => {
    replies.push({ should_extract: true, extractions: [{ kind: 'todo', title: 'Book Nikko train', content: 'Book Nikko train', origin: 'adopted', evidence_span: PLAN, confidence: 0.9 }] });
    const r = await analyzeMessage('ok', HISTORY, { language: 'en', timezone: 'UTC' });
    expect(r.extractions[0].origin).toBe('user');
    vi.stubEnv('MEMORY_ORGANIZER', 'off');
    replies.push({ should_extract: true, extractions: [adoptedExt()] });
    const off = await analyzeMessage('ok', HISTORY, { language: 'en', timezone: 'UTC' });
    expect(off.extractions[0]).not.toHaveProperty('origin');
  });

  it('复盘：照抄的在整段原文里就留', async () => {
    replies.push({ should_extract: true, extractions: [adoptedExt({ evidence_span: 'Day 2: Shibuya and Harajuku.' })] });
    const r = await analyzeConversation(`我: 帮我排东京三天\nAI: ${PLAN}\n我: 好，就这样`, { language: 'zh', timezone: 'UTC' });
    expect(r.extractions[0].origin).toBe('adopted');
  });
});

describe('③ 路由', () => {
  it('high：直落、权威 ai_adopted、content_struct 带 origin；不填核心记忆点', async () => {
    const u = freshUser();
    replies.push({ should_extract: true, extractions: [adoptedExt({ slot_id: 'identity.name' })] });
    await _postProcessTurn(u, 'ok, go with that', HISTORY, { conversationId: 'c1', turnId: 't1' });
    const ep = Mem.listEpisodes(u.id, { limit: 20 }).find((e) => /Tokyo plan/.test(e.content_raw));
    expect(ep).toBeTruthy();
    expect(ep.authority).toBe('ai_adopted');
    expect(ep.content_struct.origin).toBe('adopted');
    expect(ep.tags || []).not.toContain('slot:identity.name');
    expect(deriveTrust('chat_ai_adopted')).toMatchObject({ authority: 'ai_adopted', provenance: 'inferred', known: true });
  });

  it('normal（分级存储开着）：落 provisional、带 origin', async () => {
    vi.stubEnv('MEMORY_TIERED_WRITE', 'on');
    const u = freshUser();
    replies.push({ should_extract: true, extractions: [adoptedExt({ importance: 'normal', confidence: 0.7 })] });
    await _postProcessTurn(u, 'sure', HISTORY, { conversationId: 'c1', turnId: 't2' });
    const ep = Mem.listEpisodes(u.id, { limit: 20, includeProvisional: true }).find((e) => /Tokyo plan/.test(e.content_raw))
      || getProvisional(u.id);
    expect(ep?.status).toBe('provisional');
    expect(ep.content_struct.origin).toBe('adopted');
  });
});

function getProvisional(userId) {
  return (Mem.listEpisodes(userId, { limit: 50, statuses: ['provisional'] }) || []).find((e) => /Tokyo plan/.test(e.content_raw));
}

describe('③c 遗忘指纹', () => {
  it('说过「以后也别再记」的，采纳过也不记回来', async () => {
    const { forget } = await import('../../src/memory/forgotten.mjs');
    const u = freshUser();
    forget(u.id, { type: 'important_info', contentRaw: 'I will follow the Tokyo plan: Asakusa, then Shibuya, then Nikko' });
    replies.push({ should_extract: true, extractions: [adoptedExt()] });
    await _postProcessTurn(u, 'ok, go with that', HISTORY, { conversationId: 'c1', turnId: 't-forgot' });
    expect(Mem.listEpisodes(u.id, { limit: 20 }).some((e) => /Tokyo plan/.test(e.content_raw))).toBe(false);
  });
});

describe('③b 助手那一半不抽（连接设了 assistant none）', () => {
  it('采纳的那条不收；用户自己说的照收', async () => {
    const u = freshUser();
    replies.push({ should_extract: true, extractions: [
      adoptedExt(),
      { kind: 'memory', type: 'important_info', content: 'I love ramen', evidence_span: 'I love ramen', confidence: 0.9, importance: 'high', layer: 'semantic', durability: 'year', record_hint: { kind: '', title: '' }, intent: 'statement' },
    ] });
    await _postProcessTurn(u, 'ok, go with that. I love ramen', HISTORY, { conversationId: 'c1', turnId: 't9', adoptAssistant: false });
    const texts = Mem.listEpisodes(u.id, { limit: 20 }).map((e) => e.content_raw);
    expect(texts.some((t) => /Tokyo plan/.test(t))).toBe(false);
    expect(texts.some((t) => /ramen/.test(t))).toBe(true);
  });
});

describe('④ 出口', () => {
  it('MCP 给直落的 ai_adopted、权威原样；阶梯里有这一档', async () => {
    const u = freshUser();
    replies.push({ should_extract: true, extractions: [adoptedExt()] });
    await _postProcessTurn(u, 'ok, go with that', HISTORY, { conversationId: 'c1', turnId: 't3' });
    const r = await searchMemories(u.id, { query: 'Tokyo plan Nikko' });
    const hit = r.items.find((x) => /Tokyo plan/.test(x.content_raw));
    expect(hit?.authority).toBe('ai_adopted');
    expect(AUTHORITY_ORDER.indexOf('ai_adopted')).toBe(AUTHORITY_ORDER.indexOf('auto_saved') + 1);
    expect(AUTHORITIES).toContain('ai_adopted');
  });

  it('agent 笔记（ai_stated，只定义）：永不出外部 AI 的门', async () => {
    const u = freshUser();
    Mem.addEpisode(u.id, { type: 'important_info', contentRaw: 'Agent note: Tokyo plan draft v2 pending', writeOrigin: 'session_ai_stated' });
    const r = await searchMemories(u.id, { query: 'Tokyo plan draft' });
    expect(r.items.some((x) => /draft v2/.test(x.content_raw))).toBe(false);
    expect(AUTHORITY_ORDER).not.toContain('ai_stated');
  });
});

describe('⑤ 导入的会话提示', () => {
  it('收用户采纳的 AI 方案，不收没接的建议', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../src/services/source-pipeline.service.mjs', import.meta.url), 'utf8');
    expect(src).toContain('用户明确采纳的 AI 方案');
    expect(src).toContain('忽略用户没接的 AI 建议');
  });
});
