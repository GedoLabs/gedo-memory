// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 专名与引号精确匹配加权（MEMPALACE_COMPARISON_2026-10 §4 第 5 条，keyword-boost.mjs，MEMORY_KEYWORD_BOOST）。
 *
 * 钉这些：
 *   ① 开关缺省关、权重可由 env 改；
 *   ② 取锚：四种引号；图鉴名字 / 别名成组（中日文名字只从图鉴来）；英文大写专名（连续几个算一个、
 *      全大写缩写也算），不算句首、问句词、星期、月份；ASCII 名字按词边界；落在引号里的名字不重复算；
 *   ③ 关键词分：没传锚与此前逐字一样；传了按命中加分、单条封顶；
 *   ④ recallEpisodes：关着时一切照旧（不挂 anchor_boost）；开着时——
 *      · 语义只差一点时，带专名的那条抬到前面；语义差得多时缺省抬升翻不过来（保守）；
 *      · 引号原话把那一轮原文抬到更新的一轮前面；
 *      · 图鉴别名把字面没撞上的碎片带进候选；
 *   ⑤ buildMemoryContext 的关键词路同一套（别名带进候选）。
 * 这里只钉「机制按说的那样动」，**不对着任何基准调参**。
 *
 * Run: npx vitest run test/ported/keyword-boost.test.mjs
 *
 * Store 换成 ../helpers/ported-host.mjs（建账号落在假端口种子上）。
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';

const Q = [1, 0, 0];
let queryVec = Q;
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async () => queryVec,
    embedTextBatch: async (t) => t.map(() => null),
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: 3, created_at: new Date().toISOString(), source_hash: null }),
    embedEpisode: async () => false,
  };
});
vi.mock('../../src/services/extract.service.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, analyzeMessage: vi.fn(async () => ({ should_extract: false, extractions: [] })), analyzeRecordDrafts: vi.fn(async () => []) };
});

const { keywordBoostConfig, extractQueryAnchors, anchorPoints, anchorLift } = await import('../../src/memory/keyword-boost.mjs');
const { prepareKeywordQuery, keywordScore } = await import('../../src/memory/keyword-score.mjs');
const { recallEpisodes } = await import('../../src/memory/recall.mjs');
const { buildMemoryContext } = await import('../../src/memory/context-builder.mjs');
const { ingestTurnRaw } = await import('../../src/memory/raw-layer.mjs');
const { addEpisode, saveEpisodeEmbeddingsBatch, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');
const { Store } = await import('../helpers/ported-host.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `kwboost-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  users.push(u.id);
  return u.id;
}
// 这里钉的是抬升机制：相关度截断（B1，10-27 起缺省开）会先把造出来的弱相关正主砍掉，关掉它
beforeEach(() => { vi.stubEnv('MEMORY_RELEVANCE_CUTOFF', 'off'); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); queryVec = Q; });
afterAll(async () => { for (const u of users) { wipeUserMemory(u); await store.wipeUser(u); } });

const CFG = keywordBoostConfig({ MEMORY_KEYWORD_BOOST: 'on' });

describe('① 配置', () => {
  it('缺省关；开了之后缺省权重 quote 5 / name 2 / cap 8 / rank 0.1，env 可改、坏值退回缺省', () => {
    expect(keywordBoostConfig({}).on).toBe(false);
    expect(CFG).toEqual({ on: true, quote: 5, name: 2, cap: 8, rank: 0.1 });
    expect(keywordBoostConfig({ MEMORY_KEYWORD_BOOST: 'on', MEMORY_KEYWORD_BOOST_NAME: '3', MEMORY_KEYWORD_BOOST_RANK: 'x' }))
      .toMatchObject({ name: 3, rank: 0.1 });
  });
});

describe('② 取锚', () => {
  const ENTS = [
    { name: '妈妈', aliases: ['Mom', '老妈'] },
    { name: 'Al', aliases: [] },
    { name: 'Hidden', aliases: [], ai_excluded: true },
  ];
  const x = (q) => extractQueryAnchors(q, { entities: ENTS });

  it('四种引号', () => {
    expect(x('who said "see you soon"')?.phrases).toEqual(['see you soon']);
    expect(x('who said “see you soon”')?.phrases).toEqual(['see you soon']);
    expect(x('谁说过「早点回家」')?.phrases).toEqual(['早点回家']);
    expect(x('『また明日』と言ったのは誰')?.phrases).toEqual(['また明日']);
  });
  it('图鉴：提到任何一个名字，整张卡的名字成组；中文名字只从图鉴来；AI 不可见的卡不算', () => {
    expect(x('what did mom say')?.names).toEqual([['妈妈', 'mom', '老妈']]);
    expect(x('老妈上周说了什么')?.names).toEqual([['妈妈', 'mom', '老妈']]);
    expect(x('小美上周说了什么')).toBeNull();
    expect(x('what did hidden say')).toBeNull();   // AI 不可见的卡不进组（小写，大写规则也不认）
  });
  it('英文大写专名：连续算一个、全大写缩写算、句首不算、问句词 / 星期 / 月份不算、所有格去掉', () => {
    expect(x('When did Caroline go to the LGBTQ support group?')?.names).toEqual([['caroline'], ['lgbtq']]);
    expect(x('I visited New York with Mia Chen in March')?.names).toEqual([['new york'], ['mia chen']]);
    expect(x('Caroline said what about it?')).toBeNull();
    expect(x('What did I do on Tuesday last week?')).toBeNull();
    expect(x('NYC trip')?.names).toEqual([['nyc']]);
    expect(x('What’s Melanie’s favorite book?')?.names).toEqual([['melanie']]);
  });
  it('ASCII 名字按词边界：图鉴里的「Al」不撞「also」；名字落在引号里不重复算', () => {
    expect(x('also nothing here')).toBeNull();
    expect(x('did al call')?.names).toEqual([['al']]);
    expect(x('who said "Mia Chen is late"')).toEqual({ phrases: ['mia chen is late'], names: [] });
  });
});

describe('③ 关键词分', () => {
  it('没传锚与此前一样；传了按命中加分、单条封顶', () => {
    const q = 'dinner with Mia';
    const anchors = extractQueryAnchors(q);
    const base = keywordScore(prepareKeywordQuery(q), 'dinner with Mia at noon');
    expect(keywordScore(prepareKeywordQuery(q, { anchors: null, boost: CFG }), 'dinner with Mia at noon')).toBe(base);
    expect(keywordScore(prepareKeywordQuery(q, { anchors, boost: CFG }), 'dinner with Mia at noon')).toBe(base + 2);
    const many = { phrases: ['a b', 'c d'], names: [['mia']] };
    expect(anchorPoints(many, 'a b c d mia', CFG)).toEqual({ points: 8, phrases: ['a b', 'c d'], names: ['mia'] });
    expect(anchorLift(8, CFG)).toBeCloseTo(0.1);
    expect(anchorLift(2, CFG)).toBeCloseTo(0.025);
  });
});

describe('④ recallEpisodes', () => {
  function seedNearTie(U, { evidenceCos = 0.6, distractorCos = 0.62 } = {}) {
    const ev = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'dinner with Mia at the noodle bar' });
    const d = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'dinner with Leo at the noodle bar' });
    const v = (c) => [c, Math.sqrt(1 - c * c), 0];
    saveEpisodeEmbeddingsBatch(U, [{ episodeId: ev.id, vector: v(evidenceCos) }, { episodeId: d.id, vector: v(distractorCos) }]);
    return { ev, d };
  }
  const Q_MIA = 'where did I have dinner with Mia';

  it('关着：照旧（语义高一点的在前，不挂 anchor_boost）', async () => {
    const U = freshUser();
    const { d } = seedNearTie(U);
    const res = await recallEpisodes(U, Q_MIA, { routes: ['episodes'], limit: 2 });
    expect(res[0].id).toBe(d.id);
    expect(res.some((e) => e.anchor_boost)).toBe(false);
  });

  it('开着：语义只差一点时带专名的那条在前；挂 anchor_boost', async () => {
    const U = freshUser();
    const { ev } = seedNearTie(U);
    vi.stubEnv('MEMORY_KEYWORD_BOOST', 'on');
    const res = await recallEpisodes(U, Q_MIA, { routes: ['episodes'], limit: 2 });
    expect(res[0].id).toBe(ev.id);
    expect(res[0].anchor_boost).toEqual({ points: 2, lift: 0.025, phrases: [], names: ['mia'] });
  });

  it('开着：语义差得多时缺省抬升翻不过来（保守），调大 RANK 才翻', async () => {
    const U = freshUser();
    const { ev, d } = seedNearTie(U, { evidenceCos: 0.5, distractorCos: 0.9 });
    vi.stubEnv('MEMORY_KEYWORD_BOOST', 'on');
    expect((await recallEpisodes(U, Q_MIA, { routes: ['episodes'], limit: 2 }))[0].id).toBe(d.id);
    vi.stubEnv('MEMORY_KEYWORD_BOOST_RANK', '1');
    expect((await recallEpisodes(U, Q_MIA, { routes: ['episodes'], limit: 2 }))[0].id).toBe(ev.id);
  });

  it('校准档下同样抬升（加在 rank_score 上）', async () => {
    const U = freshUser();
    const { ev } = seedNearTie(U);
    vi.stubEnv('MEMORY_KEYWORD_BOOST', 'on');
    vi.stubEnv('MEMORY_RANK_CALIBRATION', 'on');
    const res = await recallEpisodes(U, Q_MIA, { routes: ['episodes'], limit: 2 });
    expect(res[0].id).toBe(ev.id);
    expect(typeof res[0].rank_score).toBe('number');
  });

  it('引号原话：说过那句话的那一轮排到更新的一轮前面', async () => {
    const U = freshUser();
    queryVec = null;
    const at = async (iso, fn) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(iso)); try { return await fn(); } finally { vi.useRealTimers(); } };
    await at('2026-10-14T10:00:00Z', () => ingestTurnRaw(U, { conversationId: 'c1', turnId: 't-said', userText: 'Her last words were see you at the old lighthouse', assistantText: 'ok' }));
    await at('2026-10-21T10:00:00Z', () => ingestTurnRaw(U, { conversationId: 'c2', turnId: 't-new', userText: 'we walked past the old lighthouse to see the pier', assistantText: 'nice' }));
    const q = 'who said "see you at the old lighthouse"';
    // 前提是旧排序（lookup 档、不校准：新近度定先后）；10-22 起缺省是 factual 档 + 校准，这里显式回到旧档测加权本身
    vi.stubEnv('MEMORY_RANK_CALIBRATION', 'off'); vi.stubEnv('MEMORY_RANK_LOOKUP_PROFILE', 'lookup');
    const off = await at('2026-10-21T12:00:00Z', () => recallEpisodes(U, q, { routes: ['raw'], limit: 2 }));
    expect(off[0].turn_id).toBe('t-new');
    vi.stubEnv('MEMORY_KEYWORD_BOOST', 'on');
    const on = await at('2026-10-21T12:00:00Z', () => recallEpisodes(U, q, { routes: ['raw'], limit: 2 }));
    expect(on[0].turn_id).toBe('t-said');
    expect(on[0].anchor_boost.phrases).toEqual(['see you at the old lighthouse']);
  });

  it('图鉴别名：字面没撞上的碎片也进候选；关着时找不到', async () => {
    const U = freshUser();
    queryVec = null;
    store.upsertEntity(U, { entity_type: 'person', name: 'Grandma Rose', aliases: ['Nana'] });
    const ep = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'Grandma Rose called on Sunday' });
    expect(await recallEpisodes(U, 'what did nana tell me', { routes: ['episodes'] })).toEqual([]);
    vi.stubEnv('MEMORY_KEYWORD_BOOST', 'on');
    const res = await recallEpisodes(U, 'what did nana tell me', { routes: ['episodes'] });
    expect(res.map((e) => e.id)).toEqual([ep.id]);
    expect(res[0].anchor_boost.names).toEqual(['grandma rose']);
  });
});

describe('⑤ buildMemoryContext 的关键词路', () => {
  it('图鉴别名同样把字面没撞上的碎片带进「相关记忆」', async () => {
    const U = freshUser();
    store.upsertEntity(U, { entity_type: 'person', name: 'Grandma Rose', aliases: ['Nana'] });
    const ep = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'Grandma Rose called on Sunday' });
    const ids = (ctx) => (ctx.layers.episodic?.items || []).map((i) => i.id);
    expect(ids(await buildMemoryContext(U, { query: 'What did my nana tell me?' }))).not.toContain(ep.id);
    vi.stubEnv('MEMORY_KEYWORD_BOOST', 'on');
    expect(ids(await buildMemoryContext(U, { query: 'What did my nana tell me?' }))).toContain(ep.id);
  });
});
