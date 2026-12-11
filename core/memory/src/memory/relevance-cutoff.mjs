// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 相关度截断：检索名单不再一律装满 limit，
 * 和问句不沾边的尾巴砍掉，宁少勿错。
 *
 * 为什么要砍：向量路永远捞得满（topK 没有下限），融合之后 limit 要几条就给几条——limit 100 时第 30 名往后
 * 多半是不相关的近邻，进了答题上下文就是编答案的素材；对话里 search_memory 给 5 条，后 3 条常常也只是「沾点边」。
 *
 * 规则只看余弦（vector_score），两条都过才留：
 *   · 绝对下限：低于它就算不相关。**下限跟嵌入模型走**——qwen3-embedding 的相关条目多在 0.6–0.9、
 *     不相关的 0.1–0.3；bge-m3 整体高一截，同一个下限在它上面几乎不砍（dev-1022b 快照上逐条比过）；
 *   · 相对下限：低于本批最高余弦的 rel 倍就砍——问句本来就泛的时候，绝对下限挡不住一长串中等分。
 * 第一名也过不了绝对下限时，整批不给（弃答的前提：没有相关的就别硬塞）。
 *
 * 不砍的：没有余弦的条目（只被关键词路捞到、刚写入还没向量，或嵌入服务不在）——那是「不知道」不是「不相关」；
 * 调用方指定的豁免（问句整句是它的子串）。整批都没有余弦时原样返回。
 *
 * 依据（evals/memory-bench/reports/dev-1022b 的最后复测，检索结果离线重放，qwen3、limit 100、完整层）：
 * LongMemEval 50 题证据一条不丢、平均返回 100 → 18 条、前 5 名命中 95.2% → 97.6%；
 * LoCoMo 200 题前 100 名命中 99.5% → 98.5%、前 5 名 73.2% → 78.8%、平均返回 49 条；无证据题（应弃答）返回 100 → 14 / 60 条。
 * 中文（本机 qwen3，8 条记忆 × 11 问）：有答案的 8 问正主余弦 0.43–0.77、全部留下；没答案的 3 问有 2 问整批不给。
 * **10-27 起缺省开**（`MEMORY_RELEVANCE_CUTOFF=off` 关回去）。答题层面复测（evals/memory-bench/reports/b1b2-1027，同一份快照只换读侧，
 * Sonnet 答题、原裁判）：LME 完整层 48→49 / 50（+1 −0），每题答题输入 9.6k→3.2k token；LoCoMo 完整层 J 70→72 / 78（+2 −0）；
 * 出厂上下文与碎片层在小条数下证据一条不丢。
 */
import { activeEmbeddingModel } from './embedding.mjs';

/** 按嵌入模型的绝对下限。没列的模型不设绝对下限，只按相对下限砍。 */
const MODEL_FLOORS = [
  [/qwen3-embedding/i, 0.3],
  [/bge-m3/i, 0.45],
];
const DEFAULT_REL = 0.6;

const envOff = (v) => ['off', '0', 'false', 'no'].includes(String(v ?? '').trim().toLowerCase());

function envNumber(env, name) {
  const raw = String(env[name] ?? '').trim();
  const n = raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 当前嵌入模型名；读不到（嵌入没配、测试替身没给这个导出）就当不认识。 */
export function currentEmbeddingModel() {
  try { return activeEmbeddingModel(); } catch { return null; }
}

/** 开关开没开（缺省开，`off` 关；只看 env，不读模型——关着时整段跳过，连模型名都不碰）。 */
export function relevanceOn(env = process.env) {
  return !envOff(env.MEMORY_RELEVANCE_CUTOFF);
}

/** 某个嵌入模型的缺省绝对下限；认不出的模型给 0（不设）。 */
export function modelSimFloor(model) {
  const m = String(model || '');
  for (const [re, floor] of MODEL_FLOORS) if (re.test(m)) return floor;
  return 0;
}

/**
 * @param {object} [env]
 * @param {string|null} [model] 嵌入模型名，缺省取当前生效的
 * @returns {{ on: boolean, floor: number, rel: number }}
 */
export function relevanceConfig(env = process.env, model = undefined) {
  const m = model === undefined ? currentEmbeddingModel() : model;
  return {
    on: relevanceOn(env),
    floor: envNumber(env, 'MEMORY_RELEVANCE_SIM_FLOOR') ?? modelSimFloor(m),
    rel: Math.min(1, envNumber(env, 'MEMORY_RELEVANCE_REL') ?? DEFAULT_REL),
  };
}

/**
 * 砍掉不相关的尾巴，保持原有次序。
 * @template T
 * @param {T[]} list 已排好序的候选（条目上可能有 vector_score）
 * @param {object} [opts]
 * @param {{ floor: number, rel: number }} [opts.cfg] 缺省 relevanceConfig()
 * @param {(item: T) => boolean} [opts.exempt] 豁免谓词（如整句命中）
 * @returns {T[]}
 */
export function relevanceCutoff(list, { cfg = relevanceConfig(), exempt = null } = {}) {
  if (!Array.isArray(list) || !list.length) return list;
  const simOf = (it) => (typeof it?.vector_score === 'number' && Number.isFinite(it.vector_score) ? it.vector_score : null);
  const sims = list.map(simOf).filter((v) => v !== null);
  if (!sims.length) return list;
  const top = Math.max(...sims);
  const bar = Math.max(cfg.floor || 0, (cfg.rel || 0) * top);
  return list.filter((it) => {
    const s = simOf(it);
    if (s === null) return true;
    if (exempt && exempt(it)) return true;
    return s >= bar;
  });
}
