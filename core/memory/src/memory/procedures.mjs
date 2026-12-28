// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 做法记忆：让 L5 程序记忆活过来。
 *
 * 吸纳自 Agent Memory Repo 那个存了一条可复用 SQL 的例子：记忆里存的不只是「你是谁」，还有
 * 「这件事我们怎么做」——下一次一问就对，不用再纠正一遍。Gedo 的版本存的是**你定下的流程与格式**
 * （「周报先列数字再写结论」「给我妈订体检先确认她那周不出门」），不存可执行的脚本或查询。
 *
 * 只有两种情形会提（拍板 Q2，不让模型自己归纳）：
 *   · explicit            你明说了「以后都这样」——至少一句原话；
 *   · repeated_correction 同一个流程你纠正了不止一次——至少两句、出自两条不同的消息。
 * 原话必须是你在这段对话里说过的（有会话可查时逐句核对），对不上就不提。
 * 提了也只是进待确认（kind `procedure_suggest`），你收下才写进 procedural.json。
 *
 * 落库形状照 GMP v0.2 procedural.schema（rule 字段被钉死）：标题与步骤拼成一句 `rule_text`，
 * `scope` 带 `procedure` 与 `about:<标题>`（注入时按它在你这句话里出现没有来挑），原话记在顶层 `extra`。
 */

import { randomUUID, createHash } from 'node:crypto';
import { Store } from '../lib/store.mjs';
import { normalizeForDedup } from '../lib/dedup.mjs';
import { dataPath } from '../lib/data-dir.mjs';
import { getProcedural, replaceProcedural } from '../gmp/procedural-store.mjs';
import { embedTextBatch, embeddingMeta } from './embedding.mjs';
import { createFileVectorIndex } from './vector-file.mjs';
import { modelSimFloor, currentEmbeddingModel } from './relevance-cutoff.mjs';

const store = Store();

// 与 context-builder 的 isMemoryPaused 同一判据；不从那边 import——context-builder 要 import 这里，反过来成环
const isMemoryPaused = (userId) => {
  try { return store.getSettings(userId)?.privacy_settings?.pause_memory === true; } catch { return false; }
};

export const PROCEDURE_SCOPE = 'procedure';
const ABOUT = 'about:';
const MAX_STEPS = 8;
const MAX_QUOTES = 3;
const MAX_INJECT = 2;
export const PROCEDURE_BASES = Object.freeze(['explicit', 'repeated_correction']);

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** 标题 + 步骤拼成一句 rule_text（≤ 512，schema 上限）。分隔按标题里有没有中日文字决定。 */
export function procedureRuleText(title, steps) {
  const cjk = /[぀-ヿ㐀-鿿]/.test(title + steps.join(''));
  const text = cjk ? `${title}：${steps.join('；')}` : `${title}: ${steps.join('; ')}`;
  return text.slice(0, 512);
}

/** 校验模型交来的参数。 */
export function normalizeProcedureArgs(args = {}) {
  const title = clip(args.title, 24);
  const steps = (Array.isArray(args.steps) ? args.steps : []).map((s) => clip(s, 120)).filter(Boolean).slice(0, MAX_STEPS);
  const basis = PROCEDURE_BASES.includes(args.basis) ? args.basis : null;
  const quotes = [...new Set((Array.isArray(args.quotes) ? args.quotes : []).map((q) => clip(q, 300)).filter(Boolean))].slice(0, MAX_QUOTES);
  if (!title) return { ok: false, reason: 'no_title' };
  if (!steps.length) return { ok: false, reason: 'no_steps' };
  if (!basis) return { ok: false, reason: 'no_basis' };
  if (basis === 'explicit' && quotes.length < 1) return { ok: false, reason: 'needs_quote' };
  if (basis === 'repeated_correction' && quotes.length < 2) return { ok: false, reason: 'needs_two_quotes' };
  return { ok: true, title, steps, basis, quotes, skill: clip(args.skill_id, 64) || null };
}

/**
 * 原话核对：每句都得出现在这段对话里**你**说的某条消息里；纠正类的至少两句出自两条不同的消息。
 * 没有会话可查（通话、外部入口）时不核对，照常进待确认——你收不收由你看。
 */
export function verifyQuotes(userId, conversationId, quotes, basis) {
  if (!conversationId) return { ok: true, verified: false };
  const conv = store.getConversation?.(conversationId, userId);
  if (!conv) return { ok: true, verified: false };
  const mine = (store.getConversationMessages(conversationId) || [])
    .filter((m) => m.role === 'user')
    .map((m, i) => ({ i, text: normalizeForDedup(String(m.content || '')) }));
  const hits = quotes.map((q) => {
    const nq = normalizeForDedup(q);
    return nq ? mine.find((m) => m.text.includes(nq))?.i : undefined;
  });
  if (hits.some((h) => h === undefined)) return { ok: false, reason: 'quote_not_found' };
  if (basis === 'repeated_correction' && new Set(hits).size < 2) return { ok: false, reason: 'same_message' };
  return { ok: true, verified: true };
}

/**
 * 对话工具 suggest_procedure 的实现体：校验 → 核对原话 → 进待确认。
 * @returns {{ ok: true, duplicate?: boolean, capture_id?: string } | { ok: false, reason: string }}
 */
export function suggestProcedure(userId, args, { conversationId = null } = {}) {
  if (isMemoryPaused(userId)) return { ok: false, reason: 'memory_paused' };
  const n = normalizeProcedureArgs(args);
  if (!n.ok) return n;
  const v = verifyQuotes(userId, conversationId, n.quotes, n.basis);
  if (!v.ok) return v;
  const ruleText = procedureRuleText(n.title, n.steps);
  const payload = {
    title: n.title, steps: n.steps, basis: n.basis, quotes: n.quotes, skill_id: n.skill,
    // content 是收件箱与画板通用的那一句（各端的兜底读法都读它）
    content: ruleText, rule_text: ruleText,
  };
  if (store.findDuplicateCapture?.(userId, { kind: 'procedure_suggest', payload })) return { ok: true, duplicate: true };
  const cap = store.createCapture(userId, {
    kind: 'procedure_suggest', status: 'pending', payload, source: 'chat',
    confidence: 0.6, importance: 'normal', conversation_id: conversationId || undefined,
    evidence: n.quotes.map((q) => ({ kind: 'capture', excerpt: q })),
  });
  return { ok: true, capture_id: cap?.id };
}

// ── 收下 / 撤销 / 列出 / 删除 ────────────────────────────────────────────────

const isProcedure = (r) => Array.isArray(r?.scope) && r.scope.includes(PROCEDURE_SCOPE);
const titleOf = (r) => (r.scope || []).find((s) => s.startsWith(ABOUT))?.slice(ABOUT.length) || '';

/** 收下：写进 procedural.json，返回 rule id（撤销用）。 */
export function applyProcedure(userId, capture) {
  const p = capture.payload || {};
  const doc = getProcedural(userId);
  const now = new Date().toISOString();
  const id = randomUUID();
  doc.rules = [...(doc.rules || []), {
    id,
    rule_text: String(p.rule_text || p.content || '').slice(0, 512),
    scope: [PROCEDURE_SCOPE, `${ABOUT}${String(p.title || '').slice(0, 24)}`],
    evidence_count: Array.isArray(p.quotes) ? p.quotes.length : 0,
    confidence: 0.9,
    created_by: 'user',
    active: true,
    created_at: now,
    updated_at: now,
  }];
  const extra = doc.extra && typeof doc.extra === 'object' ? doc.extra : {};
  extra.procedure_quotes = { ...(extra.procedure_quotes || {}), [id]: Array.isArray(p.quotes) ? p.quotes : [] };
  doc.extra = extra;
  replaceProcedural(userId, doc);
  return id;
}

export function deleteProcedure(userId, ruleId) {
  const doc = getProcedural(userId);
  const before = (doc.rules || []).length;
  doc.rules = (doc.rules || []).filter((r) => !(r.id === ruleId && isProcedure(r)));
  if (doc.rules.length === before) return false;
  if (doc.extra?.procedure_quotes) delete doc.extra.procedure_quotes[ruleId];
  replaceProcedural(userId, doc);
  try { procedureVectors.remove(userId, [ruleId]); } catch { /* 向量只是检索缓存，删不掉下次按哈希对不上也不会用 */ }
  return true;
}

export function undoProcedure(userId, capture) {
  const ruleId = capture.payload?.rule_id;
  if (ruleId) deleteProcedure(userId, ruleId);
}

/** 记忆页「做法」那一节。 */
export function listProcedures(userId) {
  const doc = getProcedural(userId);
  const quotes = doc.extra?.procedure_quotes || {};
  return (doc.rules || []).filter(isProcedure).map((r) => ({
    id: r.id, title: titleOf(r), rule_text: r.rule_text, active: r.active !== false,
    created_at: r.created_at || null, quotes: quotes[r.id] || [],
  }));
}

/** 这一轮用得上的做法：标题出现在你这句话里（或点名的技能对得上）的，最多两条。 */
export function matchProcedures(userId, query, { limit = MAX_INJECT } = {}) {
  const q = normalizeForDedup(query || '');
  if (!q) return [];
  return listProcedures(userId)
    .filter((r) => r.active && r.title && q.includes(normalizeForDedup(r.title)))
    .slice(0, limit);
}

/**
 * 做法的向量（B2）：只是检索缓存，不进 procedural.json（那份要原样导出成 GMP，不该带一千维浮点）。
 * 键是 rule id，source_hash 是 rule_text 的哈希——改过正文就对不上、下次重嵌。
 */
const procedureVectors = createFileVectorIndex((userId) => dataPath('memories', userId, 'procedures-embeddings.jsonl'));
const ruleHash = (text) => createHash('sha1').update(String(text || '')).digest('hex');

/** 语义匹配的下限：比相关度截断的绝对下限再高 0.2、至少 0.5——注入的是「照着做」的指令，宁缺毋滥。 */
export function procedureSimFloor(model = currentEmbeddingModel()) {
  return Math.max(0.5, modelSimFloor(model) + 0.2);
}

/**
 * 标题对上的照旧在前；不够两条时按语义补（B2）：「这笔要谁签字」对不上标题「报销规则」，但说的就是它。
 * 缺向量的这次补嵌；嵌入服务不在或没有查询向量时只按标题。
 * @param {string} userId
 * @param {string} query
 * @param {number[]|null} queryEmbedding
 * @returns {Promise<object[]>}
 */
export async function matchProceduresSemantic(userId, query, queryEmbedding, { limit = MAX_INJECT, minSim = procedureSimFloor() } = {}) {
  const byTitle = matchProcedures(userId, query, { limit });
  if (byTitle.length >= limit || !Array.isArray(queryEmbedding) || !queryEmbedding.length) return byTitle;
  const taken = new Set(byTitle.map((r) => r.id));
  const rest = listProcedures(userId).filter((r) => r.active && !taken.has(r.id) && r.rule_text);
  if (!rest.length) return byTitle;
  const have = procedureVectors.hashes(userId);
  const missing = rest.filter((r) => have.get(r.id) !== ruleHash(r.rule_text));
  if (missing.length) {
    try {
      const vecs = await embedTextBatch(missing.map((r) => r.rule_text), { owner: userId });
      procedureVectors.save(userId, missing.map((r, i) => (vecs[i]
        ? { id: r.id, vector: vecs[i], meta: { ...embeddingMeta(r.rule_text, vecs[i]), source_hash: ruleHash(r.rule_text) } }
        : null)).filter(Boolean));
    } catch { /* 嵌不了就只按标题 */ }
  }
  const sims = procedureVectors.score(userId, queryEmbedding, rest.map((r) => r.id));
  const extra = rest
    .map((r) => ({ r, s: sims.get(r.id) }))
    .filter((x) => typeof x.s === 'number' && x.s >= minSim)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.r);
  return [...byTitle, ...extra].slice(0, limit);
}

const COPY = {
  en: { head: '## How the user wants these done', lead: 'They set these themselves. Follow them unless they say otherwise in this conversation.' },
  zh: { head: '## 用户定下的做法', lead: '这些是用户自己定下的。除非这次对话里另有说法，照着做。' },
  ja: { head: '## ユーザーが決めたやり方', lead: 'ユーザー自身が決めたものです。この会話で別の指示がない限り、これに従ってください。' },
};

export function renderProcedureContext(rules, lang = 'en') {
  if (!rules?.length) return '';
  const c = COPY[lang] || COPY.en;
  return [c.head, c.lead, ...rules.map((r) => `- ${r.rule_text}`)].join('\n');
}
