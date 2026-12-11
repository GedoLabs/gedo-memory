// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 给 Gedo 世界的敏感类（G15，11-26）：在记忆的敏感类之外，世界的第二道闸多一类「关系和婚育」（relationship）。
 *
 * 只给世界的读口用（ops/world-reads.mjs）——外部 AI、分身照旧按记忆自己的六类（lib/share-scope.mjs），不受这里影响
 * 纯函数，不读库。
 *
 * 算进「关系和婚育」的（11-26 定：情侣和孩子的事都算，不只总纲 §32.2 括号里那几样）：
 *   · 人生事件：种类是「关系」的，或细种类是在一起 / 订婚、结婚、分手或离婚、生孩子（含怀孕）的
 *   · 正文（三语）：恋爱、订婚、结婚、配偶、分手、离婚、出轨、家里的冲突、怀孕、生孩子、孩子
 *   · 涉及的人：指着一张关系是配偶、伴侣、前任、孩子的人物卡（正文里的名字出口时会换成「你妻子」，不标就漏了）
 * 基础事实里的婚姻状况、家里人里的配偶和孩子、伴侣那一种时期，也算这一类。
 *
 * 和记忆原有两类的交界：离婚、抚养权在记忆里算「法律」，怀孕、流产算「健康」。世界没有法律那道闸（带法律的一律不进），
 * 照原样走，勾了「关系和婚育」离婚也进不去。所以：一条记忆是这一类、而它算法律 / 健康**只因为**离婚 / 怀孕这几个词时，
 * 在世界这边改记成这一类；还有别的法律、健康的说法（律师、诉讼、医院、确诊…）的，两类都留，要两道都开。
 */
import * as Share from '../src/lib/share-scope.mjs';

export const RELATIONSHIP_CLASS = 'relationship';

/** 人生事件里算这一类的细种类（types.mjs 的 LIFE_EVENT_SUBKINDS）。亲人去世算健康那道闸（沙盘规则 8.8），不在这里。 */
export const RELATIONSHIP_SUBKINDS = Object.freeze(['partnership', 'marriage', 'separation', 'childbirth']);

// 正文里认这一类。宁可多认：多认的只是在世界里少一句概括（只进时间和种类），少认的是把你没勾的事放进去。
// 不收的：「交往」（人际交往）、「对象」（对象很多义）、日文「彼女」（也是「她」）、日文「子供の頃」（是你自己小时候）。
const RELATIONSHIP_TEXT = new RegExp([
  // 中文
  '谈恋爱|恋爱|在一起了|表白|相亲|男朋友|女朋友|男友|女友|未婚[夫妻]|订婚|求婚|结婚|婚礼|婚纱|领证|婚姻|新婚|老公|老婆|(?<!大)丈夫|妻子|爱人|配偶|伴侣|太太',
  '分手|离婚|分居|复合|出轨|外遇|前任|前夫|前妻|婆媳|家暴|家庭矛盾|家里的矛盾',
  '(?:跟|和|与)(?:爸妈|爸爸?|妈妈?|父母|老公|老婆|家里人?|公婆|岳父母?)(?:吵|闹翻|冷战|闹矛盾)',
  '怀孕|孕期|备孕|孕检|产检|流产|试管|不孕|生孩子|生娃|坐月子|陪产假|产假|育儿|带娃|儿子|女儿|孩子|宝宝',
  // English
  '\\b(?:girlfriend|boyfriend|fianc[ée]e?|husband|wife|spouse|wedding|married|marriage|dating|got engaged|engaged to|proposed to)\\b',
  '\\b(?:divorc\\w*|separated from|broke up|break[- ]?up|breaking up|my ex\\b|ex-(?:wife|husband|girlfriend|boyfriend)|cheated on|cheating on|had an affair|in-laws?)\\b',
  '\\b(?:fight|fought|argument|argued|falling out|fell out) with (?:my )?(?:mom|mum|dad|parents|husband|wife|partner|in-laws|family)\\b',
  '\\b(?:pregnan\\w*|miscarriage|ivf|fertility treatment|maternity leave|paternity leave|parental leave|gave birth|newborn)\\b',
  '\\b(?:my|our) (?:son|daughter|kids?|children|baby|toddler)\\b',
  // 日本語
  '彼氏|恋人|付き合[いっう]|婚約|プロポーズ|結婚|婚姻|入籍|旦那|夫婦|(?<!丈)夫(?:が|と|の|は|に)|妻(?:が|と|の|は|に)|嫁(?:が|と|の|は|姑)|配偶者',
  '離婚|別れた|別居|浮気|不倫|元カレ|元カノ|元夫|元妻|(?:親|母|父|夫|妻)と(?:喧嘩|けんか|ケンカ)|嫁姑',
  '妊娠|妊活|流産|出産|産休|育休|不妊|赤ちゃん|息子|子(?:ども|供)(?!の頃|時代)',
].join('|'), 'i');

// 人物卡、家里人的关系词：配偶、伴侣、前任、孩子。整词认（关系词本来就短）；中文复合的（大女儿、继子）也算。
const RELATIONSHIP_RELATION = new RegExp([
  '妻子|老婆|(?<!大)丈夫|老公|爱人|伴侣|配偶|太太|男朋友|女朋友|男友|女友|未婚[夫妻]|前任|前夫|前妻|儿子|女儿|孩子|宝宝|继[子女]',
  '^(?:wife|husband|spouse|partner|girlfriend|boyfriend|fianc[ée]e?|ex|ex-wife|ex-husband|son|daughter|child|kid|baby|stepson|stepdaughter)s?$',
  '^(?:妻|夫|旦那|嫁|恋人|彼氏|彼女|婚約者|元夫|元妻|息子|娘|子ども|子供|長男|長女|次男|次女)$',
].join('|'), 'i');

// 和记忆原有两类的交界：只因这几个词才算法律 / 健康的，在世界这边改记成「关系和婚育」
const MARRIAGE_LAW_WORDS = /离婚|抚养权|divorc\w*|custody|離婚|親権/gi;
const PREGNANCY_WORDS = /怀孕|孕期|流产|pregnan\w*|miscarriage|妊娠/gi;

/** 一段字是不是讲「关系和婚育」的（三语关键词）。 */
export function isRelationshipText(text) {
  const s = String(text || '');
  return s ? RELATIONSHIP_TEXT.test(s) : false;
}

/** 一个关系词是不是配偶、伴侣、前任、孩子。 */
export function isRelationshipRelation(relation) {
  const s = String(relation || '').trim();
  return s ? RELATIONSHIP_RELATION.test(s) : false;
}

/** 一条人生事件是不是这一类：种类是「关系」，或细种类在 RELATIONSHIP_SUBKINDS 里。 */
export function isRelationshipEvent(lifeEvent) {
  if (!lifeEvent || typeof lifeEvent !== 'object') return false;
  return lifeEvent.kind === 'relationship' || RELATIONSHIP_SUBKINDS.includes(lifeEvent.subkind);
}

/** 关系是配偶、伴侣、前任、孩子的那几张人物卡的 id。 */
export function relationshipCardIds(entities) {
  return new Set((Array.isArray(entities) ? entities : [])
    .filter((e) => e && e.id && (e.entity_type ?? e.type) === 'person' && isRelationshipRelation(e.relation))
    .map((e) => String(e.id)));
}

/**
 * 一条记忆在世界这边带哪几类：记忆自己的（模型打的标 ∪ 关键词现判），再看是不是「关系和婚育」。
 * 是的话，只因离婚 / 怀孕那几个词才算法律 / 健康的那一类改记成这一类（见文件头）。
 *
 * @param {object} a
 * @param {string} a.text            正文
 * @param {string[]} [a.tags]        模型打的敏感类标（ep.sensitive）
 * @param {object} [a.lifeEvent]     ep.life_event
 * @param {string[]} [a.entityIds]   ep.entity_ids
 * @param {Set<string>} [a.relCards] relationshipCardIds(entities)
 * @returns {string[]} 类名，记忆原有的在前、relationship 在后；没有就是 []
 */
export function worldClassesOf({ text = '', tags = [], lifeEvent = null, entityIds = [], relCards = new Set() } = {}) {
  const s = String(text || '');
  let classes = [...new Set([...(Array.isArray(tags) ? tags : []), ...Share.sensitiveOfText(s)])];
  const rel = isRelationshipEvent(lifeEvent) || isRelationshipText(s)
    || (Array.isArray(entityIds) && entityIds.some((id) => relCards.has(String(id))));
  if (!rel) return classes;
  const onlyBecause = (cls, words) => classes.includes(cls) && s.search(words) >= 0 && !Share.sensitiveOfText(s.replace(words, ' ')).includes(cls);
  if (onlyBecause('legal', MARRIAGE_LAW_WORDS)) classes = classes.filter((c) => c !== 'legal');
  if (onlyBecause('health', PREGNANCY_WORDS)) classes = classes.filter((c) => c !== 'health');
  return [...classes, RELATIONSHIP_CLASS];
}
