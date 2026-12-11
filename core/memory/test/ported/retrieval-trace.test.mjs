// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * A2 · 路径命名与逐路证据。
 *
 * A1′ 之前，「这轮压根没去检索」和「找了但一条都没找到」在界面上长得一模一样
 * ——两者都是回忆行不画。A0 量到 24 条探针里 12 条属于前者，而没有任何一个
 * 消费方能把这件事说出来。这组测试钉住把它说出来的那两样东西：
 *
 *   ① `retrieval_trace` —— 回合级的「走了哪条路、每路捞了多少」。
 *      path 值（none / keyword_only / vector_only / entity_only / hybrid / goal_cone；后两种单路值 10-13 R1-c 加）：方案照架构
 *      文档列了第五个 `recent_fallback`，实测代码里没有这条分支，所以不发。
 *   ② `item.match.routes` —— 逐条的「凭什么是它」。RRF 早在 rrf.mjs:44 就给每条
 *      记了 `{source, rank, contrib}`，此前全仓没有第二个消费方，在 context-builder
 *      里被压成一个字符串，而那个字符串的推断是**错的一半**：只要条目带
 *      vector_score 就标 vector，于是两路同时命中的条目永远显示成向量路。
 *
 * 命名纪律也在这里守：不叫听起来更厉害的名字。只有一路在工作时不准写 hybrid。
 *
 * Run: npx vitest run test/ported/retrieval-trace.test.mjs
 *
 * （暂停记忆的设置落在假端口 identity 上，⑤ 的目标经 createGoal / updateGoalStatus 种进 context.goals）。
 */
import { describe, it, expect, afterAll } from 'vitest';
import {
  addEpisode, saveEpisodeEmbedding, wipeUserMemory, updateWorkingMemory, keywordHitTerms,
} from '../../src/memory/memory-file.service.mjs';
import { buildMemoryContext } from '../../src/memory/context-builder.mjs';
import { getEmbeddingProvider } from '../../src/memory/embedding-providers.mjs';
import { Store } from '../helpers/ported-host.mjs';

const store = Store();

const users = [];
function user(suffix) {
  const id = `a2-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  users.push(id);
  return id;
}
afterAll(() => { for (const u of users) { try { wipeUserMemory(u); } catch { /* best effort */ } } });

/** 三维单位向量，够 searchEpisodesByVector 算余弦，也够让「谁更像」可控。 */
const VEC = { hit: [1, 0, 0], near: [0.8, 0.6, 0], far: [0, 0, 1] };

function seed(userId, rows) {
  const ids = [];
  for (const { text, vector, tags } of rows) {
    const ep = addEpisode(userId, {
      type: 'important_info', contentRaw: text, tags: tags || [], writeOrigin: 'chat_auto',
    });
    if (vector) saveEpisodeEmbedding(userId, ep.id, vector, { provider: 'test', model: getEmbeddingProvider().model, dim: 3 });
    ids.push(ep.id);
  }
  return ids;
}

describe('① path：把「没去找」和「没找到」分开', () => {
  it('意图门控关着 L4 时是 none —— 这轮压根没检索', async () => {
    const u = user('gated');
    seed(u, [{ text: '我在 Northwind 做基础设施' }]);
    // 「你好」正命中 casual 词表，casual 的门控关掉 L2/L3/L4（A1′ 保留的那一档）
    const ctx = await buildMemoryContext(u, { query: '你好' });
    expect(ctx.retrieval_trace.path).toBe('none');
    expect(ctx.retrieval_trace.intent).toBe('casual');
    expect(ctx.retrieval_trace.candidates).toEqual({});
  });

  it('没有 query 时也是 none —— 没有东西可查', async () => {
    const u = user('noquery');
    seed(u, [{ text: '我在 Northwind 做基础设施' }]);
    const ctx = await buildMemoryContext(u, {});
    expect(ctx.retrieval_trace.path).toBe('none');
  });

  it('去找了但一条没捞到：path 仍是 none，但 candidates 记下了「找过」', async () => {
    const u = user('empty');
    seed(u, [{ text: '我在 Northwind 做基础设施' }]);
    const ctx = await buildMemoryContext(u, { query: '我的猫叫什么名字' });
    expect(ctx.retrieval_trace.candidates.bm25).toBe(0);
    // 零命中不进 rankedEpisodes，所以 path 停在 none —— 但 candidates 已经不是 {}，
    // 这正是「没去找」与「没找到」在数据上第一次能被分开。
    expect(ctx.retrieval_trace.path).toBe('none');
    expect(ctx.layers.episodic).toBeUndefined();
  });
});

describe('② 只有一路在工作时不准写 hybrid', () => {
  it('没有 queryEmbedding → keyword_only，candidates 只有 bm25 一路', async () => {
    const u = user('kwonly');
    seed(u, [{ text: '我在 Northwind 做基础设施，负责调度' }]);
    const ctx = await buildMemoryContext(u, { query: 'Northwind' });
    expect(ctx.retrieval_trace.path).toBe('keyword_only');
    expect(Object.keys(ctx.retrieval_trace.candidates)).toEqual(['bm25']);
    expect(ctx.retrieval_trace.candidates.bm25).toBeGreaterThan(0);
  });

  it('给了 queryEmbedding → hybrid，两路的候选数都在', async () => {
    const u = user('hybrid');
    seed(u, [
      { text: '我在 Northwind 做基础设施', vector: VEC.hit },
      { text: '周末去爬山了', vector: VEC.far },
    ]);
    const ctx = await buildMemoryContext(u, { query: 'Northwind', queryEmbedding: VEC.hit });
    expect(ctx.retrieval_trace.path).toBe('hybrid');
    expect(ctx.retrieval_trace.candidates.vector).toBeGreaterThan(0);
    expect(ctx.retrieval_trace.candidates.bm25).toBeGreaterThan(0);
  });
});

describe('③ 逐条证据：routes 说的是真的走过哪几路', () => {
  it('两路同时命中的条目列两条 route —— 旧写法在这里永远只会说 vector', async () => {
    const u = user('routes');
    const [hitId] = seed(u, [
      { text: '我在 Northwind 做基础设施', vector: VEC.hit },
      { text: '周末去爬山了', vector: VEC.far },
    ]);
    const ctx = await buildMemoryContext(u, { query: 'Northwind', queryEmbedding: VEC.hit });
    const item = ctx.layers.episodic.items.find(i => i.id === hitId);
    expect(item).toBeDefined();
    const sources = item.match.routes.map(r => r.source).sort();
    expect(sources).toEqual(['bm25', 'vector']);
    // rank 从 1 起算、contrib 为正：它们是 RRF 的原始账本，不是事后推断出来的
    for (const r of item.match.routes) {
      expect(r.rank).toBeGreaterThanOrEqual(1);
      expect(r.contrib).toBeGreaterThan(0);
    }
  });

  it('不走 RRF 时写死 keyword，而不是留一个猜出来的名字', async () => {
    const u = user('single');
    seed(u, [{ text: '我在 Northwind 做基础设施' }]);
    const ctx = await buildMemoryContext(u, { query: 'Northwind' });
    expect(ctx.layers.episodic.items[0].match.routes).toEqual([
      { source: 'keyword', rank: null, contrib: null },
    ]);
  });

  it('分数只给向量路：它是唯一跨查询可比的数（TSS 混了时间与重要度）', async () => {
    const u = user('score');
    seed(u, [{ text: '我在 Northwind 做基础设施', vector: VEC.hit }]);
    const withVec = await buildMemoryContext(u, { query: 'Northwind', queryEmbedding: VEC.hit });
    expect(withVec.layers.episodic.items[0].match.vector_score).toBeGreaterThan(0.9);

    const u2 = user('noscore');
    seed(u2, [{ text: '我在 Northwind 做基础设施' }]);
    const noVec = await buildMemoryContext(u2, { query: 'Northwind' });
    // 只被关键词捞到 = 语义相似度「不知道」，不是 0 —— 交出 null，界面就不画
    expect(noVec.layers.episodic.items[0].match.vector_score).toBeNull();
  });

  it('不带正文全文 —— 这份投影要过 SSE 与消息 metadata', async () => {
    const u = user('excerpt');
    const long = '我在 Northwind 做基础设施，'.repeat(40);
    seed(u, [{ text: long }]);
    const ctx = await buildMemoryContext(u, { query: 'Northwind' });
    const item = ctx.layers.episodic.items[0];
    expect(item.excerpt.length).toBeLessThanOrEqual(120);
    expect(item.content_raw).toBeUndefined();
    expect(item.ref).toBe('M1');
  });
});

describe('④ N = 0 的三种成因在数据上可分（方案 §5.3）', () => {
  it('暂停记忆：trace 仍在，且 paused 为真 —— 这是唯一一种用户自己关掉的', async () => {
    const u = user('paused');
    seed(u, [{ text: '我在 Northwind 做基础设施' }]);
    store.updateSettings(u, { privacy_settings: { pause_memory: true } });
    const ctx = await buildMemoryContext(u, { query: 'Northwind' });
    expect(ctx.retrieval_trace.paused).toBe(true);
    expect(ctx.retrieval_trace.path).toBe('none');
    // 形状与正常返回一致：界面读 retrieval 不必先判空（同 C23 对 diagnostics 的纪律）
    expect(ctx.retrieval_trace.candidates).toEqual({});
  });

  it('没暂停时 paused 恒为假 —— 界面靠它区分「关掉了」与「没去找」', async () => {
    const u = user('notpaused');
    seed(u, [{ text: '我在 Northwind 做基础设施' }]);
    const ctx = await buildMemoryContext(u, { query: 'Northwind' });
    expect(ctx.retrieval_trace.paused).toBe(false);
  });

  it('三种成因两两不同：闲聊 / 暂停 / 找了没找到', async () => {
    const u = user('three');
    seed(u, [{ text: '我在 Northwind 做基础设施' }]);
    const casual = await buildMemoryContext(u, { query: '你好' });
    const missed = await buildMemoryContext(u, { query: '我的猫叫什么名字' });
    const u2 = user('three-paused');
    store.updateSettings(u2, { privacy_settings: { pause_memory: true } });
    const paused = await buildMemoryContext(u2, { query: 'Northwind' });

    // 三者 path 都是 none —— 单看 path 分不开，这正是要补 paused 与 candidates 的原因
    expect([casual, missed, paused].map(c => c.retrieval_trace.path)).toEqual(['none', 'none', 'none']);
    // 但判据两两互斥
    expect(casual.retrieval_trace.paused).toBe(false);
    expect(Object.keys(casual.retrieval_trace.candidates)).toHaveLength(0);
    expect(missed.retrieval_trace.paused).toBe(false);
    expect(Object.keys(missed.retrieval_trace.candidates).length).toBeGreaterThan(0);
    expect(paused.retrieval_trace.paused).toBe(true);
  });
});

describe('⑤ goal_cone 只在锥形检索真的跑了的时候写', () => {
  it('有在进行的目标 + 计划类意图 → goal_cone', async () => {
    const u = user('cone');
    seed(u, [{ text: '学习计划：每天读 Northwind 的调度源码', vector: VEC.hit }]);
    // 在追的事只认目标表（GOALS_FROM_ACTIONS G5）：工作记忆里的 active_goals 已退役
    const g = store.createGoal(u, { title: '读完 Northwind 调度源码' });
    store.updateGoalStatus(u, g.id, 'active');
    const ctx = await buildMemoryContext(u, {
      query: '我想制定一个学习计划，Northwind 相关的', queryEmbedding: VEC.hit,
    });
    expect(ctx.intent.type).toBe('goal_planning');
    expect(ctx.retrieval_trace.path).toBe('goal_cone');
  });

  it('同一个查询、没有在进行的目标 → 退回 hybrid，不冒认 goal_cone', async () => {
    const u = user('nocone');
    seed(u, [{ text: '学习计划：每天读 Northwind 的调度源码', vector: VEC.hit }]);
    const ctx = await buildMemoryContext(u, {
      query: '我想制定一个学习计划，Northwind 相关的', queryEmbedding: VEC.hit,
    });
    expect(ctx.retrieval_trace.path).toBe('hybrid');
  });
});

describe('⑥ 「为什么想起这条」的具体证据（NOWLEDGE R1-b）与出处落点（R1-a）', () => {
  it('关键词命中给原文里共有的那几段，不给二元组切片；整句命中给整句', () => {
    expect(keywordHitTerms('我想去冰岛看极光', '去年冬天去冰岛，没看到极光')).toEqual(['去冰岛', '极光']);
    expect(keywordHitTerms('Northwind 的 oncall', 'oncall rotation at Northwind')).toEqual(['northwind', 'oncall']);
    expect(keywordHitTerms('Northwind', '我在 Northwind 做基础设施')).toEqual(['northwind']);
    // 只有停用字重合的不算
    expect(keywordHitTerms('我的了', '我的天，了不起')).toEqual([]);
  });

  it('items 带 terms / signals / event_time / origin，且两路同时命中时 terms 不丢', async () => {
    const u = user('why');
    const ep = addEpisode(u, {
      type: 'important_info', contentRaw: '去年冬天去冰岛，没看到极光', writeOrigin: 'chat_auto',
      eventTime: { value: '2025-12', precision: 'month' },
      evidence: [{ kind: 'turn', conversation_id: 'conv_x', turn_id: 'trace_y', excerpt: '去年冬天去冰岛' }],
    });
    saveEpisodeEmbedding(u, ep.id, VEC.hit, { provider: 'test', model: getEmbeddingProvider().model, dim: 3 });
    const ctx = await buildMemoryContext(u, { query: '我想去冰岛看极光', queryEmbedding: VEC.hit });
    const item = ctx.layers.episodic.items.find((i) => i.id === ep.id);
    expect(item.match.routes.map((r) => r.source).sort()).toEqual(['bm25', 'vector']);
    expect(item.match.terms).toEqual(['去冰岛', '极光']);
    expect(Object.keys(item.match.signals).sort()).toEqual(['access', 'importance', 'recency', 'semantic']);
    expect(item.match.signals.semantic).toBe(1);
    expect(item.event_time).toMatchObject({ value: '2025-12', precision: 'month' });
    expect(item.origin).toEqual({ conversation_id: 'conv_x', turn_id: 'trace_y' });
    // 出处只带 id，原话不随投影走
    expect(JSON.stringify(item.origin)).not.toContain('冰岛');
  });

  it('没有证据、也不是导入的：origin 为 null；只走向量路的不带 terms', async () => {
    const u = user('noorigin');
    const ep = addEpisode(u, { type: 'important_info', contentRaw: '周末爬山', writeOrigin: 'manual' });
    saveEpisodeEmbedding(u, ep.id, VEC.hit, { provider: 'test', model: getEmbeddingProvider().model, dim: 3 });
    const ctx = await buildMemoryContext(u, { query: '我想去冰岛看极光', queryEmbedding: VEC.hit });
    const item = ctx.layers.episodic.items.find((i) => i.id === ep.id);
    expect(item.origin).toBeNull();
    expect(item.match.terms).toBeUndefined();
  });
});

describe('⑦ hybrid 只在 ≥2 路真捞到东西时写（R1-c）', () => {
  it('算了查询向量、但向量路零结果：是 keyword_only，不是 hybrid', async () => {
    const u = user('vec-empty');
    seed(u, [{ text: '我在 Northwind 做基础设施' }]); // 没存向量 → 向量路必为空
    const ctx = await buildMemoryContext(u, { query: 'Northwind', queryEmbedding: VEC.hit });
    expect(ctx.retrieval_trace.candidates.vector).toBe(0);
    expect(ctx.retrieval_trace.path).toBe('keyword_only');
  });

  it('只有向量路捞到：vector_only', async () => {
    const u = user('vec-only');
    seed(u, [{ text: '周末带女儿去公园野餐', vector: VEC.hit }]);
    const ctx = await buildMemoryContext(u, { query: '我想去冰岛看极光', queryEmbedding: VEC.hit });
    expect(ctx.retrieval_trace.candidates.bm25).toBe(0);
    expect(ctx.retrieval_trace.path).toBe('vector_only');
  });
});

describe('⑧ 问句里的时间（NOWLEDGE R2）', () => {
  it('「去年三月」：多一条时间路把那段时间的记忆捞进来，trace 带窗口，条目 signals.time = 1', async () => {
    const u = user('when');
    const y = new Date().getUTCFullYear() - 1;
    const march = addEpisode(u, {
      type: 'key_event', contentRaw: '在清迈参加了一周的冥想营，每天静坐八小时', writeOrigin: 'chat_auto',
      eventTime: { value: `${y}-03`, precision: 'month' },
    });
    addEpisode(u, { type: 'key_event', contentRaw: '昨天把家里的旧沙发卖了', writeOrigin: 'chat_auto' });
    const ctx = await buildMemoryContext(u, { query: '去年三月我在干嘛' });
    expect(ctx.retrieval_trace.time_window).toMatchObject({ from: `${y}-03-01`, to: `${y}-03-31`, precision: 'month' });
    expect(ctx.retrieval_trace.candidates.time).toBe(1);
    const item = ctx.layers.episodic.items[0];
    expect(item.id).toBe(march.id);
    expect(item.match.routes.map((r) => r.source)).toContain('time');
    expect(item.match.signals.time).toBe(1);
    // 喂模型的出处行：发生时间与记下时间分开
    expect(ctx.layers.episodic.text).toContain(`发生于${y}-03`);
    expect(ctx.layers.episodic.text).toMatch(/记于\d{4}-\d{2}-\d{2}/);
  });

  it('不带时间的问句：没有窗口、没有时间路，行为与此前一致', async () => {
    const u = user('nowhen');
    seed(u, [{ text: '我在 Northwind 做基础设施' }]);
    const ctx = await buildMemoryContext(u, { query: 'Northwind' });
    expect(ctx.retrieval_trace.time_window).toBeUndefined();
    expect(ctx.retrieval_trace.candidates.time).toBeUndefined();
  });
});

