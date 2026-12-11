// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 契约与旧签名的差别（只有这一类）：旧树里有几个函数要调用方把 store 递进来——调用方是旧单体，手里有 Store()。
 * 新契约里调用方是别的模块，拿不到记忆的集合，所以这个参数去掉，引擎用自己的。
 *   'first'  旧签名第一个位置参数是 store：契约 = 旧签名去掉它（换装 shim：(store, ...rest) => memory[name](...rest)）；
 *            照旧传 (null | store, userId, …) 也收——第一个不是字符串就当旧的 store 参数丢掉（tasks 的复盘抽取这么调）
 *   'field'  旧签名是一个对象参数、里面有 store 字段：契约 = 同一个对象，store 字段不用给，给了也不认
 * 这个文件只是声明；实现在 ../ops/shims.mjs，假实现本来就不认 store。
 */
export const DROPPED_STORE_PARAM = Object.freeze({
  'capture.write': 'field',
  'tier.writeProvisionalFragment': 'field',
  'entities.detectMentions': 'first',
  'entities.getFillGaps': 'first',
  'tier.coldBudgetFor': 'first',
});
