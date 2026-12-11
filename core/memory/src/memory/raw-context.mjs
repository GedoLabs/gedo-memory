// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对话上下文里的「过往对话原文」一层（MEMPALACE_COMPARISON_2026-10 §4 第 1 条：「事实做索引、原文做答案」）。
 *
 * 碎片是提炼过的，具体的数字与名字常被概括掉（「我收集 1920 年前的硬币」里没有 38 枚）。分支评测上把原文层
 * 交给答题模型之后，LongMemEval 30 题与全上下文持平（93.3%）。这一层把同样的东西交给 Gedo 自己的对话：
 *   (i)  本轮排进「相关记忆」的那几条碎片，各自出自的那一轮原话（碎片的 evidence → 原文条目）；
 *   (ii) 碎片没覆盖到的，直接按问句检索原文（关键词 + 向量）。
 * 一律按「一问一答」成对给（用户原话 + 当时的回复）。
 *
 * 纪律（用户 10-21 拍板）：
 *   · 设置「参考过往对话」（settings.reference_past_chats，缺省开）关掉就没有这一层；
 *   · 标明是**未经确认的对话原文**，不是记忆：不标 [M] 编号，用到时说「你之前在对话里提到过」；
 *   · 当前这段对话不出现在这里（它本来就在上下文里）；
 *   · 无痕对话与暂停长期记忆：buildMemoryContext 在更前面就整体返回空了，走不到这里；
 *   · 来源记忆被删 / 遗忘 / 标 AI 不可见的原话不出（raw-hidden.mjs，原文层读取时已挡）；
 *   · 外部 AI（MCP）读不到：这一层只在 buildMemoryContext 里，MCP 的 memory_search / profile_get 只走碎片。
 *
 * 开关：MEMORY_RAW_CONTEXT=off 整层关（缺省开）；MEMORY_RAW_CONTEXT_TOKENS 这一层自己的预算（缺省 1500，
 * 评测会比 3000 / 6000 / 12000）。这一层的预算不计入 TOKEN_BUDGET.total_context（那是前面各层的总额）。
 */

import {
  rawLayerEnabled, rawEntriesForRefs, groupRawTurns, listRawEntries, searchRawByKeyword, searchRawByVector, turnKeyOf,
} from './raw-layer.mjs';
import { sourceRefsOf } from './raw-hidden.mjs';
import { reciprocalRankFusion } from './retrieval/rrf.mjs';
import { relevanceConfig, relevanceCutoff, relevanceOn } from './relevance-cutoff.mjs';

/** 缺省预算（token）：与情节层（1500）同量级；评测按 3k / 6k / 12k 三档量它对答题的影响。 */
export const RAW_CONTEXT_DEFAULT_TOKENS = 1500;
/** 一对里用户原话 / 当时的回复各留多少字（原话是主角，回复只作上下文）。 */
const USER_MAX_CHARS = 800;
const ASSISTANT_MAX_CHARS = 400;
/** 直接检索原文时各路取几条。 */
const DIRECT_TOP_K = 20;
/** 直接检索时关键词路扫最近多少条原文。 */
const DIRECT_POOL = 2000;

/** `MEMORY_RAW_CONTEXT=off|0|false` 关掉整层；缺省开。 */
export function rawContextEnabled(env = process.env) {
  const v = String(env.MEMORY_RAW_CONTEXT ?? 'on').trim().toLowerCase();
  return !['off', '0', 'false', 'no'].includes(v);
}

/** 这一层的 token 预算：`MEMORY_RAW_CONTEXT_TOKENS`（非负整数），缺省 1500。 */
export function rawContextBudget(env = process.env) {
  const raw = String(env.MEMORY_RAW_CONTEXT_TOKENS ?? '').trim();
  const n = raw === '' ? NaN : Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : RAW_CONTEXT_DEFAULT_TOKENS;
}

/** 用户设置「参考过往对话」：缺省（没设过）视为开。 */
export function referencePastChatsOn(settings) {
  return settings?.reference_past_chats !== false;
}

/** 与 context-builder 同一个估算（CJK 1.5 / 其余 0.25 token 一字符），预算口径一致。 */
export function estimateTokens(text) {
  if (!text) return 0;
  let count = 0;
  for (const ch of text) count += ch.charCodeAt(0) > 127 ? 1.5 : 0.25;
  return Math.ceil(count);
}

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/**
 * 截出问句关键词附近的 n 字（B2）：块可能比 n 长，事实在块尾时从块首截就截没了。问句里的词一个都不在就从头截。
 * 词＝问句按空白与标点切开、两字以上的片段（中文整段也算一个，命中不了就退回从头截）。
 */
export function clipAround(text, query, n) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const lower = t.toLowerCase();
  const terms = String(query || '').toLowerCase().split(/[\s,.;:!?，。；：！？、"'“”‘’()（）]+/).filter((w) => w.length >= 2);
  let at = -1;
  for (const w of terms) { const i = lower.indexOf(w); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return clip(t, n);
  const start = Math.max(0, Math.min(at - Math.floor(n / 3), t.length - n));
  return `${start > 0 ? '…' : ''}${t.slice(start, start + n)}${start + n < t.length ? '…' : ''}`;
}

function renderPair(pair, ref, query = '') {
  const day = String(pair.created_at || '').slice(0, 10);
  const parts = [`- [${ref}]${day ? ` ${day}` : ''}`];
  // 长消息命中的是后面某一段（B2）：显示那一段里问句关键词附近的字，而不是从整条消息的开头截——
  // 此前命中第 3 段时，看到的是与问题无关的开头
  const focus = (role, text, max) => (pair.focus?.role === role && text.length > max && pair.focus.text
    ? `（长消息中的一段）「${clipAround(pair.focus.text, query, max)}」` : `「${clip(text, max)}」`);
  if (pair.user) parts.push(`用户：${focus('user', pair.user, USER_MAX_CHARS)}`);
  if (pair.assistant) parts.push(`当时的回复：${focus('assistant', pair.assistant, ASSISTANT_MAX_CHARS)}`);
  return parts.join(' ');
}

const HEADER = '## 过往对话原文（未经确认）\n'
  + '以下是从用户**其他对话**里找回的原话（用户说的话与当时的回复），按相关度排列。它们**不是记忆**，用户没有确认过：'
  + '只用来补充细节或核对，不要当成已确认的事实；用到时说「你之前在对话里提到过」，不要给它们标 [M] 编号。';

/**
 * @param {string} userId
 * @param {object} opts
 * @param {string} opts.query
 * @param {number[]|null} [opts.queryEmbedding]
 * @param {object[]} [opts.episodes]           本轮排进「相关记忆」的碎片（按名次）
 * @param {string|null} [opts.excludeConversationId]  当前这段对话（已在上下文里）
 * @param {number} [opts.maxTokens]
 * @returns {Promise<null | { text: string, tokens: number, count: number, wanted: number, items: object[] }>}
 */
export async function buildRawContext(userId, {
  query, queryEmbedding = null, episodes = [], excludeConversationId = null, maxTokens = rawContextBudget(),
} = {}) {
  if (!rawLayerEnabled() || !query || !(maxTokens > 0)) return null;
  const notHere = (e) => !excludeConversationId || e.conversation_id !== excludeConversationId;

  // (i) 碎片 → 它出自的那一轮
  const pairs = [];
  const seen = new Set();
  for (const ep of episodes) {
    const refs = sourceRefsOf(ep);
    if (!refs.length) continue;
    const entries = rawEntriesForRefs(userId, refs).filter(notHere);
    for (const p of groupRawTurns(entries)) {
      if (seen.has(p.key)) continue;
      seen.add(p.key);
      pairs.push({ ...p, via: 'episode', episode_id: ep.id });
    }
  }

  // (ii) 碎片没覆盖到的：直接检索原文（关键词 + 向量，同一个 RRF），命中按轮补成一问一答
  const kw = searchRawByKeyword(userId, query, { limit: DIRECT_TOP_K, pool: DIRECT_POOL }).filter(notHere);
  const vec = Array.isArray(queryEmbedding) && queryEmbedding.length
    ? searchRawByVector(userId, queryEmbedding, { topK: DIRECT_TOP_K }).filter(notHere) : [];
  let fused = reciprocalRankFusion([
    { results: vec, weight: 1.0, source: 'raw_vector' },
    { results: kw, weight: 0.8, source: 'raw_bm25' },
  ]);
  // B1 相关度截断（MEMORY_RELEVANCE_CUTOFF，缺省开）：向量路排在前面，同一条两路都捞到时留下的是带余弦的那份；只被关键词捞到的不砍
  if (vec.length && relevanceOn()) fused = relevanceCutoff(fused, { cfg: relevanceConfig() });
  if (fused.length) {
    const wanted = new Set(fused.map(turnKeyOf));
    const universe = listRawEntries(userId).filter((e) => wanted.has(turnKeyOf(e)));
    // 每一轮最先命中的那一块（fused 按名次排）：长消息渲染时对准它
    const focusOf = new Map();
    for (const e of fused) if (!focusOf.has(turnKeyOf(e))) focusOf.set(turnKeyOf(e), { role: e.role, text: e.content_raw });
    for (const p of groupRawTurns(fused, universe)) {
      if (seen.has(p.key)) continue;
      seen.add(p.key);
      pairs.push({ ...p, via: 'search', focus: focusOf.get(p.key) || null });
    }
  }
  if (!pairs.length) return null;

  // 按预算装：整对装，装不下就停（不在一句话中间切）
  const lines = [];
  const items = [];
  let tokens = estimateTokens(HEADER);
  let wanted = tokens;
  for (const p of pairs) {
    const ref = `R${items.length + 1}`;
    const line = renderPair(p, ref, query);
    const t = estimateTokens(line) + 1;
    wanted += t;
    if (tokens + t > maxTokens) continue;
    tokens += t;
    lines.push(line);
    items.push({
      ref,
      conversation_id: p.conversation_id,
      turn_id: p.turn_id,
      message_ids: p.message_ids,
      created_at: p.created_at || null,
      via: p.via,
      ...(p.episode_id ? { episode_id: p.episode_id } : {}),
    });
  }
  if (!lines.length) return null;
  const text = `${HEADER}\n${lines.join('\n')}`;
  return { text, tokens: estimateTokens(text), count: items.length, wanted, items };
}

export default { buildRawContext, rawContextEnabled, rawContextBudget, referencePastChatsOn, RAW_CONTEXT_DEFAULT_TOKENS };
