// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Core Memory Slots — 通用核心记忆模板
 *
 * Single source of truth for "what GEDO should proactively remember about a
 * person". Each slot describes one core memory point:
 *
 *   - which PCP layer it lives in (L1 identity / L2 working / L3 semantic)
 *   - how important it is (core / high / normal)
 *   - which onboarding question(s) seed it
 *   - which episode type its raw evidence should use
 *   - how to tell whether the user's profile already fills it
 *
 * Consumers:
 *   1. Onboarding ingestion  → maps answers to episode types + profile fields
 *   2. Conversation extractor → injects *unfilled* slots into the extraction
 *      prompt so the model proactively captures them, and tags hits
 *   3. Memory stats / arch view → profile completeness ("画像完成度")
 */

// ── Slot registry ──────────────────────────────────────────────────

// Each slot carries both zh (canonical) and en copy for `label`/`hint`. The zh
// copy also feeds the Chinese-trained extraction model (see extract.service);
// user-facing consumers localize via `slotLabel`/`slotHint`/`getSlotFillStatus`.
export const CORE_SLOTS = [
  {
    id: 'identity.name',
    layer: 'L1',
    importance: 'core',
    label: '称呼',
    label_en: 'Preferred name',
    label_ja: '呼び名',
    hint: '用户希望被怎么称呼（名字/昵称）',
    hint_en: 'How they like to be addressed (name or nickname)',
    hint_ja: 'どう呼ばれたいか（名前・ニックネーム）',
    episode_type: 'personal_trait',
    question_ids: ['name'],
  },
  {
    id: 'identity.role',
    layer: 'L1',
    importance: 'core',
    label: '当前角色',
    label_en: 'Current role',
    label_ja: 'いまの立場',
    hint: '用户当前的主要身份/职业/人生阶段',
    hint_en: 'Their main identity, profession, or life stage right now',
    hint_ja: 'いまの主な肩書き・仕事・人生の段階',
    episode_type: 'personal_trait',
    question_ids: ['role'],
  },
  {
    id: 'identity.basics',
    layer: 'L1',
    importance: 'normal',
    label: '基础信息',
    label_en: 'Basics',
    label_ja: '基本情報',
    hint: '生日、常驻城市等基础事实',
    hint_en: 'Basic facts like birthday and home city',
    hint_ja: '誕生日や住んでいる街などの基本的な事実',
    episode_type: 'personal_trait',
    question_ids: ['birthday', 'location'],
  },
  {
    id: 'values.core_beliefs',
    layer: 'L1',
    importance: 'core',
    label: '核心价值观',
    label_en: 'Core values',
    label_ja: '価値観',
    hint: '用户最坚信的原则/信念',
    hint_en: 'The principles and beliefs they hold most firmly',
    hint_ja: 'いちばん強く信じている原則や信念',
    episode_type: 'personal_trait',
    question_ids: ['core_beliefs'],
  },
  {
    id: 'values.non_negotiables',
    layer: 'L1',
    importance: 'high',
    label: '底线原则',
    label_en: 'Non-negotiables',
    label_ja: '譲れない一線',
    hint: '用户绝对不能接受的事',
    hint_en: 'Things they will never accept',
    hint_ja: '絶対に受け入れられないこと',
    episode_type: 'personal_trait',
    question_ids: ['non_negotiables'],
  },
  {
    id: 'experience.pivotal_events',
    layer: 'L3',
    importance: 'high',
    label: '关键经历',
    label_en: 'Pivotal experiences',
    label_ja: '転機になった経験',
    hint: '塑造用户的成功/失败/转折点经历',
    hint_en: 'Formative successes, failures, and turning points',
    hint_ja: '自分を形づくった成功・失敗・転換点',
    episode_type: 'key_event',
    question_ids: ['pivotal_success', 'pivotal_failure', 'pivotal_turning'],
  },
  {
    id: 'relationships.important_people',
    layer: 'L3',
    importance: 'core',
    label: '重要关系',
    label_en: 'Key relationships',
    label_ja: '大切な人',
    hint: '对用户最重要的人（家人/伴侣/导师/挚友）',
    hint_en: 'The people who matter most (family, partner, mentors, close friends)',
    hint_ja: 'いちばん大切な人（家族・パートナー・師・親友）',
    episode_type: 'relationship_event',
    question_ids: ['important_people', 'relationship_notes'],
  },
  {
    id: 'capabilities.life_wheel',
    layer: 'L3',
    importance: 'high',
    label: '能力地图',
    label_en: 'Capability map',
    label_ja: '能力マップ',
    hint: '八维生命之花自评与能力证据',
    hint_en: 'Eight-dimension life-wheel self-ratings and capability evidence',
    hint_ja: '人生の8つの領域の自己評価と、力の裏づけ',
    episode_type: 'important_info',
    question_ids: ['life_wheel_self_score', 'capability_evidence'],
  },
  {
    id: 'context.challenges',
    layer: 'L2',
    importance: 'high',
    label: '当前挑战',
    label_en: 'Current challenges',
    label_ja: 'いまの課題',
    hint: '用户当下最焦虑/最想解决的问题',
    hint_en: 'What they most want to solve or feel anxious about right now',
    hint_ja: 'いちばん解決したいこと、気がかりなこと',
    episode_type: 'important_info',
    question_ids: ['top_3_challenges', 'why_now'],
  },
  {
    id: 'vision.north_star',
    layer: 'L1',
    importance: 'core',
    label: '长期愿景',
    label_en: 'Long-term vision',
    label_ja: '長期のビジョン',
    hint: '用户的 5/10 年愿景与一句话 north star',
    hint_en: 'Their 5–10 year vision and one-line north star',
    hint_ja: '5〜10年のビジョンと、ひと言で言える北極星',
    episode_type: 'personal_trait',
    question_ids: ['future_5y', 'future_10y', 'north_star'],
  },
  {
    id: 'preferences.habits',
    layer: 'L2',
    importance: 'normal',
    label: '偏好与习惯',
    label_en: 'Preferences & habits',
    label_ja: '好みと習慣',
    hint: '作息、沟通偏好、做事习惯等（多由对话中渐进采集）',
    hint_en: 'Routines, communication style, and work habits',
    hint_ja: '生活リズム、話し方の好み、仕事の進め方',
    episode_type: 'personal_trait',
    question_ids: [],
  },
];

const SLOT_BY_ID = new Map(CORE_SLOTS.map(s => [s.id, s]));
const SLOT_BY_QUESTION = new Map();
for (const slot of CORE_SLOTS) {
  for (const qid of slot.question_ids) SLOT_BY_QUESTION.set(qid, slot);
}

export function getSlot(slotId) {
  return SLOT_BY_ID.get(slotId) || null;
}

export function getSlotForQuestion(questionId) {
  return SLOT_BY_QUESTION.get(questionId) || null;
}

// ── i18n resolution ────────────────────────────────────────────────
// 'zh' keeps the canonical Chinese copy (which also feeds the Chinese-trained
// extraction model), 'ja' has its own copy, everything else renders English —
// matching engines/i18n.mjs and the product's English-first default. Callers
// that render to the user pass the account language via `langOf(userId)`.

// ja 是 2026-09-21 补的：原来只有 zh / en 两档，日文账号的画像页与首页建议里露出英文槽名
//（「ポートレート 45%。「Basics」を埋める」—— 出日文商店截图时撞见的）。
function locLabel(s, lang) {
  if (lang === 'zh') return s.label;
  if (lang === 'ja' && s.label_ja) return s.label_ja;
  return s.label_en || s.label;
}
function locHint(s, lang) {
  if (lang === 'zh') return s.hint;
  if (lang === 'ja' && s.hint_ja) return s.hint_ja;
  return s.hint_en || s.hint;
}

/** Localized label for a slot id ('en' default). Null if the slot is unknown. */
export function slotLabel(slotId, lang = 'en') {
  const s = SLOT_BY_ID.get(slotId);
  return s ? locLabel(s, lang) : null;
}

/** Localized hint for a slot id ('en' default). Null if the slot is unknown. */
export function slotHint(slotId, lang = 'en') {
  const s = SLOT_BY_ID.get(slotId);
  return s ? locHint(s, lang) : null;
}

/** Episode type for an onboarding question id (slot mapping + per-question overrides). */
export function episodeTypeForQuestion(questionId) {
  // pivotal_failure carries a lesson — store it as failure_learning, not key_event.
  if (questionId === 'pivotal_failure') return 'failure_learning';
  const slot = getSlotForQuestion(questionId);
  return slot?.episode_type || 'personal_trait';
}

// ── Fill-status checks ─────────────────────────────────────────────

function hasText(v) {
  return typeof v === 'string' && v.trim().length > 0;
}
function hasItems(v) {
  return Array.isArray(v) && v.length > 0;
}

/**
 * Whether a single slot is filled, given the PCP profile (+ working memory).
 */
export function isSlotFilled(slotId, profile = {}, working = {}) {
  const ci = profile.core_identity || {};
  const sm = profile.semantic_memory || {};
  switch (slotId) {
    // 基础事实里的「称呼」（core_identity.basics.call_me，MEMORY_LIFE_REDESIGN §3.4）就是这一格：此前只认旧的 name，
    // 在画像里填了称呼，熟悉度不动还接着问。（「基础信息」那一格见下，称呼和家里有谁不算进那一格。）
    case 'identity.name':
      return hasText(ci.name) || hasText(ci.basics?.call_me);
    case 'identity.role':
      return hasText(ci.profession);
    case 'identity.basics': {
      // 退役问卷写的是 ci.birthday / ci.location；画像里的基础事实卡写 ci.basics（MEMORY_LIFE_REDESIGN §3.4：出生、出生地、
      // 长大的地方……）——只认旧字段时，填了基础事实这一格也不亮。确认过的住处时期就是「常驻城市」，一样算。
      const b = ci.basics || {};
      return hasText(ci.birthday) || hasText(ci.location)
        || hasText(b.birth?.value) || hasText(b.birthplace?.name) || hasText(b.hometown?.name)
        || (Array.isArray(sm.life?.periods) && sm.life.periods.some((p) => p?.kind === 'residence'));
    }
    case 'values.core_beliefs':
      return hasItems(ci.values?.top_priorities);
    case 'values.non_negotiables':
      return hasItems(ci.values?.non_negotiables);
    case 'experience.pivotal_events':
      return hasItems(sm.milestone_events) || hasItems(sm.failure_learnings);
    case 'relationships.important_people':
      return hasItems(sm.relationship_map) || hasItems(ci.key_relationships);
    case 'capabilities.life_wheel': {
      const dims = sm.dimensions || {};
      return Object.values(dims).some(d => d && (d.self_score != null || hasText(d.summary)));
    }
    case 'context.challenges':
      return hasItems(working?.current_context?.challenges);
    case 'vision.north_star':
      return hasText(ci.vision?.north_star) || hasText(ci.vision?.five_year);
    case 'preferences.habits':
      return hasItems(working?.habits?.productive_hours)
        || hasText(ci.preferences?.communication_style)
        || hasText(ci.communication?.preferred_tone);
    default:
      return false;
  }
}

/**
 * Completeness summary for the whole template.
 * Returns { total, filled, percent, slots: [{ id, label, layer, importance, filled, filled_via }] }
 *
 * When `episodes` are provided, each filled slot also gets a provenance
 * heuristic `filled_via`: 'chat' when only non-onboarding episodes carry its
 * slot:<id> tag (对话自动补全), otherwise 'onboarding'. Cheap but good enough
 * for the beta provenance pill.
 */
export function getSlotFillStatus(profile = {}, working = {}, episodes = null, lang = 'en') {
  const slotSources = new Map(); // slotId → { onboarding: bool, chat: bool }
  if (Array.isArray(episodes)) {
    for (const ep of episodes) {
      const tags = Array.isArray(ep.tags) ? ep.tags : [];
      for (const t of tags) {
        if (typeof t === 'string' && t.startsWith('slot:')) {
          const sid = t.slice(5);
          const cur = slotSources.get(sid) || { onboarding: false, chat: false };
          if (tags.includes('onboarding')) cur.onboarding = true;
          else cur.chat = true;
          slotSources.set(sid, cur);
        }
      }
    }
  }
  const slots = CORE_SLOTS.map(s => {
    const filled = isSlotFilled(s.id, profile, working);
    const src = slotSources.get(s.id);
    const filled_via = !filled ? null : (src?.chat && !src?.onboarding ? 'chat' : 'onboarding');
    return {
      id: s.id,
      label: locLabel(s, lang),
      layer: s.layer,
      importance: s.importance,
      hint: locHint(s, lang),
      filled,
      filled_via,
    };
  });
  const filled = slots.filter(s => s.filled).length;
  return {
    total: slots.length,
    filled,
    percent: Math.round((filled / slots.length) * 100),
    slots,
  };
}

/** Unfilled slots — used to steer the conversation extractor. */
export function getUnfilledSlots(profile = {}, working = {}) {
  return CORE_SLOTS.filter(s => !isSlotFilled(s.id, profile, working));
}

/**
 * Best-effort profile backfill when a conversation extraction hits a slot.
 * Only touches simple, append-safe targets; never overwrites existing values.
 * Returns a { profilePatch, workingPatch } pair (either may be null).
 */
export function buildSlotPatches(slotId, content, profile = {}, working = {}) {
  const text = String(content || '').trim();
  if (!text) return { profilePatch: null, workingPatch: null };
  const ci = profile.core_identity || {};
  const sm = profile.semantic_memory || {};

  switch (slotId) {
    case 'identity.role':
      if (hasText(ci.profession)) return { profilePatch: null, workingPatch: null };
      return { profilePatch: { core_identity: { profession: text.slice(0, 100) } }, workingPatch: null };
    case 'values.core_beliefs': {
      const existing = ci.values?.top_priorities || [];
      if (existing.includes(text) || existing.length >= 10) return { profilePatch: null, workingPatch: null };
      return {
        profilePatch: { core_identity: { values: { top_priorities: [...existing, text.slice(0, 120)] } } },
        workingPatch: null,
      };
    }
    case 'vision.north_star':
      if (hasText(ci.vision?.north_star)) return { profilePatch: null, workingPatch: null };
      return { profilePatch: { core_identity: { vision: { north_star: text.slice(0, 200) } } }, workingPatch: null };
    case 'experience.pivotal_events': {
      const events = sm.milestone_events || [];
      return {
        profilePatch: {
          semantic_memory: {
            milestone_events: [...events, { event: text.slice(0, 300), impact: null, ts: new Date().toISOString(), tags: ['auto_extract'] }],
          },
        },
        workingPatch: null,
      };
    }
    case 'context.challenges': {
      const existing = working?.current_context?.challenges || [];
      if (existing.includes(text)) return { profilePatch: null, workingPatch: null };
      return {
        profilePatch: null,
        workingPatch: { current_context: { challenges: [...existing, text.slice(0, 200)].slice(0, 10) } },
      };
    }
    default:
      // Other slots (name/relationships/life-wheel/...) need structured input;
      // they are filled by onboarding or consolidation, not free-text hits.
      return { profilePatch: null, workingPatch: null };
  }
}

export default {
  CORE_SLOTS,
  getSlot,
  getSlotForQuestion,
  slotLabel,
  slotHint,
  episodeTypeForQuestion,
  isSlotFilled,
  getSlotFillStatus,
  getUnfilledSlots,
  buildSlotPatches,
};
