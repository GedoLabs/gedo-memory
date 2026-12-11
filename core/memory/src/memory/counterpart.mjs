// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对方是个真人：一轮对话的另一方不是 AI，而是一个有名字的人
 *（和朋友的聊天、两个人的对话转写）。此前逐轮抽取只读用户自己那句，对方说的关于他自己的事要么没人记，要么被写成「我…」
 * 混进用户本人的事实里。
 *
 * 调用方在 `_postProcessTurn(…, { counterpart: { name, text } })` 里声明（**只有确知对方是人时才给**——不能按数据集名或
 * 「看起来像人话」去猜）：
 *   · 抽取提示多一段：对方这一轮说了什么；他说的关于他自己的事用第三人称、以名字开头写，稳定属性走 entity_fact；
 *   · 落库时：对方已有人物卡（名字 / 别名逐字对上）就挂上、照常分级；还没有就一律进待确认、带人物行——收下那一刻才建卡。
 */
import { Store } from '../lib/store.mjs';

const store = Store();
const NAME_MAX = 40;
const TEXT_MAX = 4000;

/** @returns {{ name: string, text: string } | null} */
export function normalizeCounterpart(cp) {
  const name = String(cp?.name || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  const text = String(cp?.text || '').trim().slice(0, TEXT_MAX);
  return name && text ? { name, text } : null;
}

/** 抽取提示里那一段（放在缓存断点之后）。名字照原文，不翻译。 */
export function counterpartPromptBlock(cp) {
  if (!cp) return '';
  return `\n\n这一轮的对方是一个真人：${cp.name}（不是 AI）。${cp.name} 这一轮说的话在用户消息后面。${cp.name} 说的关于他 / 她自己的事也要整理：`
    + `kind=memory 时 content 用第三人称、以「${cp.name}」开头写，entity_names 填 ["${cp.name}"]；稳定的属性（职业、住在哪、家人、喜好）用 entity_fact，entity_name 填「${cp.name}」。`
    + `关于 ${cp.name} 的条目不受下面「第一人称口吻」的要求约束；用户本人说的事照旧用第一人称。evidence_span 照抄谁说的原话都可以。`;
}

const FIRST_PERSON = /^(i|i'm|i've|i'd|my|me|我|私)\b|^我|^私/i;

/** 这条抽出来的是不是在说对方：正文以他的名字开头，或点名了他且不是第一人称。 */
export function aboutCounterpart(ext, cp) {
  if (!cp || !ext) return false;
  const name = cp.name.toLowerCase();
  const content = String(ext.content || '').trim();
  if (content.toLowerCase().startsWith(name)) return true;
  const named = (Array.isArray(ext.entity_names) ? ext.entity_names : []).some((n) => String(n).trim().toLowerCase() === name);
  return named && !FIRST_PERSON.test(content);
}

/** 名字或别名逐字对上的人物卡（不用 matchEntityByName 的子串匹配：「Mel」不该挂到「Melanie」上）。 */
export function exactPersonCard(userId, name) {
  const n = String(name || '').trim().toLowerCase();
  if (!userId || !n) return null;
  let all = [];
  try { all = store.listEntities(userId) || []; } catch { return null; }
  return all.find((e) => (e.entity_type || 'person') === 'person' && !e.ai_excluded
    && (String(e.name || '').trim().toLowerCase() === n
      || (Array.isArray(e.aliases) && e.aliases.some((a) => String(a).trim().toLowerCase() === n)))) || null;
}

export default { normalizeCounterpart, counterpartPromptBlock, aboutCounterpart, exactPersonCard };
