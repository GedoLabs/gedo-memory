// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Entity Registry (图鉴) — shared helpers for the entity card layer.
 *
 * Entity cards are the stable anchor layer of memory: the people, pets,
 * objects, places, events and organizations that episodes keep referring to.
 * This module owns the type/fact-template vocabulary and the two pipeline
 * touch points:
 *   - detectEntityMentions()  → which cards a message is talking about
 *   - renderEntityContext()   → the fact block injected into the LLM context
 *
 * Fact keys are canonical machine keys (birthday, personality, …) so
 * fill-gap logic stays language-independent; display labels live in the
 * frontend i18n files (app.memory.codex.factEditor.keyLabels.*).
 */

import { renderCardLine } from '../records/card-context.mjs';

export const ENTITY_TYPES = ['person', 'pet', 'object', 'place', 'event', 'org', 'other'];

/** 建卡建议带几条证据碎片，收下时就回链几条（夜间整理出建议、收件箱收下，两边按同一个数切）。 */
export const ENTITY_SUGGEST_MAX_EVIDENCE = 50;

// ── 重要的人要是人（世界开发方案 G11、总纲 §17.5）────────────────────────────────────────────
// 画像的「重要关系」（core_identity.key_relationships / semantic_memory.relationship_map）是模型整理时写的，
// 常把公司、学校、产品当成人写进去；夜里再按这份名单建「人物」卡建议，一家公司就成了一张人物卡。
// 判据只用确定的东西：图鉴里同名的卡是机构 / 地点 / 物 / 事；关系词本身就是机构词；名字带机构后缀。判不准的留着。
const NON_PERSON_CARD_TYPES = new Set(['org', 'place', 'object', 'event']);
const INSTITUTION_RELATION_RE = /^(?:(?:my|current|former|previous|ex)[\s-]+)?(?:company|employer|workplace|firm|startup|organi[sz]ation|org|institution|school|university|college|alma mater|team|club|brand|product|app|platform|service|bank|hospital|church|government|agency|公司|雇主|单位|东家|母校|学校|大学|学院|中学|小学|团队|机构|组织|社团|俱乐部|品牌|产品|应用|平台|服务|银行|医院|政府|会社|勤務先|職場|学校|大学|団体|組織|チーム|ブランド|製品|アプリ|サービス|銀行|病院)$/i;
const INSTITUTION_NAME_RE = /(?:\b(?:inc|ltd|llc|llp|corp|plc|gmbh|pte|university|college|school|academy|bank|hospital|foundation|institute)\.?|\bco\.|公司|集团|有限|大学|学院|中学|小学|学校|银行|医院|基金会|研究所|株式会社|有限会社|大学校|銀行|病院)\s*$/i;

/**
 * 这一条「重要关系」其实是机构 / 地点 / 产品吗？
 * @param {{ name?: string, relation?: string, role?: string } | string} r
 * @param {{ cardOf?: (name: string) => ({ entity_type?: string } | null) }} [opts]  图鉴里按名字找卡（没有就只看词）
 */
export function isNonPersonRelationship(r, { cardOf = null } = {}) {
  const name = String(typeof r === 'string' ? r : r?.name || '').trim();
  if (!name) return true;
  const card = cardOf ? cardOf(name) : null;
  if (card?.entity_type) return NON_PERSON_CARD_TYPES.has(card.entity_type);
  const rel = String(typeof r === 'object' && r ? (r.relation || r.role || '') : '').trim();
  if (rel && INSTITUTION_RELATION_RE.test(rel)) return true;
  return INSTITUTION_NAME_RE.test(name) || /^(?:株式会社|有限会社|合同会社)/.test(name);
}

/** 只留人（和宠物）：给整理写回、建卡建议、对外读口共用。不是数组原样还。 */
export function keepPeopleRelationships(list, opts = {}) {
  return Array.isArray(list) ? list.filter((r) => !isNonPersonRelationship(r, opts)) : list;
}

// Per-type suggested fact keys. `core: true` keys drive the fill-gap
// prompting ("图鉴上妈妈的生日还空着") — keep that set small.
export const ENTITY_FACT_TEMPLATES = {
  person: [
    { key: 'birthday', core: true },
    { key: 'personality' },
    { key: 'likes' },
    { key: 'how_we_met' },
  ],
  pet: [
    { key: 'breed', core: true },
    { key: 'birthday' },
    { key: 'personality' },
  ],
  object: [
    { key: 'brand', core: true },
    { key: 'model' },
    { key: 'acquired_at' },
    { key: 'meaning' },
  ],
  place: [
    { key: 'city', core: true },
    { key: 'period' },
    { key: 'meaning' },
  ],
  event: [
    { key: 'when', core: true },
    { key: 'my_role' },
    { key: 'impact' },
  ],
  org: [
    { key: 'my_role', core: true },
    { key: 'joined_at' },
  ],
  other: [],
};

// Human-readable fallbacks for prompts (zh — prompts to the extractor and
// the companion system prompt are assembled in zh and rewritten by the
// language directive downstream, same as the rest of the memory blocks).
const FACT_KEY_LABELS = {
  birthday: '生日',
  personality: '性格',
  likes: '喜好',
  how_we_met: '怎么认识的',
  breed: '品种',
  brand: '品牌',
  model: '型号',
  acquired_at: '入手时间',
  meaning: '对我的意义',
  city: '城市',
  period: '时期',
  when: '发生时间',
  my_role: '我的角色',
  impact: '影响',
  joined_at: '加入时间',
};

const TYPE_LABELS = {
  person: '人', pet: '宠物', object: '物品', place: '地点',
  event: '事件', org: '组织', other: '其他',
};

export function factKeyLabel(key) {
  return FACT_KEY_LABELS[key] || key;
}

export function entityTypeLabel(type) {
  return TYPE_LABELS[type] || TYPE_LABELS.other;
}

/** Core template keys this card hasn't filled yet. */
export function getMissingCoreFacts(entity) {
  const tpl = ENTITY_FACT_TEMPLATES[entity?.entity_type] || [];
  const have = new Set((entity?.facts || []).map((f) => f.k));
  return tpl.filter((t) => t.core && !have.has(t.key)).map((t) => ({ key: t.key, label: factKeyLabel(t.key) }));
}

/**
 * Find which of the user's cards `text` mentions, by name/alias substring.
 * Cheap first-pass linker used on every chat turn — no LLM, no embeddings.
 * Aliases shorter than 2 chars are skipped (too noisy), ai_excluded cards
 * never match (privacy: the owner hid them from the AI), ranking is by
 * interaction_count then recency.
 */
export function detectEntityMentions(store, userId, text, { limit = 3 } = {}) {
  const hay = String(text || '').toLowerCase();
  if (!hay.trim()) return [];
  const hits = [];
  for (const e of store.listEntities(userId)) {
    if (e.ai_excluded) continue;
    const names = [e.name, ...(e.aliases || [])]
      .map((n) => String(n || '').toLowerCase().trim())
      .filter((n) => n.length >= 2);
    if (names.some((n) => hay.includes(n))) hits.push(e);
  }
  hits.sort((a, b) =>
    (b.interaction_count || 0) - (a.interaction_count || 0)
    || new Date(b.updated_at || 0) - new Date(a.updated_at || 0));
  return hits.slice(0, limit);
}

/**
 * Render matched cards as a compact context block. Roughly 4 chars/token
 * for zh text — callers pass maxTokens from TOKEN_BUDGET.l35_entities.
 */
export function renderEntityContext(entities, { maxTokens = 400, cardsByEntity = null } = {}) {
  const list = (entities || []).filter((e) => e && e.ai_excluded !== true);
  if (list.length === 0) return '';
  const maxChars = maxTokens * 4;
  const lines = ['## 相关的人与物（图鉴）'];
  for (const e of list) {
    const bits = [`${e.name}（${entityTypeLabel(e.entity_type)}${e.relation ? `，${e.relation}` : ''}）`];
    for (const f of (e.facts || []).slice(0, 6)) {
      bits.push(`${factKeyLabel(f.k)}：${f.v}`);
    }
    if (e.note) bits.push(`备注：${String(e.note).slice(0, 60)}`);
    lines.push(`- ${bits.join('；')}`);
    // 挂在这个名词身上的聚合卡。
    // 名词层统一之后，图鉴与卡共用**同一条注入通道** —— 提到「妈妈」就连同
    // 她的生日倒计时和人情往来一起给出去，不需要第二套命中逻辑。
    for (const c of (cardsByEntity?.get(e.id) || []).slice(0, 3)) {
      lines.push(`  · ${renderCardLine(c, { useTypeLabel: true })}`);
    }
  }
  let text = lines.join('\n');
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1)}…`;
  return text;
}

/**
 * Cards worth asking about: frequently-referenced cards with unfilled core
 * facts. Used to steer the extractor (unfilledSlots) and the companion's
 * once-a-day soft probe.
 */
export function getEntityFillGaps(store, userId, { limit = 2 } = {}) {
  const gaps = [];
  const entities = store.listEntities(userId)
    .filter((e) => e.ai_excluded !== true && e.name)
    .sort((a, b) => (b.interaction_count || 0) - (a.interaction_count || 0));
  for (const e of entities) {
    for (const miss of getMissingCoreFacts(e)) {
      gaps.push({
        id: `entity:${e.id}:${miss.key}`,
        entity_id: e.id,
        fact_key: miss.key,
        label: `${e.name} 的${miss.label}`,
        hint: `图鉴里「${e.name}」这张卡还缺${miss.label}`,
      });
      if (gaps.length >= limit) return gaps;
    }
  }
  return gaps;
}

export default {
  ENTITY_TYPES,
  ENTITY_FACT_TEMPLATES,
  factKeyLabel,
  entityTypeLabel,
  getMissingCoreFacts,
  detectEntityMentions,
  renderEntityContext,
  getEntityFillGaps,
};
