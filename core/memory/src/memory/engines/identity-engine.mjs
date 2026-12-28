// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Identity Engine (P3) — a *dynamic, versioned* model of who the user is.
 *
 * The old system only had a static, mostly hand-filled core_identity (big5/MBTI
 * usually null). This engine COMPUTES an identity model from accumulated
 * semantic memory + long-term behaviour, and crucially:
 *   - versions it (append-only history in identity/versions.jsonl)
 *   - attaches per-field confidence
 *   - DAMPS change so it doesn't swing wildly turn-to-turn (enums only flip with
 *     enough confidence; lists merge by evidence)
 *   - explains every change (each version carries a `changes[]` with the why)
 *
 * Tiering: the rule-based derivation is the always-on backbone (no LLM, so it's
 * testable and works without API keys). When useLLM is set and a chat provider
 * is available, a single low-frequency Claude pass refines wording + writes a
 * natural-language summary — the "strong model, low frequency" tier.
 *
 * Reads go through the MemoryStore interface (profile/semantic/identity) and the
 * app Store (goals/tasks); state comes from the State Engine.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../../lib/store.mjs';
import { dataPath } from '../../lib/data-dir.mjs';
import { writeJsonAtomic } from '../../lib/fs-atomic.mjs';
import { aiSharingDeclined } from '../../lib/ai-consent.mjs';
import { getMemoryStore } from '../store/index.mjs';
import { isMemoryPaused } from '../context-builder.mjs';
import { computeState } from './state-engine.mjs';
import { getLLMRouter } from '../../llm/router.mjs';
import { outputLanguageDirective } from '../../lib/language.mjs';
import { episodeFingerprint } from '../types.mjs';
import { LABELS, dimLabel, langOf, identityText } from './i18n.mjs';

const store = Store();
const memStore = getMemoryStore();

const ADOPT_CONFIDENCE = 0.5; // enum only changes if the new read is at least this confident
const MAX_LIST = 6;

const safe = (fn, dflt) => { try { const v = fn(); return v == null ? dflt : v; } catch { return dflt; } };
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const round2 = (n) => Math.round(n * 100) / 100;

// ══════════════════════════════════════════════════════════════════
//  Public API
// ══════════════════════════════════════════════════════════════════

/**
 * Compute a fresh identity version (rule-based, optionally LLM-refined), damp it
 * against the previous version, persist it, and return it.
 * @param {string} userId
 * @param {object} [opts] {useLLM=false, trigger='manual'}  trigger 'said'＝他说过哪里不对、当晚专门来重写那段话：没写成就不落，回 null
 * @returns {Promise<object|null>} the new version record
 */
export async function computeIdentity(userId, { useLLM = false, trigger = 'manual' } = {}) {
  const profile = safe(() => memStore.getProfile(userId), {}) || {};
  const goals = (safe(() => store.listGoals(userId), []) || []).filter(g => g && (g.status === 'active' || g.status === 'in_progress'));
  const tasks = safe(() => store.listAllTasks(userId), []) || [];
  const episodes = safe(() => memStore.listEpisodes(userId, { limit: 300 }), []) || [];
  const state = safe(() => computeState(userId), null);

  const lang = langOf(userId);
  const L = LABELS[lang];
  const T = identityText(lang);
  const { model, confidence, evidence } = buildRuleModel({ profile, goals, tasks, episodes, state, L, T });

  let refined = null;
  let heard = null;
  if (useLLM) {
    const lang = store.getSettings(userId)?.language;
    heard = safe(() => remarks(userId), NO_REMARKS);
    // 有一句撤掉了：上一版里还写着它，不给模型看，照剩下的几句重新写
    const last = heard.taken.length ? undefined : safe(() => memStore.getLatestIdentity(userId), null)?.model?.summary;
    refined = await refineWithLLM({ model, profile, state, lang, last, said: heard.said }).catch(() => null);
    if (refined) Object.assign(model, refined);
    if (trigger === 'said' && !refined?.summary) return null;
  }

  const prev = safe(() => memStore.getLatestIdentity(userId), null);
  // 没写出新的一段（模型没答上来）：原来那段留着，不换成空的
  model.summary ??= prev?.model?.summary ?? null;
  const { model: damped, changes } = applyDamping(prev?.model || null, model, confidence, prev?.confidence || null, L, T);

  const version = {
    version: (prev?.version || 0) + 1,
    computed_at: new Date().toISOString(),
    method: refined ? 'llm' : 'rule',
    trigger,
    model: damped,
    confidence,
    changes,
    evidence,
    // 卡片级证据回溯（IA v2）：本次推导消费的最近记忆（listEpisodes 时间
    // 降序）。「来自这 N 条记忆」下钻用；存量旧版本无此字段走降级文案。
    evidence_episode_ids: episodes.slice(0, 30).map(e => e.id).filter(Boolean),
  };
  memStore.appendIdentityVersion(userId, version);
  if (refined?.summary) remarksWritten(userId, heard);
  return version;
}

/**
 * Return the current identity (latest version). If none exists yet, compute a
 * rule-based one (no LLM) so callers always get something.
 * @param {string} userId
 * @returns {Promise<object>}
 */
export async function getIdentity(userId) {
  const latest = safe(() => memStore.getLatestIdentity(userId), null);
  if (latest) return latest;
  return computeIdentity(userId, { useLLM: false, trigger: 'first_read' });
}

// ══════════════════════════════════════════════════════════════════
//  他说过的：那段话哪里不对
// ══════════════════════════════════════════════════════════════════
//
// 他说的那句是一条普通的记忆，正文在那儿。这里只记是哪几条、什么时候说的、照着哪个样子写进去过（wrote 是指纹），不留正文：
//   data/memories/{uid}/identity/remarks.json  { items: [{ id, at, wrote? }] }  新的在前

const KEEP_REMARKS = 20;
/** 写进去过的，以后每次重写还带最近几句：不然下周再写，又照着老材料写回去了。没写过的都带。 */
const USE_REMARKS = 5;
const NO_REMARKS = { said: [], taken: [] };

const remarksPath = (userId) => dataPath('memories', userId, 'identity', 'remarks.json');
function readRemarks(userId) {
  try { return JSON.parse(fs.readFileSync(remarksPath(userId), 'utf8')).items; } catch { return []; }
}
function writeRemarks(userId, items) {
  fs.mkdirSync(path.dirname(remarksPath(userId)), { recursive: true });
  writeJsonAtomic(remarksPath(userId), { items });
}

/** 记下他刚说的那句是哪条记忆。 */
export function addRemark(userId, episodeId) {
  writeRemarks(userId, [{ id: episodeId, at: new Date().toISOString() }, ...readRemarks(userId)].slice(0, KEEP_REMARKS));
}

/** 说过没有。只看账本，不读记忆：每个钟点对每个人都问一遍。 */
export const hasRemarks = (userId) => readRemarks(userId).length > 0;

/**
 * 重写时要照着的几句，新的在前。改过的用现在那一版；删掉的、收起来的、标了「不让 AI 提起」的不算。
 * waiting＝还没照着写过，或者写过以后又改了。taken＝写进去以后又撤掉的：那段话里还有它，要再写一次。
 */
function remarks(userId) {
  const items = readRemarks(userId);
  const now = items.length ? memStore.currentEpisodes(userId, items.map((x) => x.id)) : null;
  if (!now) return NO_REMARKS;
  const rows = items.map((x) => ({ ...x, ep: now.get(x.id) }));
  const taken = rows.filter((x) => x.wrote && (!x.ep || x.ep.ai_excluded));
  let used = 0;
  const said = rows.filter(({ ep }) => ep && !ep.ai_excluded && ['active', 'provisional'].includes(ep.status || 'active'))
    .map(({ id, at, wrote, ep }) => { const mark = episodeFingerprint('remark', ep.content_raw); return { id, at, mark, waiting: mark !== wrote, episode_id: ep.id, text: ep.content_raw }; })
    .filter((x) => x.waiting || taken.length || (used += 1) <= USE_REMARKS);
  return { said, taken };
}
/** 照着写成了，按写的时候看到的记：写着的那一会儿他又说的、又撤的，留给下一趟。 */
function remarksWritten(userId, { said, taken }) {
  const wrote = new Map([...said.map((x) => [x.id, x.mark]), ...taken.map((x) => [x.id, undefined])]);
  const items = readRemarks(userId);
  if (items.length) writeRemarks(userId, items.map((x) => (wrote.has(x.id) ? { ...x, wrote: wrote.get(x.id) } : x)));
}

/** 模型关着、他不让 AI 处理、记忆暂停着，都写不了。 */
const canRewrite = (userId) => getLLMRouter().isAvailable() && !aiSharingDeclined(userId) && !isMemoryPaused(userId);

/** 今晚要不要重写：有没照着写的，或者写进去的那句后来撤掉了。 */
export function rewriteDue(userId) {
  const { said, taken } = remarks(userId);
  return (taken.length > 0 || said.some((x) => x.waiting)) && canRewrite(userId);
}

/**
 * 说了、还没照着写的几句，都写进去了是 null。tonight＝今晚真会重写。
 * @returns {{ tonight: boolean, items: Array<{ episode_id: string, text: string, at: string }> } | null}
 */
export function waitingRemarks(userId) {
  const items = remarks(userId).said.filter((x) => x.waiting).map(({ episode_id, text, at }) => ({ episode_id, text, at }));
  return items.length ? { tonight: canRewrite(userId), items } : null;
}

/** 给界面的那一份（GET /v1/memory/identity 与 /v1/memory/overview）：说了还没照着写的，多带一格 said；没有就和 getIdentity 一字不差。 */
export async function identityForPage(userId) {
  const said = waitingRemarks(userId);
  return { ...await getIdentity(userId), ...(said ? { said } : {}) };
}

// ══════════════════════════════════════════════════════════════════
//  Rule-based derivation
// ══════════════════════════════════════════════════════════════════

function buildRuleModel({ profile, goals, tasks, episodes, state, L, T }) {
  const ci = profile.core_identity || {};
  const sm = profile.semantic_memory || {};
  const dims = sm.dimensions || {};

  const strengths = deriveStrengths(ci, sm, dims, L, T);
  const weaknesses = deriveWeaknesses(sm, dims, L, T);
  const goalPrefs = deriveGoalPreferences(goals, dims, L);
  const decisionStyle = deriveDecisionStyle(ci, tasks);
  const riskTendency = deriveRiskTendency(goals, sm);
  const growthStage = deriveGrowthStage(state, sm, episodes);

  const filledDims = Object.values(dims).filter(d => d && (d.summary || (d.skills || []).length)).length;
  const evidence = {
    filled_dimensions: filledDims,
    milestones: (sm.milestone_events || []).length,
    failure_learnings: (sm.failure_learnings || []).length,
    active_goals: goals.length,
    episodes: episodes.length,
  };

  const volume = filledDims + evidence.milestones + evidence.failure_learnings + evidence.active_goals + Math.min(episodes.length, 10);
  const overall = round2(clamp(volume / 20, 0, 1));
  const confidence = {
    overall,
    growth_stage: growthStage.confidence,
    decision_style: decisionStyle.confidence,
    risk_tendency: riskTendency.confidence,
  };

  const model = {
    growth_stage: growthStage.value,
    growth_stage_label: L.stage[growthStage.value],
    decision_style: decisionStyle.value,
    decision_style_label: L.style[decisionStyle.value],
    risk_tendency: riskTendency.value,
    risk_tendency_label: L.risk[riskTendency.value],
    strengths,            // [{label, evidence_count}]
    weaknesses,           // [{label, evidence_count}]
    goal_preferences: goalPrefs, // [label]
    summary: null,        // filled by LLM refinement, if any
  };
  return { model, confidence, evidence };
}

function deriveStrengths(ci, sm, dims, L, T) {
  const out = [];
  for (const [dim, d] of Object.entries(dims)) {
    if (!d) continue;
    const score = typeof d.self_score === 'number' ? d.self_score : 0;
    const skills = d.skills || [];
    if (score >= 7 || skills.length >= 2) {
      const skillStr = T.skillParen(skills);
      out.push({ label: `${dimLabel(L, dim)}${skillStr}`, evidence_count: skills.length + (score >= 7 ? 1 : 0) });
    }
  }
  for (const d of (ci.expertise?.domains || [])) {
    if ((d.level || 0) >= 0.6) out.push({ label: d.domain, evidence_count: 2 });
  }
  for (const p of (sm.cross_dimension_patterns || [])) {
    out.push({ label: String(p), evidence_count: 1 });
  }
  return dedupeByLabel(out).slice(0, MAX_LIST);
}

function deriveWeaknesses(sm, dims, L, T) {
  const out = [];
  for (const f of (sm.failure_learnings || [])) {
    if (f?.lesson) out.push({ label: String(f.lesson).slice(0, 40), evidence_count: 1 });
  }
  for (const [dim, d] of Object.entries(dims)) {
    const score = d && typeof d.self_score === 'number' ? d.self_score : null;
    if (score != null && score > 0 && score <= 4) {
      out.push({ label: T.needsWork(dimLabel(L, dim)), evidence_count: 1 });
    }
  }
  return dedupeByLabel(out).slice(0, MAX_LIST);
}

function deriveGoalPreferences(goals, dims, L) {
  const counts = {};
  for (const g of goals) {
    const dim = g.life_wheel_dimension;
    if (dim) counts[dim] = (counts[dim] || 0) + 1;
  }
  // also weight dimensions the user invests in (has skills/summary)
  for (const [dim, d] of Object.entries(dims)) {
    if (d && (d.summary || (d.skills || []).length)) counts[dim] = (counts[dim] || 0) + 0.5;
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([dim]) => dimLabel(L, dim));
}

function deriveDecisionStyle(ci, tasks) {
  const rm = ci.cognition?.reasoning_mode;
  if (rm) {
    const map = { systematic: 'deliberate', intuitive: 'decisive', mixed: 'balanced' };
    return { value: map[rm] || 'balanced', confidence: 0.7 };
  }
  const done = tasks.filter(t => t.status === 'done').length;
  const skipped = tasks.filter(t => t.status === 'skipped').length;
  if (done + skipped >= 4) {
    const rate = done / (done + skipped);
    if (rate > 0.7) return { value: 'decisive', confidence: 0.5 };
    if (rate < 0.4) return { value: 'deliberate', confidence: 0.45 };
  }
  return { value: 'balanced', confidence: 0.3 };
}

function deriveRiskTendency(goals, sm) {
  const active = goals.length;
  const failuresEmbraced = (sm.failure_learnings || []).length;
  let value = 'balanced';
  let confidence = 0.3;
  if (active >= 3 || failuresEmbraced >= 3) { value = 'bold'; confidence = 0.5; }
  else if (active === 0 && failuresEmbraced === 0) { value = 'cautious'; confidence = 0.25; }
  return { value, confidence };
}

function deriveGrowthStage(state, sm, episodes) {
  const milestones = (sm.milestone_events || []).length;
  const trend = state?.momentum?.trend || 'flat';
  const recent = episodes.filter(e => {
    const t = e.created_at ? new Date(e.created_at).getTime() : 0;
    return t >= Date.now() - 14 * 86400000;
  }).length;

  let value = 'building';
  let confidence = 0.35;
  if (recent === 0) { value = 'plateau'; confidence = 0.4; }
  else if (milestones >= 3 && trend === 'flat') { value = 'consolidating'; confidence = 0.45; }
  else if (trend === 'up') { value = 'building'; confidence = 0.5; }
  else if (recent >= 6 && milestones <= 1) { value = 'exploring'; confidence = 0.45; }
  else if (trend === 'down') { value = 'transition'; confidence = 0.4; }
  return { value, confidence };
}

// ══════════════════════════════════════════════════════════════════
//  Damping — keep the model stable + explain every change
// ══════════════════════════════════════════════════════════════════

function applyDamping(prevModel, nextModel, nextConfidence, prevConfidence, L, T) {
  const changes = [];
  if (!prevModel) {
    changes.push(T.firstModel);
    return { model: nextModel, changes };
  }

  const out = { ...nextModel };

  // Enums: only adopt a change when the new read is confident enough; else keep prior.
  for (const [field, labelField, dict] of [
    ['growth_stage', 'growth_stage_label', L.stage],
    ['decision_style', 'decision_style_label', L.style],
    ['risk_tendency', 'risk_tendency_label', L.risk],
  ]) {
    const prevVal = prevModel[field];
    const nextVal = nextModel[field];
    if (prevVal && nextVal && prevVal !== nextVal) {
      const conf = nextConfidence?.[field] ?? 0;
      if (conf >= ADOPT_CONFIDENCE) {
        changes.push(T.enumChange(T.field(field), dict[prevVal] || prevVal, dict[nextVal] || nextVal, Math.round(conf * 100)));
      } else {
        out[field] = prevVal; // damp: hold previous value
        out[labelField] = dict[prevVal] || prevVal;
      }
    }
  }

  // Lists: merge by label, accumulate evidence, record additions/removals.
  // 上一版的标签先过 currentLabel：维度改过名的，按现在的叫法认。
  for (const field of ['strengths', 'weaknesses']) {
    const { merged, added, removed } = mergeList((prevModel[field] || []).map(it => ({ ...it, label: T.currentLabel(it.label) })), nextModel[field] || []);
    out[field] = merged;
    if (added.length) changes.push(T.listAdded(field, added.slice(0, 3)));
    if (removed.length) changes.push(T.listRemoved(field, removed.slice(0, 3)));
  }

  // goal_preferences (plain string list)
  const prevGP = (prevModel.goal_preferences || []).map(T.currentLabel);
  const nextGP = nextModel.goal_preferences || [];
  const addedGP = nextGP.filter(x => !prevGP.includes(x));
  if (addedGP.length) changes.push(T.goalPrefAdded(addedGP));

  if (!changes.length) changes.push(T.noChange);
  return { model: out, changes };
}

function mergeList(prev, next) {
  const byLabel = new Map();
  for (const it of prev) byLabel.set(it.label, { ...it });
  const added = [];
  for (const it of next) {
    if (byLabel.has(it.label)) {
      const cur = byLabel.get(it.label);
      cur.evidence_count = (cur.evidence_count || 1) + (it.evidence_count || 1);
    } else {
      byLabel.set(it.label, { ...it });
      added.push(it.label);
    }
  }
  // removals: prior labels not re-seen this round AND with weak evidence drop off
  const nextLabels = new Set(next.map(i => i.label));
  const removed = [];
  for (const [label, it] of [...byLabel]) {
    if (!nextLabels.has(label) && (it.evidence_count || 1) <= 1) {
      byLabel.delete(label);
      removed.push(label);
    }
  }
  const merged = [...byLabel.values()]
    .sort((a, b) => (b.evidence_count || 0) - (a.evidence_count || 0))
    .slice(0, MAX_LIST);
  return { merged, added, removed };
}

function dedupeByLabel(list) {
  const seen = new Set();
  const out = [];
  for (const it of list) {
    if (seen.has(it.label)) continue;
    seen.add(it.label);
    out.push(it);
  }
  return out;
}

// ══════════════════════════════════════════════════════════════════
//  Optional LLM refinement (strong model, low frequency)
// ══════════════════════════════════════════════════════════════════

function buildIdentityRefinePrompt(lang, said, last) {
  return `你是一个用户人格建模助手。基于给定的"规则草稿"和用户的语义记忆，输出对用户的精炼理解。
要求：
- 不要编造证据之外的结论；
- strengths/weaknesses 用更自然、具体的措辞（各 ≤5 条）；
- summary：2-3 句话，描述"这个人是谁、正在成为什么样的人"，温和、具体、不夸张。
${said.length ? `- said 是本人看过上一版${last ? '（last_summary）' : ''}以后说的，新的在前，on 是哪天说的：三样都照他说的改，和别的材料对不上时以他说的为准；直接写成改好以后的样子，不要写他说过什么、改了什么。\n` : ''}只输出 JSON：{"strengths":["..."],"weaknesses":["..."],"summary":"..."}
${outputLanguageDirective(lang)}`;
}

async function refineWithLLM({ model, profile, state, lang, last, said }) {
  const router = getLLMRouter();
  if (!router?.isAvailable?.()) return null;

  const sm = profile.semantic_memory || {};
  const draft = {
    growth_stage: model.growth_stage_label,
    decision_style: model.decision_style_label,
    risk_tendency: model.risk_tendency_label,
    strengths: (model.strengths || []).map(s => s.label),
    weaknesses: (model.weaknesses || []).map(w => w.label),
    goal_preferences: model.goal_preferences,
    dimensions: Object.fromEntries(Object.entries(sm.dimensions || {}).map(([k, v]) => [k, v?.summary]).filter(([, v]) => v)),
    momentum: state?.momentum?.trend_label,
    ...(said.length ? { last_summary: last, said: said.map(({ at, text }) => ({ on: at.slice(0, 10), text })) } : {}),
  };

  const res = await router.chat([
    { role: 'system', content: buildIdentityRefinePrompt(lang, said, last) },
    { role: 'user', content: JSON.stringify(draft) },
  ], { json: true, temperature: 0.4, maxTokens: 700 });

  const text = res?.content || res || '';
  let parsed;
  try { parsed = typeof text === 'string' ? JSON.parse(text) : text; } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;

  const refined = {};
  if (parsed.summary) refined.summary = String(parsed.summary).slice(0, 400);
  if (Array.isArray(parsed.strengths) && parsed.strengths.length) {
    refined.strengths = parsed.strengths.slice(0, MAX_LIST).map(s => ({ label: String(s).slice(0, 50), evidence_count: 1 }));
  }
  if (Array.isArray(parsed.weaknesses) && parsed.weaknesses.length) {
    refined.weaknesses = parsed.weaknesses.slice(0, MAX_LIST).map(s => ({ label: String(s).slice(0, 50), evidence_count: 1 }));
  }
  return Object.keys(refined).length ? refined : null;
}

export default { computeIdentity, getIdentity, identityForPage, addRemark, hasRemarks, rewriteDue, waitingRemarks };
