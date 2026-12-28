// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆列表翻页。
 *
 * 清单按记下时间从新到旧，连着写入时很多条的时间完全相同（本机连写 500 条只有 60 个不同的时刻），
 * 只按「某个时间之前」切会在分页处漏掉。所以游标记的是**上一页最后一条**：时间 + 编号，按编号接着往下取。
 * 那一条中途被删了，就从同一时刻重新给——宁可重复、不会漏，客户端按编号去重。
 *
 * 纯函数：不读盘、不认识用户。清单由调用方按同样的筛选取好（listEpisodes 的顺序就是翻页的顺序）。
 */

/** @param {{ id: string, created_at?: string|null }} ep */
export function encodeEpisodeCursor(ep) {
  return Buffer.from(JSON.stringify([String(ep.created_at || ''), String(ep.id)]), 'utf8').toString('base64url');
}

/** 认不出来回 null（路由回 400 bad_cursor）。 */
export function decodeEpisodeCursor(raw) {
  try {
    const v = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || typeof v[1] !== 'string' || !v[1]) return null;
    return { at: v[0], id: v[1] };
  } catch { return null; }
}

/**
 * @param {Array<object>} list  整份清单（新的在前）
 * @param {{ limit: number, cursor?: { at: string, id: string } | null }} opts
 * @returns {{ items: Array<object>, next_cursor: string | null }}  next_cursor 为 null＝到底了
 */
export function pageEpisodes(list, { limit, cursor = null }) {
  let start = 0;
  if (cursor) {
    const at = list.findIndex((ep) => ep.id === cursor.id);
    if (at >= 0) start = at + 1;
    else {
      const same = list.findIndex((ep) => (ep.created_at || '').localeCompare(cursor.at) <= 0);
      start = same >= 0 ? same : list.length;
    }
  }
  const items = list.slice(start, start + limit);
  const more = items.length > 0 && start + items.length < list.length;
  return { items, next_cursor: more ? encodeEpisodeCursor(items[items.length - 1]) : null };
}

/**
 * 「一共几条」只在这里数：首页、经历页、画像、记忆状态写的是同一个数（12-25；此前后两处把旧版本也算上）。
 * current＝没被新版本取代的（过期的、少用的、不让 AI 提起的都算：经历页里看得到它们），另外几样都是它的一部分；superseded 单独数。
 * @param {Array<object>} list  连旧版本在内的整份清单
 */
export function countEpisodes(list) {
  const current = list.filter((ep) => ep.status !== 'superseded');
  return {
    all: list.length,
    current: current.length,
    superseded: list.length - current.length,
    provisional: current.filter((ep) => ep.status === 'provisional').length,
    external: current.filter((ep) => ep.authority === 'external').length,
    ai_excluded: current.filter((ep) => ep.ai_excluded).length,
  };
}
