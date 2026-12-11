// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 关键词打分——与 `searchEpisodes`（memory-file.service.mjs）同一条公式，给不走 episodes 文件的
 * 检索路用（原文层 raw-layer.mjs、记录路 record-recall.mjs）。三档信号从强到弱：
 * 整句子串 +10 > 标签命中 +4 > 正文 token 覆盖率 ×3。切分同源（tokenizeForSearch），
 * 否则同一个问句在不同的路上「命中」的含义不一样，RRF 融合时谁排前面就成了切词器的偶然。
 */

import { tokenizeForSearch } from './memory-file.service.mjs';
import { anchorPoints } from './keyword-boost.mjs';

/**
 * 问句预处理一次，逐条打分时复用。
 * anchors / boost：专名与引号加权（keyword-boost.mjs，MEMORY_KEYWORD_BOOST），没传＝不加权（缺省）。
 */
export function prepareKeywordQuery(query, { anchors = null, boost = null } = {}) {
  const q = String(query || '').toLowerCase().trim();
  return { q, tokens: q ? tokenizeForSearch(q) : new Set(), anchors: anchors && boost ? anchors : null, boost };
}

/**
 * @param {{ q: string, tokens: Set<string> }} prepared
 * @param {string} content
 * @param {string[]} [tags]
 * @returns {number} 0 = 不命中
 */
export function keywordScore(prepared, content, tags = []) {
  const { q, tokens, anchors, boost } = prepared || {};
  if (!q) return 0;
  const text = String(content || '').toLowerCase();
  // 专名 / 引号命中（开关开着才有 anchors）：图鉴别名因此能把字面没撞上的条目带进来
  const bonus = anchors ? anchorPoints(anchors, text, boost).points : 0;
  // 问句里一个可用 token 都没有（纯标点 / 纯停用字）→ 退回子串（与 searchEpisodes 同）
  if (!tokens?.size) return (text.includes(q) ? 10 : 0) + bonus;
  const tagList = (tags || []).map((t) => String(t).toLowerCase());
  let score = 0;
  if (text.includes(q)) score += 10;
  for (const t of tagList) if (t === q || q.includes(t) || t.includes(q)) score += 4;
  const docTokens = tokenizeForSearch(`${text} ${tagList.join(' ')}`);
  let hit = 0;
  for (const tok of tokens) if (docTokens.has(tok)) hit += 1;
  if (hit) score += (hit / tokens.size) * 3;
  return score + bonus;
}

/**
 * 对一组条目打分并排好（命中的才留）。
 * @template T
 * @param {T[]} items
 * @param {string} query
 * @param {(item: T) => { content: string, tags?: string[] }} textOf
 * @param {number} limit
 * @param {{ anchors?: object|null, boost?: object|null }} [opts] 专名与引号加权（缺省不加）
 * @returns {T[]}
 */
export function rankByKeyword(items, query, textOf, limit, { anchors = null, boost = null } = {}) {
  const prepared = prepareKeywordQuery(query, { anchors, boost });
  if (!prepared.q) return [];
  const scored = [];
  for (const item of items || []) {
    const { content, tags } = textOf(item);
    const score = keywordScore(prepared, content, tags);
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(0, limit)).map((x) => x.item);
}

export default { prepareKeywordQuery, keywordScore, rankByKeyword };
