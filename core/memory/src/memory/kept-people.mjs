// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「对 AI 隐藏」的人，没了人物卡接着不给。
 *
 * 开关在人物卡上，认正文靠卡上的名字：卡一删，名字没处查，写着他的又给得出去。所以卡没了的那一刻把名字留下，
 * 一张卡一行：keptPeople { user_id, card_id, name, aliases }。留到你放开为止：在名单里放开，或者卡还在、把隐藏关掉。
 *
 * 名单两边都要认：认人的地方拿到的「全部图鉴卡」里混着这几位（withKept），样子就是一张标着隐藏的人物卡，判法不用另写。
 * 只有这一份：旧树的 lib/store.mjs 和新树的 store.slice.mjs 都调它，它不读库。
 */

const LOCKED = '⟨sealed⟩';   // 没有钥匙时读到的占位（lib/vault-codec.mjs 的 SENTINEL）：不当名字留
const namesOf = (p) => [p?.name, ...(Array.isArray(p?.aliases) ? p.aliases : [])].map((n) => String(n ?? '').trim()).filter((n) => n && n !== LOCKED);

/** 标着隐藏的人物卡：别的卡标了隐藏，只是不拿那张卡，不按名字认。 */
export const isHiddenPerson = (card) => card?.ai_excluded === true && (card.entity_type ?? 'person') === 'person';

const rowOf = (card_id, names) => { const [name, ...aliases] = [...new Set(names)]; return name ? { card_id, name, aliases } : null; };

/**
 * 一张卡变了以后，留着的那一行该是什么。
 * @param {object|null} before 变之前的卡
 * @param {object|null} after  变之后的卡；删了是 null
 * @param {object|null} row    现在留着的那一行
 * @returns {object|null} 要留的 { card_id, name, aliases }；null＝不留
 */
export function keptAfterChange(before, after, row) {
  const names = [...(isHiddenPerson(before) ? namesOf(before) : []), ...namesOf(row)];
  if (!after) return rowOf(before?.id ?? row?.card_id, names);
  if (before?.ai_excluded === true && after.ai_excluded !== true) return null;   // 你把隐藏关掉了
  if (!isHiddenPerson(after)) return rowOf(after.id, names);
  const onCard = namesOf(after);
  return rowOf(after.id, names.filter((n) => !onCard.includes(n)));
}

/**
 * source 并进 target：两边有一个是隐藏的，并完的就是隐藏的。并完还是人物卡的，直接标在卡上；不是的，把名字留下。
 * @param {{ source, target, merged }} cards 前两张是并之前的，merged 是并完的
 * @param {{ source: object|null, target: object|null }} rows 两张各自留着的那一行
 * @returns {{ hide: boolean, row: object|null }} hide＝并完的那张要标上隐藏；row＝并完以后要留的（source 那一行总是去掉）
 */
export function keptAfterMerge({ source, target, merged }, rows = {}) {
  const names = [source, target].flatMap((c) => (isHiddenPerson(c) ? namesOf(c) : [])).concat(namesOf(rows.source), namesOf(rows.target));
  if (!names.length && !isHiddenPerson(source) && !isHiddenPerson(target)) return { hide: false, row: null };
  const person = (merged.entity_type ?? 'person') === 'person';
  const onCard = person ? namesOf(merged) : [];
  return { hide: person, row: rowOf(merged.id, names.filter((n) => !onCard.includes(n))) };
}

/** 全部图鉴卡，加上没了卡、还留着名字的那几位。 */
export const withKept = (cards, rows) => (rows.length
  ? [...cards, ...rows.map((r) => ({ id: r.card_id, entity_type: 'person', name: r.name, aliases: r.aliases || [], ai_excluded: true }))] : cards);

/** 给你自己看的名单：卡还在、还标着隐藏的不列（在卡上看得见、关得掉）。名字读不出来是 null。 */
export function keptForOwner(rows, cards) {
  const onCard = new Set(cards.filter(isHiddenPerson).map((c) => c.id));
  return rows.filter((r) => !onCard.has(r.card_id)).map((r) => ({ id: r.card_id, name: namesOf(r)[0] ?? null }));
}
