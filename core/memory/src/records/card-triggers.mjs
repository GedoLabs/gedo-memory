// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:records — 旧树：聚合卡的受控词命中（cardMentioned / anyTriggerWordIn）归 records 模块，这里转给 host.ports.plugins.records 的同名方法；没登记 records＝什么都不命中（false），context-builder 因此不建卡*/
import { plugins } from '../_host/binding.mjs';

/**
 * 这张卡在这段文本里被提到了没有（memory/context-builder.mjs 受控词通道）。
 * @param {object} card  buildCards 的产物
 * @param {string} text  用户这一轮说的话
 * @param {string} lang  'zh' | 'en' | 'ja'
 */
export function cardMentioned(card, text, lang = 'en') {
  const p = plugins('records');
  if (!p || typeof p.cardMentioned !== 'function') return false;
  return Boolean(p.cardMentioned(card, text, lang));
}

/** buildCards 前置预筛：这段文本是否可能命中任何受控词（旧函数只收 text）。 */
export function anyTriggerWordIn(text) {
  const p = plugins('records');
  if (!p || typeof p.anyTriggerWordIn !== 'function') return false;
  return Boolean(p.anyTriggerWordIn(text));
}
