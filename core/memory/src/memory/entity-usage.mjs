// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 图鉴卡的「来自哪儿、用在了哪儿」（2026-11 图鉴列表展开后的两行）。
//
// 来自：提到这张卡的记忆各是怎么来的——聊天里说的 / 照片 / 导入的资料 / 语音通话 / 自己手写的。
// 用在了：最近哪几次对话里，智伴真的把这张卡（或它名下的记忆）带进了回答——读的是助手消息上落库的
//   `metadata.memory_used`（entities[].id 是被带进去的卡，items[].id 是被带进去的记忆）。
//
// 没有反向索引，按需现扫：只看最近动过的若干条对话，一张卡展开时才调一次。只有前台对话的回合写
// memory_used，后台办的事、例行任务不写，所以它们不会出现在「用在了」里。
// 纯函数、不碰 store：路由把数据递进来。本文件在 core/memory/src/memory/ 有一份同样的。

/** 记忆的 source → 界面上的五类。 */
const SOURCE_GROUP = {
  chat: 'chat', auto_extract: 'chat', review: 'chat',
  image: 'photo',
  import: 'import',
  voice: 'voice',
  text: 'manual',
};

const MAX_CONVERSATIONS = 40;
const MAX_USED = 3;

/**
 * @param {object} a
 * @param {string} a.entityId
 * @param {object[]} a.episodes        这个人的记忆（已含 entity_ids / source）
 * @param {object[]} a.conversations   这个人的会话行（id / title / updated_at）
 * @param {(conversationId: string) => object[]} a.messagesOf
 */
export function entityUsage({ entityId, episodes = [], conversations = [], messagesOf }) {
  const mine = episodes.filter((ep) => Array.isArray(ep.entity_ids) && ep.entity_ids.includes(entityId));
  const sources = { chat: 0, photo: 0, import: 0, voice: 0, manual: 0, other: 0 };
  for (const ep of mine) sources[SOURCE_GROUP[ep.source] || 'other'] += 1;
  const episodeIds = new Set(mine.map((ep) => ep.id));

  const recent = [...conversations]
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    .slice(0, MAX_CONVERSATIONS);
  const used = [];
  for (const conv of recent) {
    let rows = [];
    try { rows = messagesOf(conv.id) || []; } catch { rows = []; }
    let at = null;
    for (const m of rows) {
      const mu = m?.metadata?.memory_used;
      if (!mu || m.role !== 'assistant') continue;
      const hit = (Array.isArray(mu.entities) && mu.entities.some((e) => e?.id === entityId))
        || (Array.isArray(mu.items) && mu.items.some((it) => episodeIds.has(it?.id)));
      if (hit && (!at || String(m.created_at) > at)) at = String(m.created_at);
    }
    if (at) used.push({ conversation_id: conv.id, title: conv.record_title || conv.title || null, at });
  }
  used.sort((a, b) => b.at.localeCompare(a.at));
  return { total: mine.length, sources, used: used.slice(0, MAX_USED) };
}
