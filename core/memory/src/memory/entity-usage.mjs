// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 图鉴卡的「提及几次」「来自哪儿」「用在了哪儿」。
//
// 提及：提到这张卡的记忆有几条——连着这张卡的，或者正文里写着它名字（或别名）的；网页图鉴「按时期」也是这个读法。
//   卡上的数、卡下面「相关记忆」列的、「来自」数的都是同一份（12-25）。此前卡上写的是 interaction_count，只有从对话里记下的
//   才加，手写的、导进来的不算，于是写着「提及 0 次」。库里那个数照旧存着：排先后、访客来过一次都用它。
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
 * 正文里写着这个名字吗（名字、正文都已小写；先给名字，再一条条给正文）。中文按子串；纯拉丁字母 / 数字的名字要求词边界——
 * 否则「Al」会数进每一条带 also 的碎片，「Mia」会数进 Miami。
 */
export function mentionsName(key) {
  if (!/^[a-z0-9 .'-]+$/.test(key)) return (text) => text.includes(key);
  const word = new RegExp(`(^|[^a-z0-9])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`);
  return (text) => text.includes(key) && word.test(text);
}

/** 一张卡的名字和别名，小写、两个字起（一个字的太容易撞上别的词）。 */
const namesOf = (card) => [card?.name, ...(Array.isArray(card?.aliases) ? card.aliases : [])]
  .map((n) => String(n || '').trim().toLowerCase()).filter((n) => n.length >= 2);

/** 一条记忆备好拿来比：连着哪几张卡、小写的正文。 */
const rowOf = (ep) => ({ ep, ids: Array.isArray(ep.entity_ids) ? ep.entity_ids : [], text: String(ep.content_raw || '').toLowerCase() });
const mentions = (card) => {
  const names = namesOf(card).map(mentionsName);
  return (row) => row.ids.includes(card.id) || names.some((says) => says(row.text));
};

/** 提到这张卡的是哪几条，顺序照给进来的。 */
export function episodesOfCard(card, episodes) {
  return episodes.map(rowOf).filter(mentions(card)).map((row) => row.ep);
}

/** 出门的卡：interaction_count 换成提到它的记忆有几条。 */
export function withMentions(cards, episodes) {
  const rows = episodes.map(rowOf);
  return cards.map((card) => ({ ...card, interaction_count: rows.filter(mentions(card)).length }));
}

/**
 * @param {object} a
 * @param {{ id: string, name?: string, aliases?: string[] }} a.card
 * @param {object[]} a.episodes        这个人的记忆（已含 entity_ids / source）
 * @param {object[]} a.conversations   这个人的会话行（id / title / updated_at）
 * @param {(conversationId: string) => object[]} a.messagesOf
 */
export function entityUsage({ card, episodes = [], conversations = [], messagesOf }) {
  const mine = episodesOfCard(card, episodes);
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
      const hit = (Array.isArray(mu.entities) && mu.entities.some((e) => e?.id === card.id))
        || (Array.isArray(mu.items) && mu.items.some((it) => episodeIds.has(it?.id)));
      if (hit && (!at || String(m.created_at) > at)) at = String(m.created_at);
    }
    if (at) used.push({ conversation_id: conv.id, title: conv.record_title || conv.title || null, at });
  }
  used.sort((a, b) => b.at.localeCompare(a.at));
  return { total: mine.length, sources, used: used.slice(0, MAX_USED) };
}
