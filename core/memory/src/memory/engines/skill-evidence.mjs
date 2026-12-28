// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 认知树叶子的证据：哪几条记忆在说「这项技能」。
 *
 * ## 为什么不再按维度认证据（10-17）
 *
 * 初版叶子拿证据靠两条：技能名原样出现在正文里，或「碎片与技能同维度、且是能力类碎片」。
 * 技能名是整合模型起的（「多任务推进」「product strategy」），几乎从不原样出现在正文里——
 * 技能名是英文、记忆是中文时更是一条都对不上——于是证据实际全靠第二条，而第二条给同一维度下
 * 的**每个技能同一批碎片**。一个维度里攒到 6 条能力类碎片、其中 3 条在近 90 天，这个维度的
 * 每个技能就都是 0.15 + 0.5 + 0.2 + 0.15×0.5 = 0.925：一律「专家 · 掌握度 93%」，点开的证据
 * 还与这项技能无关（用户截图：「多任务推进」的证据是挑长期住处、在做 GEDO）。
 *
 * ## 现在按三档认（同一条碎片取最强的一档）
 *
 *   direct   `skill:<技能>` 标签，或技能名原样出现在正文里                    权重 1
 *   lexical  技能名切出的词（至少两个）在正文里全部出现——换了语序 / 词形         权重 0.8
 *   semantic 技能名与碎片的向量足够近，且明显近于这个技能与其余碎片的平均水平    权重 0.5–1
 *
 * 「只是同一维度」不再算证据：一条记忆不会因为和技能同属「事业」就证明你会这项技能。
 */

import { getMemoryStore } from '../store/index.mjs';
import { activeEmbeddingModel, embedQueryBatch } from '../embedding.mjs';

const norm = (s) => String(s || '').trim().toLowerCase();

export const WEIGHT_DIRECT = 1;
export const WEIGHT_LEXICAL = 0.8;

// ── 语义档的阈值 ────────────────────────────────────────────────────────────
// 按 qwen3-embedding:0.6b（生产与本机的默认嵌入模型）实测标定（10-17，本机四个账号、中英混排）：
// 相关碎片多在 0.44–0.70，无关碎片多在 0.36 以下；0.38–0.40 对错参半（「家庭沟通 ↔ 每周和父母视频」
// 对，「公司财务管理 ↔ 产品经理」错），宁缺毋滥，FLOOR 取 0.40。只看绝对分不够：一项技能根本没有
// 对应记忆时，第一名照样能到 0.36 上下；只看相对分（z）也不够：那个第一名的 z 也有 2 左右。
// 所以两条都要过——分数 ≥ FLOOR，且（分数 ≥ STRONG 或 z ≥ Z_MIN）。
// 别的嵌入模型分数刻度不同、没标定过：**不走语义档**（只剩 direct / lexical），不拿这组数去猜。
const SEMANTIC_MODELS = /^qwen3-embedding/i;
export const SEM_FLOOR = 0.4;
export const SEM_STRONG = 0.5;
export const SEM_Z_MIN = 1.8;
/** 分数到这里语义证据记满权重 1；在 FLOOR 上记 0.5，中间线性。 */
const SEM_FULL = 0.6;
/** 碎片太少时均值 / 标准差不稳，只认 STRONG 那一条。 */
const SEM_MIN_POPULATION = 8;
/** 每项技能最多收几条语义证据——同一件事被记了五遍，不该把一项技能顶成专家。 */
const SEM_MAX_HITS = 12;
/** 嵌入调用的总预算；超时这一轮退回 direct / lexical，过一阵再补（cognition-tree isStale）。 */
const SEM_BUDGET_MS = 10_000;

/** 当前嵌入模型是否标定过语义档。 */
export function semanticCapable() {
  return SEMANTIC_MODELS.test(activeEmbeddingModel() || '');
}

// ── direct / lexical ───────────────────────────────────────────────────────

const SEG = typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
const CJK = /[぀-ヿ㐀-鿿]/;
const LATIN_STOP = new Set(['and', 'the', 'for', 'with', 'from', 'into', 'of', 'to', 'in', 'on', 'or', 'my', 'your', 'our']);
/** 只去掉最常见的英文词尾，让 run / running、system / systems 对得上；去完不足 3 个字母就不去。 */
const stem = (w) => {
  const s = w.replace(/(?:ing|ed|es|s)$/, '');
  return s.length >= 3 ? s : w;
};

/** 技能名 → 词：中日文按词典切、只留 ≥2 字的词；拉丁文按词、去停用词与词尾。 */
export function labelTerms(label) {
  const src = norm(label);
  if (!src) return [];
  const out = new Set();
  const words = SEG
    ? [...SEG.segment(src)].filter((s) => s.isWordLike).map((s) => s.segment)
    : src.split(/[^\p{L}\p{N}]+/u);
  for (const w of words) {
    if (!w) continue;
    if (CJK.test(w)) { if (w.length >= 2) out.add(w); continue; }
    if (w.length >= 3 && !LATIN_STOP.has(w)) out.add(`~${stem(w)}`);
  }
  return [...out];
}

/** 预处理一批碎片，供逐项技能匹配复用（每条只切一次）。 */
export function indexEpisodes(episodes) {
  return (episodes || []).map((ep) => {
    const low = norm(ep.content_raw);
    return {
      ep,
      low,
      words: new Set((low.match(/[a-z0-9]+/g) || []).map((w) => `~${stem(w)}`)),
      skillTags: new Set((ep.tags || [])
        .map((t) => norm(t))
        .filter((t) => t.startsWith('skill:'))
        .map((t) => t.slice('skill:'.length).trim())),
    };
  });
}

/** 这条碎片在 direct / lexical 两档里的权重（0 = 都不算）。 */
function textualWeight(key, terms, x) {
  if (x.skillTags.has(key)) return WEIGHT_DIRECT;
  if (key.length >= 2 && x.low.includes(key)) return WEIGHT_DIRECT;
  if (terms.length >= 2 && terms.every((t) => (t.startsWith('~') ? x.words.has(t) : x.low.includes(t)))) {
    return WEIGHT_LEXICAL;
  }
  return 0;
}

/** 语义分 → 权重：FLOOR 处 0.5，SEM_FULL 及以上 1。 */
export function semanticWeight(score) {
  const t = Math.max(0, Math.min(1, (score - SEM_FLOOR) / (SEM_FULL - SEM_FLOOR)));
  return 0.5 + 0.5 * t;
}

/**
 * 一项技能的证据。
 * @param {string} label
 * @param {ReturnType<typeof indexEpisodes>} indexed
 * @param {Map<string, number>|null} [semanticScores] 已过阈值的语义命中：episodeId → 分数
 * @returns {Array<{ ep: object, weight: number }>} 未排序
 */
export function matchSkillEvidence(label, indexed, semanticScores = null) {
  const key = norm(label);
  if (!key) return [];
  const terms = labelTerms(label);
  const out = [];
  for (const x of indexed) {
    let w = textualWeight(key, terms, x);
    const s = semanticScores?.get(x.ep.id);
    if (s != null) w = Math.max(w, semanticWeight(s));
    if (w > 0) out.push({ ep: x.ep, weight: w });
  }
  return out;
}

// ── semantic ───────────────────────────────────────────────────────────────

/**
 * 从一项技能对全部碎片的相似度里挑出证据（纯函数，便于单测）。
 * @param {Array<{ id: string, vector_score: number }>} scored 该技能对用户碎片的相似度
 * @returns {Map<string, number>} episodeId → 分数
 */
export function pickSemanticHits(scored) {
  const out = new Map();
  const xs = (scored || []).filter((r) => r && typeof r.vector_score === 'number');
  if (!xs.length) return out;
  const n = xs.length;
  const mean = xs.reduce((s, r) => s + r.vector_score, 0) / n;
  const sd = Math.sqrt(xs.reduce((s, r) => s + (r.vector_score - mean) ** 2, 0) / n);
  const stable = n >= SEM_MIN_POPULATION && sd > 0;
  const ranked = [...xs].sort((a, b) => b.vector_score - a.vector_score);
  for (const r of ranked) {
    if (out.size >= SEM_MAX_HITS) break;
    const s = r.vector_score;
    if (s < SEM_FLOOR) break;
    const z = stable ? (s - mean) / sd : 0;
    if (s >= SEM_STRONG || (stable && z >= SEM_Z_MIN)) out.set(r.id, s);
  }
  return out;
}

// 技能名的向量按「模型 + 名字」缓存在进程里：技能名很少变，重派生时只需嵌新冒出来的那几个。
// 名字跨用户也常重复（running / 写作）。上限防内存无界（1024 维 × 2000 ≈ 16 MB）。
const LABEL_VEC_CACHE_MAX = 2000;
const _labelVecs = new Map();

async function labelVectors(model, labels, owner = null) {
  const keyOf = (l) => `${model}\n${l}`;
  const missing = labels.filter((l) => !_labelVecs.has(keyOf(l)));
  if (missing.length) {
    const vecs = await embedQueryBatch(missing, { owner });   // 成本记在这一轮替谁算的那个人名下（缓存跨用户：先遇到的人付）
    missing.forEach((l, i) => { if (vecs[i]) _labelVecs.set(keyOf(l), vecs[i]); });
    while (_labelVecs.size > LABEL_VEC_CACHE_MAX) _labelVecs.delete(_labelVecs.keys().next().value);
  }
  return labels.map((l) => _labelVecs.get(keyOf(l)) || null);
}

/** 测试用：清空技能名向量缓存。 */
export function _resetLabelVectorCache() { _labelVecs.clear(); }

function withBudget(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * 每项技能的语义证据。
 * 嵌入模型没标定过、嵌入服务不可用或超出预算 → 返回 null（调用方按「这一轮没有语义档」处理）。
 * @param {string} userId
 * @param {string[]} labels 技能名（原样）
 * @param {{ population?: number, budgetMs?: number }} [opts] population = 用户碎片数（取多少条来算分布）
 * @returns {Promise<Map<string, Map<string, number>>|null>} norm(技能名) → (episodeId → 分数)
 */
export async function semanticSkillHits(userId, labels, { population = 1000, budgetMs = SEM_BUDGET_MS } = {}) {
  const model = activeEmbeddingModel();
  if (!SEMANTIC_MODELS.test(model || '')) return null;
  const uniq = [...new Map((labels || []).filter((l) => norm(l)).map((l) => [norm(l), l])).values()];
  if (!uniq.length) return new Map();

  const run = async () => {
    const vecs = await labelVectors(model, uniq, userId);
    if (!vecs.some(Boolean)) return null;   // 嵌入服务没起来：一个都没嵌出来
    const store = getMemoryStore();
    const topK = Math.max(50, population);
    const out = new Map();
    for (let i = 0; i < uniq.length; i++) {
      if (!vecs[i]) continue;
      const scored = await store.searchEpisodesByVector(userId, vecs[i], { topK });
      out.set(norm(uniq[i]), pickSemanticHits(scored));
    }
    return out;
  };
  try {
    return await withBudget(run(), budgetMs);
  } catch {
    return null;
  }
}
