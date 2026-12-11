// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 融合排序校准（MEMPALACE_COMPARISON_2026-10 §4 第 2 条 a，recall.mjs rankCalibration / routeWeights）。
 *
 * 诊断（评测分支上 any@10 36.7%、MRR 0.13，证据原文多在第 10–30 名）：
 *   · 最终名次只由 TSS 定，RRF 只决定谁进候选；TSS 的重要度 γ 只有碎片有（自动收下 0.75–0.9），
 *     原文按 0.5 算——同样相关时，无关会话的高重要度碎片压过证据原文；
 *   · 「整串命中保底」不检查整串命中，会把关键词碎片前置（limit/3 条）。
 * 校准档（MEMORY_RANK_CALIBRATION，10-22 起**缺省开**，=off 关）：各类中性先验、TSS 与 RRF 分混合。
 * 保底此前在校准档只收整句命中（STRICT_EXACT）；10-22 起两档同一规则（整句命中或没有向量才前置，见 recall-keyword-backfill）。
 * 这里只钉「机制按说的那样动」，**不对着任何基准调参**。
 *
 * Run: npx vitest run test/ported/recall-ranking-calibration.test.mjs
 *
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

const Q = [1, 0, 0];
vi.mock('../../src/memory/embedding.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    embedQuery: async () => Q,
    // 原文：带 zebra 的那一轮与查询余弦 0.6，其余正交
    embedTextBatch: async (texts) => texts.map((t) => (/zebra/i.test(t) ? [0.6, 0.8, 0] : [0, 0, 1])),
    embeddingMeta: () => ({ provider: 'fake', model: null, dim: 3, created_at: new Date().toISOString(), source_hash: null }),
    embedEpisode: async () => false,
  };
});

const { recallEpisodes, routeWeights, rankCalibration, RAW_USER_WEIGHT, RAW_ASSISTANT_WEIGHT, RECORDS_WEIGHT } = await import('../../src/memory/recall.mjs');
const { ingestTurnRaw } = await import('../../src/memory/raw-layer.mjs');
const { addEpisode, saveEpisodeEmbeddingsBatch, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const created = [];
const uid = (s) => { const u = `rankcal-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`; created.push(u); return u; };
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => { for (const u of created) wipeUserMemory(u); });

describe('配置：缺省与此前逐一相同', () => {
  it('路由权重缺省值 = 原来写死的那几个；env 可改', () => {
    // time：第 4 条的时间路（只在 MEMORY_TIME_PROXIMITY 开着时有这一路）
    expect(routeWeights({})).toEqual({ episodeVector: 1.0, episodeKeyword: 0.8, rawUser: RAW_USER_WEIGHT, rawAssistant: RAW_ASSISTANT_WEIGHT, records: RECORDS_WEIGHT, time: 0.7 });
    expect(routeWeights({ MEMORY_RRF_W_RAW_USER: '1.0', MEMORY_RRF_W_RECORDS: 'oops' })).toMatchObject({ rawUser: 1.0, records: RECORDS_WEIGHT });
  });
  it('校准档缺省开（=off 关）；两项缺省都在、可单关', () => {
    expect(rankCalibration({})).toEqual({ on: true, neutralPriors: true, blend: 0.5 });
    expect(rankCalibration({ MEMORY_RANK_CALIBRATION: 'off' }).on).toBe(false);
    expect(rankCalibration({ MEMORY_RANK_CALIBRATION: 'on', MEMORY_RANK_NEUTRAL_PRIORS: 'off', MEMORY_RANK_RRF_BLEND: '0' }))
      .toEqual({ on: true, neutralPriors: false, blend: 0 });
  });
});

describe('机制', () => {
  async function seedEvidenceVsDistractor() {
    const U = uid('ev');
    // 证据：一问一答，关键词与向量两路都找得到（余弦 0.6）
    await ingestTurnRaw(U, { conversationId: 'c-evidence', turnId: 't-ev', userText: 'I bought a zebra print coat yesterday', assistantText: 'Nice find.' });
    // 干扰：另一段会话的碎片，自动收下的高重要度（0.9），只被向量路找到，余弦同样 0.6
    const d = addEpisode(U, { type: 'important_info', source: 'auto_extract', contentRaw: 'my usual outerwear brand is Arcteryx', impactScore: 0.9 });
    saveEpisodeEmbeddingsBatch(U, [{ episodeId: d.id, vector: [0.6, 0.8, 0] }]);
    return { U, distractor: d };
  }

  it('关掉校准：重要度先验让无关会话的碎片压过证据原文（这正是要修的）', async () => {
    vi.stubEnv('MEMORY_RANK_CALIBRATION', 'off');
    const { U, distractor } = await seedEvidenceVsDistractor();
    const res = await recallEpisodes(U, 'zebra coat', { limit: 2 });
    expect(res[0].id).toBe(distractor.id);
  });

  it('校准档：中性先验 + 混入 RRF 分 → 两路都找到的证据排第一，带 rank_score', async () => {
    const { U, distractor } = await seedEvidenceVsDistractor();
    vi.stubEnv('MEMORY_RANK_CALIBRATION', 'on');
    const res = await recallEpisodes(U, 'zebra coat', { limit: 2 });
    expect(res[0].kind).toBe('raw');
    expect(res[0].conversation_id).toBe('c-evidence');
    expect(res[1].id).toBe(distractor.id);
    expect(typeof res[0].rank_score).toBe('number');
    // 输出保留原对象：中性先验只在打分时用
    expect(res[1].impact_score).toBe(0.9);
  });

  it('保底：两档同一规则——没有向量的关键词命中前置，有向量的弱命中不前置', async () => {
    const U = uid('exact');
    const near = [];
    for (let i = 0; i < 4; i++) near.push(addEpisode(U, { type: 'important_info', source: 'text', contentRaw: `travel log ${i}` }));
    const kwWeak = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'the zebra print on my old bag' });   // 有向量、余弦 0
    saveEpisodeEmbeddingsBatch(U, [...near.map((ep) => ({ episodeId: ep.id, vector: [0.99, 0.14, 0] })), { episodeId: kwWeak.id, vector: [0, 0, 1] }]);
    const kwOnly = addEpisode(U, { type: 'important_info', source: 'text', contentRaw: 'the zebra in the zoo' });   // 没有向量、不含整句 "zebra crossing"
    for (const mode of ['off', 'on']) {
      vi.stubEnv('MEMORY_RANK_CALIBRATION', mode);
      const res = await recallEpisodes(U, 'zebra crossing', { routes: ['episodes'], limit: 3 });
      expect(res[0].id).toBe(kwOnly.id);
      expect(res.map((e) => e.id)).not.toContain(kwWeak.id);
    }
  });
});
