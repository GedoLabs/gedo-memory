// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：「来源库变了」「收件箱变了」改发 memory.sources_changed / memory.inbox_changed（host.emit，载荷只带 user_id；内核 events/live-contract.mjs 把它们装成 notice 帧），客户端刷新由订阅方（user-events）接；别的提示种类不归记忆，不发。没绑宿主时不发，永不抛。*/
import { emit, isBound } from '../_host/binding.mjs';

/**
 * 旧树四种提示 → 记忆的事件。sources 与 inbox 是记忆的：memory/source-store.mjs 的 noticeChanged(userId, 'sources')，
 * 与 store.slice.mjs 建候选 / 改候选状态时的 noticeChanged(userId, 'inbox')（收件箱的轮询替代靠它）。
 * notification（铃铛）、world（Gedo 世界）是别的模块的提示，记忆没有对应事件——收到就安静地不做（与旧树对未知 kind 的处理一致）。
 */
const KIND_TO_EVENT = Object.freeze({ sources: 'memory.sources_changed', inbox: 'memory.inbox_changed' });

/**
 * @param {string} userId
 * @param {'notification'|'inbox'|'sources'|'world'} kind  sources＝来源库里某条来源的状态或进度变了
 * @param {object} [_extra]  旧树 kind 'world' 用的 world_id；记忆不发 world，留着只为签名一致
 */
export function noticeChanged(userId, kind, _extra = {}) {
  if (!userId) return;
  const event = KIND_TO_EVENT[kind];
  if (!event || !isBound()) return;
  try { emit(event, { user_id: String(userId) }); } catch (e) { console.warn('[live-bus] emit failed:', event, e?.message || e); }
}
