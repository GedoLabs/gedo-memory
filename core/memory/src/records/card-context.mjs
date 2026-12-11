// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:records — 旧树：聚合卡渲染成提示文字（「你的记录」块、名词块下的一行）归 records 模块，这里转给 host.ports.plugins.records 的 renderCardContext / renderCardLine；没登记 records＝空串（也就没有卡可渲染）*/
import { plugins } from '../_host/binding.mjs';

/**
 * 「你的记录」块（memory/context-builder.mjs 通道②）。
 * @param {object[]} cards
 * @param {{ maxTokens?: number }} [opts]
 */
export function renderCardContext(cards, opts = {}) {
  const p = plugins('records');
  if (!p || typeof p.renderCardContext !== 'function') return '';
  const s = p.renderCardContext(cards, opts);
  return typeof s === 'string' ? s : '';
}

/**
 * 一张卡压成一行（memory/entity-registry.mjs 名词块下挂的卡）。
 * @param {object} card
 * @param {{ useTypeLabel?: boolean }} [opts]
 */
export function renderCardLine(card, opts = {}) {
  const p = plugins('records');
  if (!p || typeof p.renderCardLine !== 'function') return '';
  const s = p.renderCardLine(card, opts);
  return typeof s === 'string' ? s : '';
}
