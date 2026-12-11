// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 可查索引：常驻层末尾一小段「还有什么可查」。
 *
 * 吸纳自 Agent Memory Repo 的 MEMORY.md：常驻的不只是事实，还有指向其余部分的目录。
 * Gedo 的常驻层（画像 / 状态 / 叙事）只讲「你是谁」，模型并不知道你有哪些人物卡、哪些资料集、
 * 记着哪几类生活记录——于是问到「小雨最近怎么样」时它只能靠检索碰运气，或者干脆凭印象答。
 * 这里列出名字，让它知道该去查，而不是去猜。
 *
 * 只列名字，不列内容；全部由服务端从结构化数据算，不经模型写，所以没有注入面。
 * 「不让 AI 碰」的人物卡不列（ai_excluded，与检索、注入同一条规矩）。预算 ≤ 120 token，超了从尾部收。
 * 暂停记忆 / 无痕对话时整个常驻层都不出（上游 buildMemoryContext 先返回空），这里不再重复判。
 */

import { Store } from '../lib/store.mjs';
import { listCollections } from './collection-store.mjs';

const store = Store();

export const LOOKUP_INDEX_MAX_TOKENS = 120;
const MAX_PER_LIST = 8;

const COPY = {
  en: {
    head: '## What else you can look up',
    lead: "These exist in the user's memory but aren't shown above. When a question touches one, look it up with your memory tools instead of answering from impression.",
    people: 'People and places', collections: 'Document collections', records: 'Life records', sep: ', ',
  },
  zh: {
    head: '## 还可以查的',
    lead: '下面这些在用户的记忆里，但上文没有展开。问题涉及其中某项时，用记忆工具去查，不要凭印象回答。',
    people: '人物与地点', collections: '资料集', records: '生活记录', sep: '、',
  },
  ja: {
    head: '## ほかに調べられるもの',
    lead: 'ユーザーの記憶にはありますが、上には展開していないものです。質問がどれかに関わるときは、印象で答えずに記憶のツールで調べてください。',
    people: '人物と場所', collections: '資料コレクション', records: '生活の記録', sep: '、',
  },
};

/**
 * 与 context-builder 的 estimateTokens 同一公式（非 ASCII 1.5、ASCII 0.25）。不从那边 import：
 * context-builder 要 import 这里，反过来就成环。
 */
function estimateTokens(text) {
  let n = 0;
  for (const ch of String(text || '')) n += ch.charCodeAt(0) > 127 ? 1.5 : 0.25;
  return Math.ceil(n);
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);

function topEntities(userId) {
  let rows = [];
  try { rows = store.listEntities(userId) || []; } catch { rows = []; }
  return rows
    .filter((e) => e && !e.ai_excluded && clean(e.name))
    // 写得越多的卡越常被问到：先按事实条数，再按最近更新
    .sort((a, b) => (b.facts?.length || 0) - (a.facts?.length || 0)
      || String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    .slice(0, MAX_PER_LIST)
    .map((e) => clean(e.name));
}

function collectionNames(userId) {
  let rows = [];
  try { rows = listCollections(userId) || []; } catch { rows = []; }
  return rows.filter((c) => c && !c.system && clean(c.name)).slice(0, MAX_PER_LIST).map((c) => clean(c.name));
}

function recordTypeNames(userId) {
  let rows = [];
  try { rows = store.listRecordTypes(userId, { includeArchived: false }) || []; } catch { rows = []; }
  return rows.filter((r) => r && clean(r.name)).slice(0, MAX_PER_LIST).map((r) => clean(r.name));
}

/**
 * @param {string} userId
 * @param {{ lang?: 'en'|'zh'|'ja', maxTokens?: number }} [opts]
 * @returns {string} 没有可列的就是空串
 */
export function renderLookupIndex(userId, { lang = 'en', maxTokens = LOOKUP_INDEX_MAX_TOKENS } = {}) {
  const c = COPY[lang] || COPY.en;
  const groups = [
    [c.people, topEntities(userId)],
    [c.collections, collectionNames(userId)],
    [c.records, recordTypeNames(userId)],
  ].filter(([, names]) => names.length);
  if (!groups.length) return '';

  const render = (gs) => [c.head, c.lead, ...gs.map(([label, names]) => `- ${label}: ${names.join(c.sep)}`)].join('\n');
  // 超预算从尾部收：先砍每组最后一个名字，砍到一组空了就整组拿掉
  const working = groups.map(([label, names]) => [label, [...names]]);
  let text = render(working);
  while (estimateTokens(text) > maxTokens && working.length) {
    const last = working[working.length - 1];
    last[1].pop();
    if (!last[1].length) working.pop();
    text = working.length ? render(working) : '';
  }
  return text;
}
