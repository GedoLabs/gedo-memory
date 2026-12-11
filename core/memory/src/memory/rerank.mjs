// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 检索结果的 LLM listwise 重排（MEMPALACE_COMPARISON_2026-10 §4 第 2 条；ASSESSMENT §8.2 第 ③ 档）。
 *
 * 分支评测里完整记忆层答对了 93.3%，但排序很乱（MRR 0.13，证据多在第 10–30 名）——今天是靠宽的答题上下文兜住的。
 * MemPalace 报告的最大一档提升正是「Haiku 对 top-20 重排」。这里给 recallEpisodes 一个可选的重排：
 * 融合 + TSS 排好之后，把前 N 条（缺省 30）交给模型按「对回答这个问题有多大用」重新排，
 * 模型只回编号顺序（memory.rerank 任务，路由 claude_fast,cheap,gedo，claude_fast 车道上走结构化输出）。
 *
 * 纪律：
 *   · **缺省关**（MEMORY_RERANK=off）：生产排序在用户批准的评测之前一点不变；评测按臂开（haiku）；
 *   · 不进对话热路径：buildMemoryContext 不调它，只有 recallEpisodes 的调用方显式要（或 env 开）才走；
 *   · 失败、超时（MEMORY_RERANK_TIMEOUT_MS，缺省 8000）、回话不合法 → 原样返回，不丢任何一条；
 *   · 模型漏掉的编号按原顺序接在后面；第 N 名之后的不动。
 */

import { getLLMRouter } from '../llm/router.mjs';

/** 缺省重排前几条。 */
export const RERANK_DEFAULT_TOP_N = 30;
/** 一条候选给模型看多少字：缺省 300；`MEMORY_RERANK_ITEM_CHARS` 可放宽到 4,000（AML 参赛叠层 R3：整条给 Sonnet 看）。 */
const ITEM_CHARS_DEFAULT = 300;
export function rerankItemChars(env = process.env) {
  const n = Math.floor(Number(env.MEMORY_RERANK_ITEM_CHARS));
  return Number.isFinite(n) && n >= 50 ? Math.min(4000, n) : ITEM_CHARS_DEFAULT;
}

/** `MEMORY_RERANK=haiku|on|llm` 开（走 memory.rerank 任务）；缺省 off。 */
export function rerankEnabled(env = process.env) {
  const v = String(env.MEMORY_RERANK ?? 'off').trim().toLowerCase();
  return ['haiku', 'on', 'llm', '1', 'true'].includes(v);
}

export function rerankTopN(env = process.env) {
  const n = Math.floor(Number(env.MEMORY_RERANK_TOP_N));
  return Number.isFinite(n) && n >= 2 ? Math.min(100, n) : RERANK_DEFAULT_TOP_N;
}

export function rerankTimeoutMs(env = process.env) {
  const n = Math.floor(Number(env.MEMORY_RERANK_TIMEOUT_MS));
  return Number.isFinite(n) && n > 0 ? n : 8000;
}

const KIND_LABEL = { raw: 'chat', record: 'record' };

function itemLine(item, i) {
  const kind = KIND_LABEL[item.kind] || 'memory';
  const day = String(item.event_time?.value || item.created_at || '').slice(0, 10);
  const text = String(item.content_raw || '').replace(/\s+/g, ' ').trim().slice(0, rerankItemChars());
  return `[${i}] (${kind})${day ? ` ${day}` : ''} ${text}`;
}

const SYSTEM = '你在给一次记忆检索的候选重新排序。给你一个问题和若干候选，每条有编号、类型（memory＝提炼过的记忆，'
  + 'chat＝过往对话原文，record＝生活记录）、日期与内容。\n'
  + '按「对回答这个问题有多大用」从高到低排出**全部**编号：能直接回答的最前，提供必要背景的其次，无关的放最后（不要丢编号）。\n'
  + '只输出 JSON：{"order":[编号,…]}，不要解释。';

/**
 * 把排好的结果里前 topN 条交给模型重排。永不抛错：任何失败都原样返回。
 * @template T
 * @param {string} query
 * @param {T[]} items
 * @param {{ topN?: number, timeoutMs?: number, router?: object }} [opts]
 * @returns {Promise<T[]>}
 */
export async function rerankCandidates(query, items, { topN = rerankTopN(), timeoutMs = rerankTimeoutMs(), router = null } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length < 2 || !String(query || '').trim()) return list;
  const head = list.slice(0, topN);
  const tail = list.slice(topN);
  const r = router || getLLMRouter();
  if (!r?.isAvailable?.()) return list;

  const messages = [
    { role: 'system', content: SYSTEM, _blocks: [{ text: SYSTEM, cache: true }] },
    { role: 'user', content: `问题：${String(query).trim()}\n\n候选：\n${head.map(itemLine).join('\n')}` },
  ];
  let timer;
  try {
    const res = await Promise.race([
      r.runTask('memory.rerank', messages, { maxTokens: 40 + head.length * 6 }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    const order = Array.isArray(res?.json?.order) ? res.json.order : null;
    if (!order) return list;
    const used = new Set();
    const reordered = [];
    for (const raw of order) {
      const i = Number(raw);
      if (!Number.isInteger(i) || i < 0 || i >= head.length || used.has(i)) continue;
      used.add(i);
      reordered.push(head[i]);
    }
    if (!reordered.length) return list;
    head.forEach((it, i) => { if (!used.has(i)) reordered.push(it); });
    return [...reordered.map((it, k) => ({ ...it, rerank_rank: k + 1 })), ...tail];
  } catch (e) {
    console.warn('[rerank] failed, keeping original order:', e?.message || e);
    return list;
  } finally {
    clearTimeout(timer);
  }
}

export default { rerankCandidates, rerankEnabled, rerankTopN, rerankTimeoutMs, RERANK_DEFAULT_TOP_N };
