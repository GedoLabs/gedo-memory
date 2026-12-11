// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * A 类「结构化记忆」探测器（T3）——别家工具已经整理好的记忆清单。
 *
 * 典型来源：MemoryPlugin 之类的记忆层导出、ChatGPT「管理记忆」列表、其他
 * 个人记忆工具的 JSON。这类东西**已经是成品**，再喂给 LLM 提取一遍是拿模型
 * 去重写人家的结论——又贵又可能失真。所以它绕开提取漏斗，直接映射进确认队列。
 *
 * ── 与消息数组的分界 ───────────────────────────────────────────────────────
 * 判据是**有没有 role**：会话消息必带 role/sender/author（见 chat/generic.mjs 的
 * isMessageArray），记忆条目是无主语的独立陈述。带 role 的一律让给会话探测器，
 * 避免把聊天记录误当成记忆清单直接入库（那会跳过提取、把原始对话灌进记忆层）。
 *
 * ── 刻意不做的 ─────────────────────────────────────────────────────────────
 * **不从粘贴文本自动探测**。任何一段多行文本都长得像"清单"，自动识别会把用户
 * 粘的普通笔记劫持成记忆直接入库。粘贴路径要走显式的界面开关（「这是一份记忆
 * 清单」），未做。
 */

import { normalizeTags } from '../../../memory/types.mjs';

/** 记忆正文可能的字段名，按可信度排序。 */
const TEXT_KEYS = ['content', 'memory', 'text', 'value', 'body', 'fact', 'statement'];
/** 出现任一即判定为会话消息，让给 chat/generic.mjs。 */
const ROLE_KEYS = ['role', 'sender', 'author'];
/** 包一层时常见的容器字段名。 */
const WRAPPER_KEYS = ['memories', 'items', 'data', 'records', 'results', 'entries', 'list'];

/** 单条记忆的合理长度上限——超过这个长度的更像文档段落，不是一条记忆。 */
const MAX_ITEM_CHARS = 1200;
/** 一次最多收多少条，防超大导出把确认队列灌爆（其余截断，调用方负责告知）。 */
export const MAX_MEMORY_ITEMS = 2000;

function textOf(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  for (const k of TEXT_KEYS) {
    const v = item[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function hasRole(item) {
  if (!item || typeof item !== 'object') return false;
  return ROLE_KEYS.some((k) => typeof item[k] === 'string' && item[k].trim());
}

function tagsOf(item) {
  if (!item || typeof item !== 'object') return [];
  const raw = item.tags ?? item.labels ?? item.categories;
  // 别家的导出把标签写成 `"工作, 合作"` 一整串是常事（我们自己的模型都会这么干，
  // 见 memory/types.mjs 的 normalizeTags）。原先这里是 `Array.isArray ? … : []`，
  // 于是那条记忆的标签**一条不剩地消失**，界面上还什么都不说 —— 而这是用户
  // 自己的数据，我们只是搬运。拆开比丢掉诚实。
  return normalizeTags(raw).slice(0, 8);
}

function timeOf(item) {
  if (!item || typeof item !== 'object') return null;
  for (const k of ['created_at', 'createdAt', 'create_time', 'timestamp', 'date', 'updated_at']) {
    const v = item[k];
    if (typeof v === 'number') return new Date(v > 1e12 ? v : v * 1000).toISOString();
    if (typeof v === 'string') { const t = Date.parse(v); if (t) return new Date(t).toISOString(); }
  }
  return null;
}

/**
 * 数组是否像记忆清单：元素多为「无 role 的短陈述」。
 * 门槛取 0.8 而非 detectConversations 的 0.6——直接入库的东西宁可漏判走提取，
 * 也不能误判把对话灌进记忆层。
 */
function isMemoryArray(arr) {
  if (!Array.isArray(arr) || !arr.length) return false;
  const sample = arr.slice(0, 50);
  let good = 0;
  for (const it of sample) {
    if (hasRole(it)) return false;           // 一条带 role 就整体让给会话探测器
    const t = textOf(it);
    if (t && t.length <= MAX_ITEM_CHARS) good += 1;
  }
  return good >= Math.max(1, Math.ceil(sample.length * 0.8));
}

/** @returns {boolean} */
export function looksLikeMemoryList(json) {
  return !!findMemoryArray(json);
}

function findMemoryArray(json, depth = 0) {
  if (depth > 4 || !json) return null;
  if (isMemoryArray(json)) return json;
  if (Array.isArray(json)) return null;      // 是数组但没通过判定 → 不再往下钻
  if (typeof json !== 'object') return null;
  // 先看常见容器字段，再遍历其余值
  for (const k of WRAPPER_KEYS) {
    if (k in json) {
      const found = findMemoryArray(json[k], depth + 1);
      if (found) return found;
    }
  }
  for (const [k, v] of Object.entries(json)) {
    if (WRAPPER_KEYS.includes(k)) continue;
    const found = findMemoryArray(v, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * @param {unknown} json
 * @returns {{items: Array<{content:string, tags:string[], created_at:string|null}>, truncated:boolean}}
 *          items 为空表示没探测到。
 */
export function parseMemoryList(json) {
  const arr = findMemoryArray(json);
  if (!arr) return { items: [], truncated: false };
  const items = [];
  const seen = new Set();
  for (const raw of arr) {
    const content = textOf(raw);
    if (!content || content.length > MAX_ITEM_CHARS) continue;
    const key = content.toLowerCase();
    if (seen.has(key)) continue;             // 同文去重（导出包常有重复条目）
    seen.add(key);
    items.push({ content, tags: tagsOf(raw), created_at: timeOf(raw) });
    if (items.length >= MAX_MEMORY_ITEMS) return { items, truncated: arr.length > MAX_MEMORY_ITEMS };
  }
  return { items, truncated: false };
}
