// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Intent Classifier — Retrieval Gate
 *
 * Classifies each incoming message into one of five intent types
 * to determine the optimal retrieval strategy, avoiding unnecessary
 * deep retrieval on casual messages.
 *
 * Intent types and their retrieval actions:
 *   goal_planning  → Full memory scan: L2 goals + L4 vector query
 *   task_check     → Episodic only: L2 active goals + L4 recent
 *   reflection     → Full scan + L3 summaries + L4 history
 *   emotional      → L1 preferences + L2 emotional history
 *   casual         → Skip deep retrieval — L1 only for persona tone
 */

import { INTENT_TYPES, TSS_WEIGHTS } from './types.mjs';

// ── Keyword patterns for rule-based classification ────────────────

const INTENT_PATTERNS = {
  goal_planning: {
    keywords: [
      '计划', '目标', '想要', '打算', '准备', '规划', '实现',
      '怎么做', '如何', '方案', '策略', '步骤', '行动',
      'plan', 'goal', 'want to', 'how to', 'strategy', 'launch',
      '帮我', '制定', '开始', '挑战',
      '計画', '目標', 'やりたい', '予定', 'どうすれば', '方法', '手伝って', '始めたい', '挑戦',
    ],
    weight: 1.0,
  },
  task_check: {
    keywords: [
      '完成了', '进展', '进度', '做完', '还差', '剩余',
      '上次', '做到哪', '检查', '跟进', '状态',
      'done', 'finish', 'progress', 'status', 'check', 'left', 'last time',
      '有没有', '是不是', '什么时候',
      '進捗', '終わった', '完了', '残り', '前回', 'この前', '状況', '確認', 'いつ',
    ],
    weight: 1.0,
  },
  reflection: {
    keywords: [
      '回顾', '复盘', '反思', '成长', '学到', '经验', '教训',
      '变化', '改变', '总结', '这段时间', '最近',
      'reflect', 'review', 'learn', 'grow', 'change', 'journey', 'lately', 'recently',
      '过去', '之前', '曾经', '回想',
      '振り返', '反省', '成長', '学んだ', '最近', 'これまで', '以前', '変化',
    ],
    weight: 1.0,
  },
  emotional: {
    keywords: [
      '焦虑', '压力', '开心', '难过', '烦', '累', '担心',
      '害怕', '兴奋', '沮丧', '迷茫', '感觉', '心情',
      'anxious', 'stressed', 'happy', 'sad', 'feel', 'burn', 'burnout', 'tired', 'worried',
      '情绪', '不安', '放松', '疲惫', '失落',
      'ストレス', '嬉しい', '悲しい', '疲れ', '心配', '怖い', '落ち込', '気分', 'イライラ',
    ],
    weight: 1.0,
  },
  casual: {
    keywords: [
      '你好', '嗨', '在吗', '聊天', '天气', '吃什么',
      'hi', 'hello', 'hey', 'what\'s up', 'thanks', 'thank you', 'good morning', 'good night',
      '哈哈', '谢谢', '好的', '知道了', '没事',
      'こんにちは', 'おはよう', 'こんばんは', 'ありがとう', '了解', 'やあ',
    ],
    weight: 0.8,
  },
};

// ── Retrieval config per intent ───────────────────────────────────

const RETRIEVAL_CONFIG = {
  goal_planning: {
    use_l1: true,
    use_l2: true,
    use_l3: true,
    use_l4_vector: true,
    l4_top_k: 5,
    cone_search: true,
  },
  task_check: {
    use_l1: false,
    use_l2: true,
    use_l3: false,
    use_l4_vector: true,
    l4_top_k: 3,
    cone_search: false,
  },
  reflection: {
    use_l1: true,
    use_l2: true,
    use_l3: true,
    use_l4_vector: true,
    l4_top_k: 5,
    cone_search: false,
  },
  emotional: {
    use_l1: true,
    use_l2: true,
    use_l3: false,
    use_l4_vector: false,
    l4_top_k: 0,
    cone_search: false,
  },
  casual: {
    use_l1: true,
    use_l2: false,
    use_l3: false,
    use_l4_vector: false,
    l4_top_k: 0,
    cone_search: false,
  },
  // ── lookup：什么都没匹配上时的兜底（A1′）──────────────────────────────────
  // **给最低限度的情节召回，而不是零召回。** 理由见 classifyIntent 里的长注释：
  // 词表认不出一句话，不等于这句话不需要记忆。开销也几乎不增加 —— 查询向量在
  // orchestrator 里本来就无条件算好了（不看 intent），这里只多一次内存向量检索。
  lookup: {
    use_l1: true,
    use_l2: false,
    use_l3: false,
    use_l4_vector: true,
    l4_top_k: 3,
    cone_search: false,
  },
};

// ── 「这句话在问我自己的事」的形状（A1′）────────────────────────────────────
// 第一人称 + 疑问词：「我现在在哪家公司」「我的工作是什么」「我上次体检什么时候」。
// 这类句子在词表里一个词都不命中，却正是最需要翻记忆的一类。
// 拉丁字母的词按**整词**匹配（见 hasKeyword）：'i ' 这种靠尾随空格凑边界的写法会在「hi there」里命中。
const FIRST_PERSON = ['我', '我的', 'my', 'i', "i'm", "i've", 'mine', '私', '僕', '俺', '自分'];
const QUESTION_WORDS = [
  '哪', '什么', '多少', '几', '谁', '怎么', '为什么', '是不是', '有没有', '吗', '呢',
  'what', 'which', 'who', 'where', 'when', 'how many', 'how much', 'do i', 'did i', 'am i',
  '何', 'どこ', 'いつ', '誰', 'どう', 'いくら', 'ですか', 'ますか', 'でしたっけ',
];

// ── 关键词怎么算「命中」──────────────────
// 此前一律 `text.includes(kw)`：中文日文没问题（没有词间空格，子串就是正解），拉丁字母却把
// 'hi' 认进了 this / thinking / which、把 'hey' 认进了 they —— 「I am thinking about switching jobs」
// 判成 casual，L2 / L3 / L4 全关，整轮一条记忆都不读。探针语料只有中文，所以从没被量出来。
// 现在拉丁字母的词按整词匹配，并认几种常见的英文词尾（plan → plans / planned / planning，
// change → changed / changing），中日文照旧子串。
const LATIN_RE = /[a-z]/i;
const _kwRegexCache = new Map();
function keywordRegex(kw) {
  let re = _kwRegexCache.get(kw);
  if (re) return re;
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const single = /^[a-z]+$/.test(kw);
  let body;
  if (!single) {
    body = esc(kw);                                       // 词组（want to / how many / what's up）原样，只管两头的边界
  } else if (kw.length <= 2) {
    body = esc(kw);                                       // hi / my / me / i：不接词尾，免得 hi → his
  } else if (kw.endsWith('e')) {
    body = `(?:${esc(kw)}(?:s|d|r|rs)?|${esc(kw.slice(0, -1))}ing)`;   // change → changes / changed / changing
  } else {
    const last = kw.at(-1);
    body = `${esc(kw)}(?:${last}(?:ed|ing|er))?(?:s|es|ed|ing|er|ers)?`; // plan → planned / planning / plans
  }
  re = new RegExp(`(?<![a-z])${body}(?![a-z])`, 'i');
  _kwRegexCache.set(kw, re);
  return re;
}

/** 这句话（已转小写）里有没有这个词。导出供单测。 */
export function hasKeyword(text, kw) {
  if (!LATIN_RE.test(kw)) return text.includes(kw);
  return keywordRegex(kw).test(text);
}

// ══════════════════════════════════════════════════════════════════
//  Rule-based classifier (lightweight, no LLM call)
// ══════════════════════════════════════════════════════════════════

/**
 * Classify message intent using keyword matching.
 *
 * @param {string} message - User message text
 * @param {object} [context] - Optional context (active goals, recent topic)
 * @returns {{ intent: string, confidence: number, retrievalConfig: object, tssWeights: object }}
 */
export function classifyIntent(message, context = {}) {
  if (!message || typeof message !== 'string') {
    return makeResult('casual', 0.5);
  }

  const text = message.toLowerCase();
  const scores = {};

  for (const [intent, config] of Object.entries(INTENT_PATTERNS)) {
    let score = 0;
    let matches = 0;
    for (const kw of config.keywords) {
      if (hasKeyword(text, kw)) {
        score += config.weight;
        matches++;
      }
    }
    scores[intent] = { score, matches };
  }

  // Context boosting: if user has active goals, boost goal/task intents
  if (context.activeGoals?.length > 0) {
    const goalTitles = context.activeGoals.map(g => g.title?.toLowerCase() || '');
    for (const title of goalTitles) {
      if (title && text.includes(title.slice(0, 6))) {
        scores.goal_planning.score += 0.5;
        scores.task_check.score += 0.3;
      }
    }
  }

  // Question pattern boost
  if (text.includes('?') || text.includes('？') || text.endsWith('吗') || text.endsWith('呢')) {
    scores.task_check.score += 0.2;
  }

  // ── A1′：第一人称 + 疑问词 = 在问自己的事，必须翻记忆 ──────────────────────
  // 这一条**故意给得比较重**（0.6）：它要能把一句零命中的「我现在在哪家公司」
  // 抬过 0 分线，否则它会落进兜底档，拿到的召回比 task_check 还少一层 L2。
  if (FIRST_PERSON.some(w => hasKeyword(text, w)) && QUESTION_WORDS.some(w => hasKeyword(text, w))) {
    scores.task_check.score += 0.6;
  }

  // Long message boost for reflection
  if (text.length > 100) {
    scores.reflection.score += 0.3;
  }

  // Find highest scoring intent
  //
  // ── A1′：零信号的兜底从 casual 改成 lookup ────────────────────────────────
  // 改造前这里是 `casual`，而 casual 的门控把 L2/L3/L4 全关掉 —— 于是「词表认不出
  // 这句话」被静默地等同于「这句话不需要记忆」。探针集换成真管线后当场量到代价：
  // 24 条里 12 条**根本没有去检索**，控制探针（「冰岛」「香菜」这种单词查询）也
  // 全军覆没。casual 现在只留给**正命中**的闲聊（你好 / 哈哈 / 谢谢），
  // 认不出的一律进 lookup 拿最低限度的召回。
  let bestIntent = 'lookup';
  let bestScore = 0;
  for (const [intent, { score }] of Object.entries(scores)) {
    if (score > bestScore) {
      bestScore = score;
      bestIntent = intent;
    }
  }

  // If no clear signal, default to casual
  const confidence = bestScore > 0 ? Math.min(bestScore / 3, 1.0) : 0.3;

  // For ambiguous cases (close scores), prefer more retrieval-heavy intent
  if (bestScore > 0 && bestScore < 1.0) {
    const sorted = Object.entries(scores)
      .filter(([, { score }]) => score > 0)
      .sort(([, a], [, b]) => b.score - a.score);

    if (sorted.length >= 2) {
      const [, secondBest] = sorted[1];
      if (bestScore - secondBest.score < 0.3) {
        const retrievalPriority = ['reflection', 'goal_planning', 'task_check', 'emotional', 'casual'];
        const current = retrievalPriority.indexOf(bestIntent);
        const alternative = retrievalPriority.indexOf(sorted[1][0]);
        if (alternative < current) {
          bestIntent = sorted[1][0];
        }
      }
    }
  }

  return makeResult(bestIntent, confidence);
}

function makeResult(intent, confidence) {
  return {
    intent,
    confidence,
    retrievalConfig: RETRIEVAL_CONFIG[intent] || RETRIEVAL_CONFIG.casual,
    tssWeights: TSS_WEIGHTS[intent] || TSS_WEIGHTS.default,
  };
}

/**
 * Get the retrieval configuration for a given intent type.
 */
export function getRetrievalConfig(intentType) {
  return RETRIEVAL_CONFIG[intentType] || RETRIEVAL_CONFIG.casual;
}

export default {
  classifyIntent,
  getRetrievalConfig,
  INTENT_PATTERNS,
  RETRIEVAL_CONFIG,
};
