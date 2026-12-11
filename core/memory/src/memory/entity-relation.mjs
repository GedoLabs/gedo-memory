// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 图鉴卡的名字与关系（10-06 web 走查 I1）。
 *
 * 那一次：英文账号在对话里说「老婆叫小雨」，待确认里出现的是「Xiaoyu: relationship = My wife」，
 * 收下后建出的人物卡 name="Xiaoyu"、aliases=[]、relation=""——「小雨」两个字在哪个字段都找不到。
 * 两个原因：
 *  ① 抽取提示要求 entity_name 跟账号语言走，于是人名被转成了拼音。名字不是要翻译的文字：
 *     用户下次说「小雨」，matchEntityByName 认不出「Xiaoyu」，又建一张重复卡；
 *  ② 关系被当成一条普通事实（键还随模型心情叫 relationship / 关系 / 続柄），卡片自己的
 *     `relation` 字段（图鉴详情的副标题、分身的称呼都读它）一直是空的。
 *
 * 这里收两件事：提示词里那句「名字照原文」，以及把关系键归一成 `relation`、落到卡片的
 * `relation` 字段上（store.upsertEntityFact 认这个键）。不 import 任何东西，store 也能用。
 */

/** 模型给过的、意思是「这人和用户什么关系」的事实键。 */
const RELATION_KEYS = new Set([
  'relation', 'relationship', 'relationship_to_me', 'relation_to_user', 'relationship_to_user',
  '关系', '關係', '与我的关系', '和我的关系', '関係', '続柄', '間柄',
]);

/** 关系类事实键一律归一成 `relation`；其余原样。 */
export function canonicalFactKey(key) {
  const k = String(key ?? '').trim();
  return RELATION_KEYS.has(k.toLowerCase()) ? 'relation' : k;
}

/** 「My wife」「我的老婆」「私の妻」→ 关系本身（卡片副标题会写成「妻子」而不是「我的妻子」）。 */
export function cleanRelationValue(value) {
  const v = String(value ?? '').trim();
  const out = v
    .replace(/^(?:my|our)\s+/i, '')
    .replace(/^(?:我的|我们的|我們的)/, '')
    .replace(/^(?:私の|僕の|俺の|うちの)/, '')
    .trim();
  return out || v;
}

/** 卡片上某个事实键现在的值（`relation` 读卡片字段，其余读 facts）；没有＝null。 */
export function entityFactValue(entity, key) {
  if (!entity) return null;
  if (key === 'relation') return entity.relation ? String(entity.relation) : null;
  return (entity.facts || []).find((f) => f.k === key)?.v ?? null;
}

/** 关系值的例子只举账号语言那一种：并排举三种，英文账号会被带成中文（forward-mail 提示词上真模型见过）。 */
const RELATION_EXAMPLE = {
  en: 'wife / coworker，不要写成 My wife',
  zh: '妻子 / 同事，不要写成「我的妻子」',
  ja: '妻 / 同僚，不要写成「私の妻」',
};

/**
 * 抽取 / 导入提示词里那一句：名字照原文、关系用固定键。它是「输出语言」那句的例外——
 * 不说这一句，英文账号里的「小雨」就成了「Xiaoyu」。
 *
 * 放在输出语言指令**之前**（导入那几份提示词靠「最后一句是输出语言」压住语言，见
 * forward-mail-pipeline 测试），所以不带开头换行，由调用方拼。
 */
export function entityNameLine(lang) {
  const ex = RELATION_EXAMPLE[lang] || RELATION_EXAMPLE.en;
  return 'entity_name 是人名、宠物名、品牌 / 机构名这类专有名字时，照原文里的写法原样写'
    + '（原文是「小雨」就写「小雨」，不要翻译、不要转拼音或罗马字），这一条优先于输出语言的要求；'
    + '只有「妈妈」「我的车」这类没有专名的称呼才按输出语言写。'
    + `这个人 / 宠物和用户是什么关系用 fact_key="relation"，fact_value 只写关系本身（${ex}）。`;
}
