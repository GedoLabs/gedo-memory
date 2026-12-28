// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 撤回刚写进来的一条：你后来动过的留着。
 * 真引擎（./added.mjs）与假实现（../contract/fake.mjs）共用这一份判法。
 */
import { isClosedOutside } from '../src/memory/closed-outside.mjs';
import { isMachineTag } from '../src/memory/types.mjs';

const yours = (tags) => (Array.isArray(tags) ? tags : []).filter((t) => !isMachineTag(t)).sort().join('\n');

/**
 * 这一条写下以后，你动过没有。夜里系统补的（性质、哪一维、分层、显著度）不算。
 * @param {object} ep 情节现在的样子
 * @param {object} item 一起写下的旧层条目。改标签、改类型只改情节，所以它还是当时的样子
 * @param {object[]} [changes] 这一条的变更流水
 */
export const episodeTouched = (ep, item, changes = []) => ep.status === 'superseded' || !!ep.superseded_by || ep.ai_excluded === true || isClosedOutside(ep)
  || ep.content_raw !== item.content_raw || ep.type !== item.type || yours(ep.tags) !== yours(item.tags)
  || !!ep.plan_outcome || (!!ep.nature && !ep.annotated_at) || !!ep.entity_ids?.length
  || changes.some((c) => c.actor === 'user' && c.op !== 'create');

/**
 * 从卡上拿掉加过的那一句；一样的有几条，拿最后一条。
 * @returns {{ facts: object[] } | { left: 'changed' | 'gone' }} changed＝同一个键下的字不一样了；gone＝那一句不在了
 */
export function withoutFact(facts, { k, v } = {}) {
  const key = String(k ?? '').trim();
  const text = String(v ?? '').trim();
  const list = facts || [];
  const at = list.findLastIndex((f) => f.k === key && f.v === text);
  if (at < 0) return { left: list.some((f) => f.k === key) ? 'changed' : 'gone' };
  return { facts: list.filter((_, i) => i !== at) };
}
