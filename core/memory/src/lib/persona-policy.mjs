// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter sink — 旧树：只抄一个常量 EPISODE_AUDIENCES（单条记忆的「分身可用范围」取值表，memory-file.service 改 persona_audience 时校验用）；它是记忆行上的字段枚举，归记忆，分身的放行规则仍在 avatar*/

/**
 * 单条记忆上的「分身可用范围」：inherit 跟随维度，never 永不对外，其余三档按关系远近放。
 * 与旧树 lib/persona-policy.mjs 同名常量逐字相同——avatar 读的是同一个字段，两边加值要一起加。
 */
export const EPISODE_AUDIENCES = ['inherit', 'everyone', 'acquaintance', 'intimate', 'never'];
