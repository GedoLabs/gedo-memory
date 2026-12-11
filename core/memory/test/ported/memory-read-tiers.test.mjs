// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 分级存储的读侧（记忆模块优化方案 2026-10 §4.4，M4）：自己的 AI 按层读。
 *
 * 钉这些：
 *   ① 规则：MEMORY_COLD_READ 三档（lookup 缺省 / always / off）；lookup 档只在 lookup / factual 意图或 includeCold 时给冷层；
 *      注入原话只给带数字 / 日期、且与正文不同的；ε·salience 钳在 [0, 0.5]。
 *   ② recallEpisodes：显式 tiers 优先；非查东西的意图不出冷层；缺省（lookup）与 includeCold 出；off 档一律不出；
 *      recallOwnEpisodes（对话工具）带冷层。
 *   ③ buildMemoryContext：冷层只在 lookup 意图进、最多 2 条、标「未确认·冷藏」；常驻块（MEMORY_CORE_TIER_BLOCK）
 *      不受意图门控、按显著度、下面的情节层不重复；原话注入（MEMORY_INJECT_QUOTE）；items 带 tier / quote。
 *   ④ TSS ε·salience：权重 0 时名次与分数逐字节不变；> 0 时显著度高的上来。
 *   ⑤ 开关都关、没有 tier 字段的旧数据：注入文本与改动前一致（不出常驻块、不出原话、标签照旧）。
 *
 * Run: npx vitest run test/ported/memory-read-tiers.test.mjs
 *
 * Store 换成 ../helpers/ported-host.mjs（建账号、账号语言落在假端口上）。
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, embedTextBatch: async (t) => t.map(() => null), embedQuery: async () => null, embedEpisode: async () => false };
});

const Tiering = await import('../../src/memory/tiering.mjs');
const { rankByTSS } = await import('../../src/memory/tss.mjs');
const { recallEpisodes, recallOwnEpisodes } = await import('../../src/memory/recall.mjs');
const { buildMemoryContext } = await import('../../src/memory/context-builder.mjs');
const { Store } = await import('../helpers/ported-host.mjs');
const { captureMemory } = await import('../../src/memory/capture.mjs');
const Mem = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `rtier-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'zh', timezone: 'UTC' });
  users.push(u);
  return u;
}
/** 直接落一条碎片（带层 / 显著度 / 原话）。 */
function put(u, content, { tier, status, salience, quote, specificity, origin = 'chat_auto', importance } = {}) {
  const { episode } = captureMemory({
    store, userId: u.id, type: 'important_info', contentRaw: content, source: 'auto_extract',
    contentStruct: { summary: content.slice(0, 80), ...(quote ? { quote } : {}), ...(specificity ? { specificity } : {}) },
    writeOrigin: status === 'provisional' ? 'chat_provisional' : origin, ...(status ? { status } : {}),
    ...(tier ? { tier } : {}), ...(typeof salience === 'number' ? { salience } : {}), ...(importance ? { importance } : {}),
    embed: false,
  });
  return episode;
}

afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) { Mem.wipeUserMemory(u.id); await store.wipeUser(u.id); } });

describe('① 规则', () => {
  it('MEMORY_COLD_READ 三档与意图', () => {
    expect(Tiering.coldReadMode({})).toBe('lookup');
    expect(Tiering.coldReadMode({ MEMORY_COLD_READ: 'ALWAYS' })).toBe('always');
    expect(Tiering.coldReadMode({ MEMORY_COLD_READ: 'nope' })).toBe('lookup');
    expect(Tiering.coldReadableFor('lookup', { env: {} })).toBe(true);
    expect(Tiering.coldReadableFor('factual', { env: {} })).toBe(true);
    expect(Tiering.coldReadableFor('casual', { env: {} })).toBe(false);
    expect(Tiering.coldReadableFor('casual', { env: {}, includeCold: true })).toBe(true);
    expect(Tiering.coldReadableFor('casual', { env: { MEMORY_COLD_READ: 'always' } })).toBe(true);
    expect(Tiering.coldReadableFor('lookup', { env: { MEMORY_COLD_READ: 'off' }, includeCold: true })).toBe(false);
  });

  it('注入原话：只给带数字 / 日期、且与正文不同的；ε 钳在 [0, 0.5]', () => {
    const ep = (content, quote, spec) => ({ content_raw: content, content_struct: { quote, specificity: spec } });
    expect(Tiering.quoteForInjection(ep('午饭花了钱', '午饭花了 42 块', { has_number: true }))).toBe('午饭花了 42 块');
    expect(Tiering.quoteForInjection(ep('午饭花了 42 块', '午饭花了 42 块', { has_number: true }))).toBe('');
    expect(Tiering.quoteForInjection(ep('我喜欢茶', '我真的很喜欢喝茶', { has_number: false }))).toBe('');
    expect(Tiering.quoteForInjection({ content_raw: 'x' })).toBe('');
    expect(Tiering.salienceRankWeight({})).toBe(0);
    expect(Tiering.salienceRankWeight({ MEMORY_RANK_SALIENCE_W: '0.2' })).toBe(0.2);
    expect(Tiering.salienceRankWeight({ MEMORY_RANK_SALIENCE_W: '9' })).toBe(0.5);
    expect(Tiering.salienceRankWeight({ MEMORY_RANK_SALIENCE_W: '-1' })).toBe(0);
  });
});

describe('② recallEpisodes 按层', () => {
  it('显式 tiers 优先；非查东西的意图不出冷层；缺省与 includeCold 出；off 档不出', async () => {
    const u = freshUser();
    const act = put(u, '我在新加坡做产品设计');
    const cold = put(u, '同事提到新加坡周五可能有促销', { tier: 'cold', status: 'provisional', salience: 0.2 });
    const ids = async (opts) => (await recallEpisodes(u.id, '新加坡', { limit: 10, routes: ['episodes'], ...opts })).map((e) => e.id).sort();
    expect(await ids({})).toEqual([act.id, cold.id].sort());
    expect(await ids({ intentType: 'casual' })).toEqual([act.id]);
    expect(await ids({ intentType: 'casual', includeCold: true })).toEqual([act.id, cold.id].sort());
    expect(await ids({ tiers: ['cold'] })).toEqual([cold.id]);
    expect(await ids({ tiers: ['core', 'active'] })).toEqual([act.id]);
    vi.stubEnv('MEMORY_COLD_READ', 'off');
    expect(await ids({})).toEqual([act.id]);
    vi.stubEnv('MEMORY_COLD_READ', 'lookup');
    expect((await recallOwnEpisodes(u.id, '新加坡', { limit: 10 })).map((e) => e.id).sort()).toEqual([act.id, cold.id].sort());
  });
});

describe('③ buildMemoryContext 按层', () => {
  it('冷层：非查东西的意图不进；always 档进、最多 2 条、标「未确认·冷藏」；off 档不进；items 带 tier', async () => {
    const u = freshUser();
    put(u, '我养了一只猫叫团子');
    const colds = ['团子周一打了疫苗', '团子周二吐了一次', '团子周三挑食', '团子周四掉毛']
      .map((t) => put(u, t, { tier: 'cold', status: 'provisional', salience: 0.2 }));
    const coldIds = new Set(colds.map((c) => c.id));
    const q = '团子最近怎么样了？'; // classifyIntent → reflection（不是 lookup）
    const dflt = await buildMemoryContext(u.id, { query: q, maxEpisodes: 8 });
    expect(dflt.intent.type).not.toBe('lookup');
    expect((dflt.layers.episodic?.items || []).some((i) => coldIds.has(i.id))).toBe(false);

    vi.stubEnv('MEMORY_COLD_READ', 'always');
    const always = await buildMemoryContext(u.id, { query: q, maxEpisodes: 8 });
    const coldItems = (always.layers.episodic?.items || []).filter((i) => i.tier === 'cold');
    expect(coldItems.length).toBeGreaterThan(0);
    expect(coldItems.length).toBeLessThanOrEqual(2);
    expect(always.layers.episodic.text).toContain('⚠未确认·冷藏');

    vi.stubEnv('MEMORY_COLD_READ', 'off');
    const off = await buildMemoryContext(u.id, { query: '团子', maxEpisodes: 8 }); // '团子' → lookup，off 档照样不进
    expect((off.layers.episodic?.items || []).some((i) => coldIds.has(i.id))).toBe(false);
    expect(off.contextText).not.toContain('⚠未确认·冷藏');
  });

  it('常驻块：不受意图门控、按显著度、情节层不重复；关着没有', async () => {
    const u = freshUser();
    const a = put(u, '我叫林雨，是一名产品设计师', { tier: 'core', salience: 0.9 });
    const b = put(u, '我最看重家人和自由', { tier: 'core', salience: 0.7 });
    put(u, '上周去了一趟东京');
    const off = await buildMemoryContext(u.id, { query: '你好呀', maxEpisodes: 5 });
    expect(off.contextText).not.toContain('关于用户的常驻事实');
    expect(off.layers.core_tier).toBeUndefined();

    vi.stubEnv('MEMORY_CORE_TIER_BLOCK', 'on');
    const on = await buildMemoryContext(u.id, { query: '你好呀', maxEpisodes: 5 });
    expect(on.layers.core_tier.ids).toEqual([a.id, b.id]);
    expect(on.contextText).toContain('## 关于用户的常驻事实');
    const block = on.layers.core_tier.text;
    expect(block.indexOf('林雨')).toBeLessThan(block.indexOf('家人'));
    // 查东西的问句：常驻块里的不再出现在情节层
    const look = await buildMemoryContext(u.id, { query: '我是做什么工作的？产品设计师', maxEpisodes: 5 });
    expect((look.layers.episodic?.items || []).map((i) => i.id)).not.toContain(a.id);
  });

  it('原话注入：开着时带数字的原话附在行尾；items 带 quote；关着行文不变', async () => {
    const u = freshUser();
    put(u, '午饭花了钱，有点贵', { quote: '午饭花了 42 块', specificity: { has_number: true, has_date: false, has_name: false } });
    const q = '午饭花了多少钱？';
    const off = await buildMemoryContext(u.id, { query: q, maxEpisodes: 5 });
    const offText = off.layers.episodic?.text || '';
    expect(offText).toContain('午饭花了钱');
    expect(offText).not.toContain('原话：');
    expect((off.layers.episodic?.items || [])[0]?.quote).toBe('午饭花了 42 块');
    vi.stubEnv('MEMORY_INJECT_QUOTE', 'on');
    const on = await buildMemoryContext(u.id, { query: q, maxEpisodes: 5 });
    expect(on.layers.episodic.text).toContain('「原话：午饭花了 42 块」');
  });
});

describe('④ TSS ε·salience', () => {
  const eps = () => ([
    { id: 'low', content_raw: 'a', created_at: '2026-10-01T00:00:00Z', impact_score: 0.5, usage_count: 0, salience: 0.1 },
    { id: 'high', content_raw: 'b', created_at: '2026-10-01T00:00:00Z', impact_score: 0.5, usage_count: 0, salience: 0.9 },
  ]);
  it('权重 0：分数与名次不变；> 0：显著度高的上来', () => {
    const base = rankByTSS(eps(), { similarities: [0.6, 0.5], intentType: 'lookup' });
    expect(base.map((e) => e.id)).toEqual(['low', 'high']);
    const plain = rankByTSS(eps().map(({ salience, ...e }) => e), { similarities: [0.6, 0.5], intentType: 'lookup' });
    expect(base.map((e) => e.tss)).toEqual(plain.map((e) => e.tss));
    vi.stubEnv('MEMORY_RANK_SALIENCE_W', '0.3');
    const lifted = rankByTSS(eps(), { similarities: [0.6, 0.5], intentType: 'lookup' });
    expect(lifted.map((e) => e.id)).toEqual(['high', 'low']);
  });
});

describe('⑤ 开关都关、旧数据：注入照旧', () => {
  it('没有 tier 字段的碎片：标签仍是「未经确认」，没有常驻块与原话', async () => {
    const u = freshUser();
    put(u, '我在准备雅思考试', { status: 'provisional' });
    const ctx = await buildMemoryContext(u.id, { query: '我在准备什么考试？', maxEpisodes: 5 });
    const text = ctx.layers.episodic?.text || '';
    expect(text).toContain('雅思');
    expect(text).toContain('⚠未经确认');
    expect(text).not.toContain('冷藏');
    expect(ctx.layers.core_tier).toBeUndefined();
    expect((ctx.layers.episodic?.items || [])[0]).not.toHaveProperty('tier');
  });
});
