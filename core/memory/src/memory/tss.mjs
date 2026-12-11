// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Temporal Salience Score (TSS)
 *
 * Replaces simple recency decay with a composite score:
 *   TSS = α · sem_sim + β · recency_decay(t) + γ · importance + δ · access_freq
 *
 * Weights (α, β, γ, δ) shift by intent type to prioritize different
 * signal dimensions per retrieval scenario.
 */

import { TSS_WEIGHTS } from './types.mjs';
import { episodeSpan } from './time-intent.mjs';
import { salienceRankWeight } from './tiering.mjs';

// ── Recency decay half-life in days per intent ────────────────────
const HALF_LIFE_DAYS = {
  default: 30,
  goal_planning: 60,
  task_check: 7,
  reflection: 90,
  emotional: 14,
  casual: 30,
};

/**
 * Compute Temporal Salience Score for a single episode.
 *
 * @param {object} episode - Episode object with created_at, impact_score, usage_count
 * @param {object} params
 * @param {number} params.semanticSimilarity - Cosine similarity (0-1) between query and episode
 * @param {string} [params.intentType='default'] - Intent type for weight selection
 * @param {number} [params.maxUsageCount=1] - Max usage_count across candidate set (for normalization)
 * @param {Date}   [params.now] - Current time (for testing)
 * @returns {{ score: number, components: object }}
 */
export function computeTSS(episode, params = {}) {
  const {
    semanticSimilarity = 0,
    intentType = 'default',
    maxUsageCount = 1,
    now = new Date(),
    timeFit = null,
  } = params;

  const weights = TSS_WEIGHTS[intentType] || TSS_WEIGHTS.default;
  const halfLife = HALF_LIFE_DAYS[intentType] || HALF_LIFE_DAYS.default;

  // α · semantic_similarity
  const semSim = Math.max(0, Math.min(1, semanticSimilarity));

  // β · recency_decay(t) — exponential decay with configurable half-life
  // 「多新」按**事情发生**算，没标发生时间的才按记下那天（NOWLEDGE R2-b）：此前一律按 created_at，
  // 于是一批刚导入 / 刚说起的旧事（十年前的西藏、三年前的第一份工作）因为「两天前记下」而压过
  // 一个月前真正发生的事，霸占每一个任务类问句的前五（探针 ctl_4 实测）。
  const span = episodeSpan(episode);
  const ageRef = span?.basis === 'event' ? new Date(Math.min(span.to + 86399999, now.getTime()))
    : (episode.created_at ? new Date(episode.created_at) : now);
  const ageDays = Math.max(0, (now.getTime() - ageRef.getTime()) / (1000 * 60 * 60 * 24));
  const recencyDecay = Math.exp(-0.693 * ageDays / halfLife);
  // 问句里带了时间（「去年三月」，time-intent.mjs）：β 这一项量的不再是「记下得多新」，而是「发生时间
  // 离问的那段有多近」（timeFit 0–1）——否则越早的事越被压，问旧事永远捞不到旧事（NOWLEDGE R2-b）。
  const timeTerm = typeof timeFit === 'number' ? Math.max(0, Math.min(1, timeFit)) : null;
  const betaTerm = timeTerm ?? recencyDecay;

  // γ · importance_score — LLM-rated significance (1-5 → normalized 0-1)
  const rawImpact = episode.impact_score ?? 0.5;
  const importance = typeof rawImpact === 'number'
    ? Math.max(0, Math.min(1, rawImpact))
    : 0.5;

  // δ · access_freq_norm — normalized retrieval count with compounding bonus
  const usageCount = episode.usage_count || 0;
  const normalizedMax = Math.max(1, maxUsageCount);
  const accessFreq = Math.min(1, usageCount / normalizedMax);

  // Composite score
  const score =
    weights.alpha * semSim +
    weights.beta * betaTerm +
    weights.gamma * importance +
    weights.delta * accessFreq;

  const r3 = (x) => Math.round(x * 1000) / 1000;
  return {
    score: Math.round(score * 10000) / 10000,
    // 未加权的四项（0–1）：「为什么想起这条」读的是它——加权值随意图配比变，摆出来说明不了这条本身（NOWLEDGE R1-b）
    raw: {
      semantic: r3(semSim), recency: r3(recencyDecay), importance: r3(importance), access: r3(accessFreq),
      ...(timeTerm !== null ? { time: r3(timeTerm) } : {}),
    },
    components: {
      semantic: Math.round(weights.alpha * semSim * 10000) / 10000,
      recency: Math.round(weights.beta * betaTerm * 10000) / 10000,
      importance: Math.round(weights.gamma * importance * 10000) / 10000,
      access: Math.round(weights.delta * accessFreq * 10000) / 10000,
    },
  };
}

/**
 * Rank a list of episodes by TSS.
 *
 * @param {object[]} episodes - Array of episode objects
 * @param {object} params
 * @param {number[]} [params.similarities] - Per-episode cosine similarities (same order)
 * @param {string}  [params.intentType]
 * @param {number}  [params.limit]
 * @returns {object[]} Episodes sorted by TSS desc, with tss field added
 */
export function rankByTSS(episodes, params = {}) {
  const {
    similarities = [],
    timeFits = null,
    intentType = 'default',
    limit = episodes.length,
  } = params;

  const maxUsageCount = Math.max(1, ...episodes.map(ep => ep.usage_count || 0));
  // 「现在」可由调用方给（回放历史数据、AML 这类 Search 里没有提问时刻的场景用「该用户最新一条记忆的时间」当锚）；
  // 不给就是此刻，与此前逐字相同
  const now = params.now instanceof Date && Number.isFinite(params.now.getTime()) ? params.now : new Date();
  // 分级存储读侧（§4.4，MEMORY_RANK_SALIENCE_W，缺省 0）：显著度当一个小加项——它已经折进了重要度、置信、
  // 权威、耐久、具体性与被引用次数。0 时这一行不改任何分数。
  const salienceW = salienceRankWeight();

  const scored = episodes.map((ep, i) => {
    const { score, components, raw } = computeTSS(ep, {
      semanticSimilarity: similarities[i] || 0,
      timeFit: Array.isArray(timeFits) ? (timeFits[i] ?? 0) : null,
      intentType,
      maxUsageCount,
      now,
    });
    const tss = salienceW > 0 && typeof ep.salience === 'number' ? score + salienceW * ep.salience : score;
    return { ...ep, tss, tss_components: components, tss_raw: raw };
  });

  scored.sort((a, b) => b.tss - a.tss);
  return scored.slice(0, limit);
}

/**
 * Goal-Scoped Cone Search
 *
 * When user is deep in a specific goal, search narrows progressively:
 *   r1 — Goal cluster: episodes tagged with the active goal
 *   r2 — Skill adjacency: episodes matching required skill domains
 *   r3 — Global fallback: full semantic search if r1+r2 < k
 *
 * @param {object[]} episodes - All candidate episodes
 * @param {object} activeGoal - The active goal object { id, title, phase }
 * @param {object} params
 * @param {number} [params.k=5] - Target number of results
 * @param {number[]} [params.similarities] - Per-episode similarities
 * @param {string[]} [params.skillDomains] - User's expertise domains
 * @param {string}  [params.intentType]
 * @returns {object[]}
 */
export function coneSearch(episodes, activeGoal, params = {}) {
  const {
    k = 5,
    similarities = [],
    timeFits = null,
    skillDomains = [],
    intentType = 'goal_planning',
  } = params;
  // 时间贴合度与 similarities 同序（R2）：子集按下标各取一份
  const fitsAt = (idx) => (Array.isArray(timeFits) ? idx.map(i => timeFits[i] ?? 0) : null);

  if (!activeGoal || episodes.length === 0) {
    return rankByTSS(episodes, { similarities, timeFits, intentType, limit: k });
  }

  const goalTitle = (activeGoal.title || '').toLowerCase();
  const goalTags = [activeGoal.id, goalTitle.slice(0, 10)].filter(Boolean);

  // r1 — Goal cluster
  const r1Indices = [];
  const r1Episodes = [];
  episodes.forEach((ep, i) => {
    const tags = (ep.tags || []).map(t => t.toLowerCase());
    const content = (ep.content_raw || '').toLowerCase();
    const isGoalRelated =
      tags.some(t => goalTags.some(gt => t.includes(gt))) ||
      content.includes(goalTitle.slice(0, 8));
    if (isGoalRelated) {
      r1Indices.push(i);
      r1Episodes.push(ep);
    }
  });

  const r1Sims = r1Indices.map(i => similarities[i] || 0);
  const r1Ranked = rankByTSS(r1Episodes, { similarities: r1Sims, timeFits: fitsAt(r1Indices), intentType, limit: k });

  if (r1Ranked.length >= k) return r1Ranked;

  // r2 — Skill adjacency
  const r1Ids = new Set(r1Episodes.map(ep => ep.id));
  const r2Indices = [];
  const r2Episodes = [];
  episodes.forEach((ep, i) => {
    if (r1Ids.has(ep.id)) return;
    const tags = (ep.tags || []).map(t => t.toLowerCase());
    const content = (ep.content_raw || '').toLowerCase();
    const isSkillRelated = skillDomains.some(domain =>
      tags.some(t => t.includes(domain.toLowerCase())) ||
      content.includes(domain.toLowerCase())
    );
    if (isSkillRelated) {
      r2Indices.push(i);
      r2Episodes.push(ep);
    }
  });

  const r2Sims = r2Indices.map(i => similarities[i] || 0);
  const r2Ranked = rankByTSS(r2Episodes, { similarities: r2Sims, timeFits: fitsAt(r2Indices), intentType, limit: k - r1Ranked.length });
  const combined = [...r1Ranked, ...r2Ranked];

  if (combined.length >= k) return combined.slice(0, k);

  // r3 — Global fallback
  const usedIds = new Set(combined.map(ep => ep.id));
  const remaining = episodes.filter(ep => !usedIds.has(ep.id));
  const remIdx = [];
  episodes.forEach((ep, i) => { if (!usedIds.has(ep.id)) remIdx.push(i); });
  const remSims = remIdx.map(i => similarities[i] || 0);
  const r3Ranked = rankByTSS(remaining, { similarities: remSims, timeFits: fitsAt(remIdx), intentType, limit: k - combined.length });

  return [...combined, ...r3Ranked].slice(0, k);
}

export default {
  computeTSS,
  rankByTSS,
  coneSearch,
};
