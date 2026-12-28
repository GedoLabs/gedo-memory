// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 图鉴底下那句「妈妈提过好几回，给她立一张？」（1.0「记忆」图 82；12-25）。规则判，不调模型；纯函数。
 *
 * 名字从三处来：夜里整理提过的建卡建议、画像里写着的重要关系、正文里你对家里人的称呼。
 * 近 60 天至少三条记忆提到、图鉴里还没有 TA、这张卡你没定过（收下、撤销、说过「不用」都算定过），才提。
 * 给进来的不能有「不让 AI 提起」的：这句是智伴说出来的。模拟人生里的不数。
 */
import { mentionsName } from '../src/memory/entity-usage.mjs';
import { ENTITY_SUGGEST_MAX_EVIDENCE, isNonPersonRelationship } from '../src/memory/entity-registry.mjs';

const RECENT_MS = 60 * 86400000;
const MIN_MENTIONS = 3;

/** 别人家的不算：「他妈妈」「朋友的爸爸」「her mom」「彼の母」，也不算「当妈妈」。 */
const NOT_MINE = String.raw`(?<![他她它你您老当做准]|成为|朋友|同学|同事|客户|邻居|孩子|学生|(?<!我|我们|咱|咱们)的|(?<!私|僕|俺|うち)の|\b(?:his|her|their|your|a|an|the|single|working|new)\s|['’]s\s)`;
/** 日文的「母」「夫」单独成词才算：「父母」「大丈夫」「母の日」不算。 */
const alone = (w) => String.raw`(?<!\p{sc=Han})(?:${w})(?!\p{sc=Han}|の日)`;
const kin = (id, she, [zh, en, ja], words) => ({
  id, she, name: { zh, en, ja },
  is: new RegExp(`^(?:my )?(?:${words})$`, 'iu'), says: new RegExp(`${NOT_MINE}(?:${words})`, 'iu'),
});
/** 家里人：几种叫法说的是同一个人。兄弟姐妹不在里面：可能不止一个，也常是宠物的名字。 */
const KIN = [
  kin('mother', true, ['妈妈', 'Mom', 'お母さん'], String.raw`妈妈|妈咪|老妈|母亲(?!节)|(?<=我)妈|お?母さん|${alone('母親?')}|\b(?:mom|mommy|mum|mother)\b(?!['’]s day)`),
  kin('father', false, ['爸爸', 'Dad', 'お父さん'], String.raw`爸爸|老爸|父亲(?!节)|(?<=我)爸|お?父さん|${alone('父親?')}|\b(?:dad|daddy|father)\b(?!['’]s day)`),
  kin('wife', true, ['老婆', 'Wife', '妻'], String.raw`老婆(?!婆|饼)|妻子|${alone('妻')}|\bwife\b`),
  kin('husband', false, ['老公', 'Husband', '夫'], String.raw`老公(?!公)|(?<!大)丈夫|${alone('夫|旦那')}|旦那さん|\bhusband\b`),
  kin('daughter', true, ['女儿', 'Daughter', '娘'], String.raw`女儿|闺女|${alone('娘')}|\bdaughter\b`),
  kin('son', false, ['儿子', 'Son', '息子'], String.raw`儿子|息子|\bson\b`),
  kin('grandmother', true, ['奶奶', 'Grandma', '祖母'], String.raw`奶奶|おばあちゃん|${alone('祖母')}|\b(?:grandma|grandmother)\b`),
  kin('grandfather', false, ['爷爷', 'Grandpa', '祖父'], String.raw`爷爷|おじいちゃん|${alone('祖父')}|\b(?:grandpa|grandfather)\b`),
  kin('maternal_grandmother', true, ['外婆', 'Grandma', '祖母'], '外婆|姥姥'),
  kin('maternal_grandfather', false, ['外公', 'Grandpa', '祖父'], '外公|姥爷'),
];

const SAY = {
  zh: (name, k) => `${name}${/[a-z0-9]$/i.test(name) ? ' ' : ''}提过好几回，${k ? `给${k.she ? '她' : '他'}立一张` : '要立一张吗'}？`,
  en: (name, k) => `You've mentioned ${k ? `your ${k.name.en.toLowerCase()}` : name} a few times. Make a card${k ? ` for ${k.she ? 'her' : 'him'}` : ''}?`,
  ja: (name) => `${name}の話が何度か出てきました。カードを作りますか？`,
};

const norm = (s) => String(s ?? '').trim().toLowerCase();
const kinOf = (word) => KIN.find((k) => k.is.test(norm(word))) ?? null;
/** 「妈妈」「老妈」「母亲」是同一个人。 */
const who = (name) => kinOf(name)?.id ?? norm(name);
const isSim = (ep) => ep.nature === 'sim' || (ep.tags || []).some((t) => t === 'sim' || t === 'parallel_life');
/** 还没定过的建卡建议：待确认的，和放过期了的。 */
export const isOpen = (capture) => capture.status === 'pending' || capture.status === 'expired';
/** 建卡建议写的是谁。 */
export const nameOf = (capture) => String(capture.payload?.name || capture.payload?.entity_name || '').trim();

/**
 * 能提的人，提得最多的在前。
 * @param {{ episodes: object[], captures: object[], profile: object, cards: object[], cardOf: (name: string) => object|null, lang: 'zh'|'en'|'ja', now?: number }} a
 *   captures＝全部建卡建议（kind entity_suggest），定过的、没定的、过期的都要；cardOf＝收下时用来认卡的那个找法
 * @returns {Array<{ name: string, text: string, evidence_count: number, episode_ids: string[] }>}
 */
export function suggestPeople({ episodes, captures, profile, cards, cardOf, lang, now = Date.now() }) {
  const settled = new Set(captures.filter((c) => !isOpen(c)).map((c) => who(nameOf(c))));
  const core = profile?.core_identity || {};
  const people = [...(profile?.semantic_memory?.relationship_map || []), ...(core.key_relationships || [])]
    .map((p) => (typeof p === 'string' ? { name: p } : p)).filter((p) => !isNonPersonRelationship(p, { cardOf }));
  // 家里人已经有卡、或者知道叫什么了，就不再按称呼提：卡叫「李秀英」、关系写着妈妈，不会再问「妈妈」
  const known = new Set([...cards.flatMap((c) => [c.name, c.relation, ...(c.aliases || [])]), ...people.map((p) => p.relation)].map(kinOf).filter(Boolean).map((k) => k.id));

  const rows = episodes.filter((ep) => Date.parse(ep.created_at) >= now - RECENT_MS && !isSim(ep))
    .map((ep) => ({ id: ep.id, raw: String(ep.content_raw || ''), text: norm(ep.content_raw) }));
  const out = new Map();
  for (const name of [
    ...captures.filter((c) => isOpen(c) && (c.payload?.entity_type || 'person') === 'person').map(nameOf),
    ...people.map((p) => String(p.name || '').trim()),
    ...KIN.map((k) => k.name[lang]),
  ]) {
    const key = who(name); const k = kinOf(name);
    if ((!k && name.length < 2) || key === norm(core.name) || out.has(key) || settled.has(key) || (k && known.has(k.id)) || cardOf(name)) continue;
    const says = k ? null : mentionsName(key);
    const ids = rows.filter((r) => (k ? k.says.test(r.raw) : says(r.text))).map((r) => r.id);
    if (ids.length >= MIN_MENTIONS) out.set(key, { name, text: SAY[lang](name, k), evidence_count: ids.length, episode_ids: ids.slice(0, ENTITY_SUGGEST_MAX_EVIDENCE) });
  }
  return [...out.values()].sort((a, b) => b.evidence_count - a.evidence_count);
}
