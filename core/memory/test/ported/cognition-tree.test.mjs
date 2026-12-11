// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 认知树 → 个人知识树/思维树 (v3) 派生测试（离线确定性，无 LLM）。
 *
 * 验证：根/干/枝/叶/果 派生、记忆碎片仅作叶证据、Dreyfus 掌握度、skill_graph 横向关联、
 * 「自己的思考」笔记落盘与重梳保留。隔离到一次性 memory 用户。
 *
 * Run: npx vitest run test/ported/cognition-tree.test.mjs
 *
 */

import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from 'vitest';

// 语义档要调嵌入服务：换成可控的假嵌入（默认嵌不出来 → 只有 direct / lexical 两档），
// 不然本机开着 Ollama 时会真的去嵌、CI 上又嵌不出来，两边结果不一样。
const embed = vi.hoisted(() => ({ byLabel: new Map() }));
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  activeEmbeddingModel: () => 'qwen3-embedding:0.6b',
  embedQueryBatch: async (texts) => texts.map((t) => embed.byLabel.get(t) || null),
}));

import {
  addEpisode, listEpisodes, updateProfile, wipeUserMemory, saveEpisodeEmbedding, saveMindTree, getMindTree, getProfile,
} from '../../src/memory/memory-file.service.mjs';
import { buildKnowledgeTree, getKnowledgeTree, setNodeNote } from '../../src/memory/engines/cognition-tree.service.mjs';
import { _resetLabelVectorCache } from '../../src/memory/engines/skill-evidence.mjs';

beforeEach(() => { embed.byLabel.clear(); _resetLabelVectorCache(); });

const U = `ktree-test-${Date.now()}`;
afterAll(() => wipeUserMemory(U));

beforeAll(() => {
  updateProfile(U, {
    core_identity: {
      name: '小明',
      profession: '产品经理',
      values: { top_priorities: ['长期主义', '诚实'] },
      expertise: {
        domains: [{ domain: '产品', level: 'senior' }],
        skill_graph: [{ from: '需求分析', to: '用户研究', strength: 0.8 }],
      },
    },
    semantic_memory: {
      dimensions: { career: { skills: ['需求分析', 'AI产品'] } },
      failure_learnings: [{ context: '一次仓促上线', lesson: '灰度发布很重要' }],
    },
  });
  addEpisode(U, { type: 'milestone', contentRaw: '主导了一次大重构，深化了需求分析能力', source: 'text', dimensions: ['career'], impactScore: 0.8 });
  addEpisode(U, { type: 'decision', contentRaw: '决定转向平台工程方向', source: 'text', dimensions: ['career'] });
});

describe('buildKnowledgeTree v3', () => {
  it('emits a root + trunks + leaves tree with layers', async () => {
    const t = await buildKnowledgeTree(U, { useLLM: false });
    expect(t.version).toBe(3);
    expect(t.source).toBe('rules');
    expect(t.self.name).toBe('小明');
    expect(t.layers.map((l) => l.kind)).toEqual(['root', 'trunk', 'branch', 'leaf']);
    const kinds = new Set(t.nodes.map((n) => n.kind));
    expect(kinds.has('root')).toBe(true);
    expect(kinds.has('trunk')).toBe(true);
    expect(kinds.has('leaf')).toBe(true);
    // root carries principles (values / self-insight)
    const root = t.nodes.find((n) => n.id === 'root');
    expect(root.principles).toContain('长期主义');
  });

  it('derives leaves from skills (dimensions + skill_graph) and hangs them under trunks', async () => {
    const t = await buildKnowledgeTree(U, { useLLM: false });
    const leaves = t.nodes.filter((n) => n.kind === 'leaf');
    const labels = leaves.map((l) => l.label);
    expect(labels).toEqual(expect.arrayContaining(['需求分析', 'AI产品', '用户研究']));
    // dimension-derived skill lands under the career dimension trunk
    const xq = leaves.find((l) => l.label === '需求分析');
    expect(xq.parent_id).toContain('trunk');
    expect(t.links.some((l) => l.kind === 'hierarchy' && l.target === xq.id)).toBe(true);
  });

  it('attaches fragments as evidence + computes Dreyfus mastery', async () => {
    const t = await buildKnowledgeTree(U, { useLLM: false });
    const xq = t.nodes.find((n) => n.kind === 'leaf' && n.label === '需求分析');
    expect(xq.evidence_count).toBeGreaterThanOrEqual(1);   // milestone 里含「需求分析」
    expect(xq.evidence.some((e) => e.content.includes('大重构'))).toBe(true);
    expect(xq.mastery).toBeGreaterThan(0.15);
    expect(['novice', 'advanced_beginner', 'competent', 'proficient', 'expert']).toContain(xq.level);
    expect(xq.tags).toContain('career'); // 八维仅作分类标签
  });

  it('creates cross-links from skill_graph edges', async () => {
    const t = await buildKnowledgeTree(U, { useLLM: false });
    const a = 'leaf:需求分析', b = 'leaf:用户研究';
    const cross = t.links.find((l) => l.kind === 'cross' && ((l.source === a && l.target === b) || (l.source === b && l.target === a)));
    expect(cross).toBeTruthy();
  });

  it('files a skill without a dimension under its skill_graph neighbour, and drops empty domains', async () => {
    // 12-10 认知树改版：以前「用户研究」没维度 → 进「其它」；「产品」领域一片叶也挂不上 → 空心圆
    const t = await buildKnowledgeTree(U, { useLLM: false });
    const yh = t.nodes.find((n) => n.kind === 'leaf' && n.label === '用户研究');
    expect(yh.parent_id).toBe('trunk:dim:career');
    const trunkIds = t.nodes.filter((n) => n.kind === 'trunk').map((n) => n.id);
    expect(trunkIds).not.toContain('trunk:other');
    expect(trunkIds).not.toContain('trunk:dom:产品');
    expect(t.links.some((l) => l.target === 'trunk:dom:产品')).toBe(false);
  });

  it('distills fruit (mental models) from failure_learnings', async () => {
    const t = await buildKnowledgeTree(U, { useLLM: false });
    const fruits = t.nodes.filter((n) => n.kind === 'fruit').map((f) => f.label);
    expect(fruits.some((f) => f.includes('灰度'))).toBe(true);
  });

  it('persists node note + preserves it across a rebuild', async () => {
    const built = await buildKnowledgeTree(U, { useLLM: false });
    const leafId = built.nodes.find((n) => n.kind === 'leaf' && n.label === 'AI产品').id;
    const saved = await setNodeNote(U, leafId, '这是我的思考：AI 产品要以场景为先');
    expect(saved.note).toContain('场景为先');
    // cached read reflects it
    const cached = await getKnowledgeTree(U);
    expect(cached.nodes.find((n) => n.id === leafId).note).toContain('场景为先');
    // rebuild preserves note by stable id
    const rebuilt = await buildKnowledgeTree(U, { useLLM: false });
    expect(rebuilt.nodes.find((n) => n.id === leafId).note).toContain('场景为先');
  });
});

describe('getKnowledgeTree cache freshness', () => {
  const V = `ktree-fresh-${Date.now()}`;
  afterAll(() => wipeUserMemory(V));

  // 新账号第一次点开时画像是空的：曾存下一棵空树并永久返回它，空态页又没有「重梳」钮。
  it('re-derives once the profile has skills after an empty tree was cached', async () => {
    expect((await getKnowledgeTree(V)).stats.leaves).toBe(0);
    updateProfile(V, { semantic_memory: { dimensions: { career: { skills: ['需求分析'] } } } });
    const t = await getKnowledgeTree(V);
    expect(t.nodes.filter((n) => n.kind === 'leaf').map((n) => n.label)).toEqual(['需求分析']);
  });

  it('picks up skills added after a non-empty rules tree was cached, keeping notes', async () => {
    const leafId = (await getKnowledgeTree(V)).nodes.find((n) => n.kind === 'leaf').id;
    await setNodeNote(V, leafId, '先问为什么');
    updateProfile(V, { semantic_memory: { dimensions: { growth: { skills: ['写作'] } } } });
    const t = await getKnowledgeTree(V);
    expect(t.stats.leaves).toBe(2);
    expect(t.nodes.find((n) => n.id === leafId).note).toBe('先问为什么');
  });

  // 12-09 CI 偶发红：派生和随后那次画像写入落在同一毫秒，updated_at 没变，一直供旧树。把时钟钉住，必现。
  it('re-derives when the profile changed within the same millisecond', async () => {
    const Z = `ktree-samems-${Date.now()}`;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-09T08:00:00.000Z') });
    try {
      expect((await getKnowledgeTree(Z)).stats.leaves).toBe(0);
      updateProfile(Z, { semantic_memory: { dimensions: { career: { skills: ['需求分析'] } } } });
      const t = await getKnowledgeTree(Z);
      expect(t.nodes.filter((n) => n.kind === 'leaf').map((n) => n.label)).toEqual(['需求分析']);
      expect((await getKnowledgeTree(Z)).generated_at).toBe(t.generated_at);
    } finally {
      vi.useRealTimers();
      wipeUserMemory(Z);
    }
  });

  it('serves the cached tree while the profile has not changed', async () => {
    const a = await getKnowledgeTree(V);
    expect((await getKnowledgeTree(V)).generated_at).toBe(a.generated_at);
  });

  it('derives once for concurrent reads of a stale tree', async () => {
    updateProfile(V, { semantic_memory: { dimensions: { hobby: { skills: ['摄影'] } } } });
    const [a, b] = await Promise.all([getKnowledgeTree(V), getKnowledgeTree(V)]);
    expect(a).toBe(b);
  });
});

// 10-17 用户截图：「多任务推进」显示「专家 · 掌握度 93%」，证据是挑长期住处、在做 GEDO。
// 同维度的能力类碎片曾被当成该维度每个技能的证据——同维度的技能拿同一批碎片、同一个掌握度，
// 攒到 6 条（3 条在近 90 天）就一律封顶在 0.925。
describe('leaf evidence is per skill, not per dimension', () => {
  const W = `ktree-evid-${Date.now()}`;
  afterAll(() => wipeUserMemory(W));

  beforeAll(() => {
    updateProfile(W, { semantic_memory: { dimensions: { career: { skills: ['多任务推进', '产品定价', 'swimming'] } } } });
    // 事业维度里一堆与技能无关的能力类碎片——旧口径下它们是这一维每个技能的证据
    for (let i = 0; i < 8; i++) {
      addEpisode(W, { type: 'decision', contentRaw: `第 ${i + 1} 次选长期住处：先实地看过再决定`, source: 'text', dimensions: ['career'] });
    }
    addEpisode(W, { type: 'milestone', contentRaw: '这周同时推进三个任务，一个都没掉', source: 'text', dimensions: ['career'] });
    addEpisode(W, { type: 'important_info', contentRaw: '今天梳理了周报', source: 'text', dimensions: ['career'], tags: ['skill:多任务推进'] });
  });

  it('gives each skill only the fragments about it', async () => {
    const t = await buildKnowledgeTree(W);
    const leaf = (label) => t.nodes.find((n) => n.kind === 'leaf' && n.label === label);
    const multi = leaf('多任务推进');
    expect(multi.evidence_count).toBe(2);   // 换了说法的一条 + 打了 skill: 标签的一条
    expect(multi.evidence.every((e) => !e.content.includes('住处'))).toBe(true);
    const pricing = leaf('产品定价');
    expect(pricing.evidence_count).toBe(0);
    expect(pricing.mastery).toBe(0.15);
    expect(pricing.level).toBe('novice');
    expect(multi.mastery).toBeGreaterThan(pricing.mastery);
    expect(multi.mastery).toBeLessThan(0.8);  // 两条证据当不了专家
  });

  it('keeps growing past six fragments instead of capping every busy skill at one number', async () => {
    const X = `ktree-curve-${Date.now()}`;
    try {
      updateProfile(X, { semantic_memory: { dimensions: { growth: { skills: ['写作', '复盘'] } } } });
      for (let i = 0; i < 6; i++) addEpisode(X, { type: 'milestone', contentRaw: `复盘第 ${i + 1} 周`, source: 'text', dimensions: ['growth'] });
      for (let i = 0; i < 14; i++) addEpisode(X, { type: 'milestone', contentRaw: `写作第 ${i + 1} 天`, source: 'text', dimensions: ['growth'] });
      const t = await buildKnowledgeTree(X);
      const m = (label) => t.nodes.find((n) => n.kind === 'leaf' && n.label === label).mastery;
      expect(m('写作')).toBeGreaterThan(m('复盘'));
    } finally {
      wipeUserMemory(X);
    }
  });

  it('takes semantically close fragments as evidence, across languages', async () => {
    // 「swimming」与一条中文游泳记录的向量贴得近、与其余碎片都远
    const swim = addEpisode(W, { type: 'personal_trait', contentRaw: '每周二、四、六晚上游泳一小时', source: 'text', dimensions: ['health'] });
    saveEpisodeEmbedding(W, swim.id, [1, 0.1, 0, 0]);
    // 其余十条碎片给一个与 swimming 正交的向量
    for (const e of listEpisodes(W, { limit: 100 })) if (e.id !== swim.id) saveEpisodeEmbedding(W, e.id, [0, 0, 1, 0.2]);
    embed.byLabel.set('swimming', [1, 0, 0, 0]);
    const t = await buildKnowledgeTree(W);
    expect(t.evidence_mode).toBe('semantic');
    const leaf = t.nodes.find((n) => n.kind === 'leaf' && n.label === 'swimming');
    expect(leaf.evidence.map((e) => e.id)).toEqual([swim.id]);
  });

  it('falls back to direct / lexical evidence when nothing could be embedded', async () => {
    const t = await buildKnowledgeTree(W);
    expect(t.evidence_mode).toBe('lexical');
    expect(t.nodes.find((n) => n.kind === 'leaf' && n.label === 'swimming').evidence_count).toBe(0);
  });
});

describe('cached trees from the old evidence rules', () => {
  const Y = `ktree-migrate-${Date.now()}`;
  afterAll(() => wipeUserMemory(Y));

  it('re-derives an LLM-refined tree, carrying its refinement and notes over', async () => {
    updateProfile(Y, { semantic_memory: { dimensions: { career: { skills: ['需求分析'] } } } });
    addEpisode(Y, { type: 'milestone', contentRaw: '做了一次需求分析', source: 'text', dimensions: ['career'] });
    const fresh = await buildKnowledgeTree(Y);
    const trunk = fresh.nodes.find((n) => n.kind === 'trunk');
    const leaf = fresh.nodes.find((n) => n.kind === 'leaf');
    // 造一棵旧口径、提炼过的缓存：没有 evidence_v，掌握度是旧的封顶值
    const old = JSON.parse(JSON.stringify(fresh));
    delete old.evidence_v;
    delete old.evidence_mode;
    old.source = 'llm';
    old.nodes.find((n) => n.id === trunk.id).summary = '把模糊的需要变成能做的事';
    Object.assign(old.nodes.find((n) => n.id === leaf.id), { mastery: 0.93, level: 'expert', note: '先问为什么' });
    saveMindTree(Y, old);

    const t = await getKnowledgeTree(Y);
    expect(t.evidence_v).toBeDefined();
    expect(t.source).toBe('llm');
    expect(t.nodes.find((n) => n.id === trunk.id).summary).toBe('把模糊的需要变成能做的事');
    const l = t.nodes.find((n) => n.id === leaf.id);
    expect(l.mastery).toBe(fresh.nodes.find((n) => n.id === leaf.id).mastery);
    expect(l.note).toBe('先问为什么');
    expect(getMindTree(Y).evidence_v).toBe(t.evidence_v);
  });

  it('retries the semantic tier half an hour after a lexical-only derivation', async () => {
    const cached = await getKnowledgeTree(Y);
    const backdated = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    saveMindTree(Y, { ...cached, evidence_mode: 'lexical', generated_at: backdated });
    // 比回拨的那个时间，不比 cached：上一条刚派生的树和这次重派生可能落在同一毫秒（12-09 CI 偶发红）。
    expect((await getKnowledgeTree(Y)).generated_at).not.toBe(backdated);
    // 刚派生过的 lexical 树不急着重试
    const again = await getKnowledgeTree(Y);
    expect((await getKnowledgeTree(Y)).generated_at).toBe(again.generated_at);
    expect(getProfile(Y).updated_at).toBe(again.profile_at);
  });
});
