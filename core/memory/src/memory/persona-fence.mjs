// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对外分身围栏 —— 归集来的东西一律不进公开面。
 *
 * 规则一句话：`origin.channel ∈ {sync, collector, forward}` 的档案与由它派生的记忆，
 * **v1 一律不进数字分身对外面（ABOUT / 公开聊天），且不受 AI 排除开关控制**。
 *
 * 为什么要单独一层而不是复用 `ai_excluded`：
 *   · `ai_excluded` 是用户对**某一条**的意愿，默认关；围栏是产品对**一整类**的承诺，
 *     不给开关。用户从没打算把邮箱里同步来的东西讲给访客听，而他不会去逐条勾选。
 *   · 归集来的内容是别人写的（邮件、聊天记录、别人发的文件）。把它讲给第三方访客，
 *     泄漏的往往不是用户自己的信息，而是**第三方的**——那不是用户能替别人同意的事。
 *
 * 实现上刻意做成「白名单式过滤」而不是「黑名单式跳过」：认不出出处的条目按**不安全**
 * 处置。围栏漏一条的代价是一次不可撤回的对外泄漏，宁可少说。
 */

import { listSources, INGESTED_CHANNELS, isPersonalChatSource } from './source-store.mjs';

/** 这个 origin 是归集渠道吗（拼错的 channel 在 normalizeOrigin 已落回 manual）。 */
export function isIngestedOrigin(origin) {
  return INGESTED_CHANNELS.has(origin?.channel);
}

/**
 * 该用户名下来源的出处索引：`{ all, ingested }`。一次读盘，供整轮装配复用。
 * 读不出来时返回 null —— 调用方据此走**保守分支**（见 filterPublicMemories）。
 */
export function sourceOriginIndex(userId) {
  try {
    const all = new Set();
    const ingested = new Set();
    for (const meta of listSources(userId)) {
      all.add(meta.id);
      // 用户自己传进来的 WhatsApp / LINE 聊天记录（12-06 B2）不是归集渠道，但同一个理由——一半以上是别人说的——
      // 由它派生的记忆一样不进对外面。隐私档那一道（private）管的是来源本身，这里管派生出来的条目。
      if (isIngestedOrigin(meta.origin) || isPersonalChatSource(meta)) ingested.add(meta.id);
    }
    return { all, ingested };
  } catch {
    return null;
  }
}

/**
 * 过滤要进对外分身的记忆条目。
 *
 * @param {string} userId
 * @param {Array<{source_id?: string|null, origin?: object}>} items
 * @returns {Array} 只剩可以对外的那些
 *
 * 剔除三种：条目自己带的 origin 是归集渠道；回链的来源是归集来的；
 * **回链到一个查不到的来源**——那一刻我们无法证明它安全，而「查不到出处就当它安全」
 * 正是这类围栏失效的标准写法。来源清单整个读不出来时同理，整体清空。
 *
 * 没有 source_id 且 origin 不是归集渠道的条目（对话里直接产生的记忆）照常放行。
 */
export function filterPublicMemories(userId, items) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const index = sourceOriginIndex(userId);
  if (index === null) return [];
  return list.filter((it) => {
    if (isIngestedOrigin(it?.origin)) return false;
    if (!it?.source_id) return true;
    return index.all.has(it.source_id) && !index.ingested.has(it.source_id);
  });
}

/** 档案检索结果的同款过滤（命中项带 source_id）。 */
export function filterPublicArchiveHits(userId, hits) {
  return filterPublicMemories(userId, hits);
}

export default { isIngestedOrigin, sourceOriginIndex, filterPublicMemories, filterPublicArchiveHits };
