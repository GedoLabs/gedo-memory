// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 名字 → 现有的卡：先认名字或别名一字不差的，再认互相包含的，都按卡给的先后取头一张。
 * store.slice.mjs 的 matchEntityByName 和「等你确认」（ops/waiting.mjs 的 entity_ids）用这一份；旧存储
 * 里还有一份一样的 对拍。
 * 要认一串名字的，先 `nameFinder(cards)` 再一个个问：卡只看一遍。
 */
const norm = (v) => String(v || '').toLowerCase().trim();

/** @param {object[]} cards 这个人的卡（normalizeEntity 出来的样子） @returns {(name: string) => object|null} */
export function nameFinder(cards) {
  const all = cards.map((card) => ({ card, name: norm(card.name), also: (card.aliases || []).map(norm) }));
  const near = (n, q) => Boolean(n) && (n.includes(q) || q.includes(n));
  return (name) => {
    const q = norm(name);
    if (!q) return null;
    const hit = all.find((x) => x.name === q || x.also.includes(q)) || all.find((x) => near(x.name, q) || x.also.some((a) => near(a, q)));
    return hit?.card ?? null;
  };
}
