// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 标了「不让 AI 提起」的人，画像的几张名单里也不给模型。
 *
 * 标的是图鉴里那张卡。认人、找记忆、外面的 AI 那几条路早就不出他，可画像里另写着一份名字：家里有谁、兄弟姐妹、重要的人、
 * 关系网络，还有「一生」里和他一起的那几段日子。交给模型之前从这些里去掉。模型写回来的是整张名单，只有它看得见的那几位：
 * 看不见的要放回去，不然写一次就丢一次。
 *
 * 只认名单里的一行一行。写在一句话里的名字（各方面的小结、一条记忆的原文）不归这里：那要标那一条记忆。
 *
 * 只有这一份：旧树转出它，所以图鉴卡由调用方递进来。
 */

/** 点得出是谁的两种日子：伴侣、同住。名字就写在那一段上，也可能连着他的卡。 */
export const PERIOD_PEOPLE_KINDS = ['partner', 'cohabit'];

const nameOf = (p) => String((typeof p === 'string' ? p : p?.name) ?? '').trim().toLowerCase();

/**
 * 这一位藏不藏：他连着的卡、和他同名的卡（别名也算）标了「不让 AI 提起」。
 * @param {object[]} cards 这个账号的全部图鉴卡
 * @returns {(person: string | { name?: string, entity_id?: string }) => boolean}
 */
export function hiddenPeople(cards) {
  const off = cards.filter((e) => e.ai_excluded);
  const ids = new Set(off.map((e) => e.id));
  const names = new Set(off.flatMap((e) => [e.name, ...(e.aliases || [])]).map(nameOf).filter(Boolean));
  return (person) => ids.has(person?.entity_id) || names.has(nameOf(person));
}

/** 这一段日子里有他：整段不给。 */
export const hiddenPeriod = (hidden) => (p) => (p.entity_ids || []).some((id) => hidden({ entity_id: id }))
  || (PERIOD_PEOPLE_KINDS.includes(p.kind) && hidden(p.label));

/** 模型写回来的整张名单 said，把 had 里它看不见的那几位放回原来的位置。说到了他，就照说的写。 */
export function keepHidden(had, said, hidden) {
  const left = [...said];
  const kept = had.flatMap((p) => {
    const i = left.findIndex((x) => nameOf(x) === nameOf(p));
    return i >= 0 ? left.splice(i, 1) : hidden(p) ? [p] : [];
  });
  return [...kept, ...left];
}

// ── 整份画像 ──────────────────────────────────────────────────────────────────

/** 写着人名的几张名单。「一生」只有读的时候去掉：画像的写口本来就不收它。 */
const LISTS = [['core_identity', 'basics', 'family'], ['core_identity', 'basics', 'siblings'], ['core_identity', 'key_relationships'], ['semantic_memory', 'relationship_map']];
const PERIODS = ['semantic_memory', 'life', 'periods'];

/** 换掉其中一张名单，路过的几层各抄一份，原件不动。没写那一格、或者没变，原样还回去。 */
function change(box, [key, ...rest], fn) {
  const cur = box?.[key];
  const next = cur === undefined ? cur : rest.length ? change(cur, rest, fn) : fn(cur);
  return next === cur ? box : { ...box, [key]: next };
}
const without = (off) => (list) => (Array.isArray(list) && list.some(off) ? list.filter((p) => !off(p)) : list);

/** 交给模型的那一份。名单里一位都没藏，就是原来那个对象。 */
export const withoutHiddenPeople = (profile, hidden) => change(LISTS.reduce((out, at) => change(out, at, without(hidden)), profile), PERIODS, without(hiddenPeriod(hidden)));

/**
 * 模型照着那一份写回来的补丁：里面的几张名单，看不见的那几位都放回去。profile＝现在存着的。
 * 「家里有谁」「兄弟姐妹」写空就是清空（别的名单写空是没说到）：清掉的也只是它看得见的。
 */
export const keepHiddenPeople = (patch, profile, hidden) => LISTS.reduce((out, at) => {
  const had = at.reduce((box, key) => box?.[key], profile);
  if (!Array.isArray(had) || !had.some(hidden)) return out;
  return change(out, at, (said) => {
    if (Array.isArray(said)) return keepHidden(had, said, hidden);
    return at.includes('basics') ? had.filter(hidden) : said;
  });
}, patch);
