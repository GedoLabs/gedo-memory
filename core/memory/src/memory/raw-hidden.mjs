// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 原文层的「藏起来的来源」（MEMPALACE_COMPARISON_2026-10 §4 第 1 条 · 用户 10-21 定的遗忘规则）。
 *
 * 规则（用户原话「Hide the source messages too」）：一条记忆被遗忘 / 删除，或标成 AI 不可见时，
 * 它当初是从哪几句原话里抽出来的，那几句原话也从原文检索里退场；把记忆改回 AI 可见，原话跟着回来。
 * 否则「不让 AI 碰」只挡住了提炼过的那一句，原话照样从原文层被找回来——等于没挡。
 *
 * 只做账本，不碰原文本身：原文条目一条不删（删对话才删），读的时候按这本账挡。
 *   data/memories/{uid}/raw/hidden.json
 *   { episodes: { [episodeId]: { reason: 'deleted'|'ai_excluded', refs: [{ conversation_id, turn_id, hash }], at } },
 *     forgotten: { [回执编号]: { until, ids } } }
 *
 * forgotten：说「忘掉」的那几条，对话里系统自己也抄着
 * （查出来的、用到过的、「记住」的回执）。这里记它们在对话里可能写着的编号，过了撤销时限，翻历史时按它去掉；撤销就划掉。只有编号，没有那句话。
 *
 * 链接靠记忆的证据（evidence，kind 'turn'）：
 *   · turn_id —— 本轮链路号（10-21 起 _postProcessTurn 的证据带上它）；原文条目同一轮的用户 / 助手两条都带同一个 turn_id；
 *   · hash    —— 用户原话的指纹（episodeFingerprint('turn', 原话)），给没有 turn_id 的老证据用；原文条目带同一个 src_hash。
 * 复盘 / 导入来的记忆证据指向一整段对话或一份资料，不对应某一句——那些不在这本账里（文档里写明）。
 *
 * 这个模块只做文件读写（不 import 检索 / 嵌入），memory-file.service 与 raw-layer 都能 import 它而不成环。
 */

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../lib/data-dir.mjs';
import { writeJsonAtomic } from '../lib/fs-atomic.mjs';
import { nowIso } from '../lib/crypto.mjs';

function ledgerPath(userId) {
  return dataPath('memories', userId, 'raw', 'hidden.json');
}

function readLedger(userId) {
  try {
    const data = JSON.parse(fs.readFileSync(ledgerPath(userId), 'utf8'));
    return data && typeof data === 'object' && data.episodes ? data : { episodes: {} };
  } catch {
    return { episodes: {} };
  }
}

function writeLedger(userId, data) {
  const p = ledgerPath(userId);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  writeJsonAtomic(p, data);
  _cache.delete(userId);
}

/**
 * 一条记忆指向哪几句原话（kind 'turn' 的证据，带 turn_id 或指纹的才算）。
 * @returns {Array<{ conversation_id: string|null, turn_id: string|null, hash: string|null }>}
 */
export function sourceRefsOf(episode) {
  const out = [];
  for (const ev of Array.isArray(episode?.evidence) ? episode.evidence : []) {
    if (!ev || ev.kind !== 'turn') continue;
    const turnId = ev.turn_id ? String(ev.turn_id) : null;
    const hash = ev.hash ? String(ev.hash) : null;
    if (!turnId && !hash) continue;
    out.push({ conversation_id: ev.conversation_id ? String(ev.conversation_id) : null, turn_id: turnId, hash });
  }
  return out;
}

/**
 * 记一笔：这条记忆的原话从原文检索里退场。没有能对上原话的证据就什么都不记。
 * 同一条记忆先被标 AI 不可见、后来又被删：以「deleted」为准（删除不会再被「改回可见」撤销）。
 * @returns {boolean} 记了没有
 */
export function hideRawSources(userId, episode, reason) {
  if (!userId || !episode?.id) return false;
  const refs = sourceRefsOf(episode);
  if (!refs.length) return false;
  const data = readLedger(userId);
  const prev = data.episodes[episode.id];
  data.episodes[episode.id] = {
    reason: prev?.reason === 'deleted' ? 'deleted' : reason,
    refs,
    at: nowIso(),
  };
  writeLedger(userId, data);
  return true;
}

/**
 * 撤一笔（记忆改回 AI 可见）。只撤 `onlyReason` 那一种——删除记下的那笔不会被「改回可见」撤掉。
 * @returns {boolean} 撤了没有
 */
export function unhideRawSources(userId, episodeId, { onlyReason = 'ai_excluded' } = {}) {
  if (!userId || !episodeId) return false;
  const data = readLedger(userId);
  const cur = data.episodes[episodeId];
  if (!cur || (onlyReason && cur.reason !== onlyReason)) return false;
  delete data.episodes[episodeId];
  writeLedger(userId, data);
  return true;
}

/** 说了「忘掉」，记一笔：对话里可能写着的编号，过了 until 才算数（那以前还能撤销）。 */
export function noteForgotten(userId, receiptId, ids, until) {
  const data = readLedger(userId);
  data.forgotten = { ...data.forgotten, [receiptId]: { until, ids } };
  writeLedger(userId, data);
}

/** 撤销了：划掉。 */
export function dropForgotten(userId, receiptId) {
  const data = readLedger(userId);
  if (!data.forgotten?.[receiptId]) return;
  delete data.forgotten[receiptId];
  writeLedger(userId, data);
}

/** 哪几次「忘掉」已经记着了（回执编号）。 */
export const notedForgets = (userId) => new Set(Object.keys(readLedger(userId).forgotten || {}));

/** 已经真忘掉了的，在对话里可能写着的编号。每翻一次历史问一次：这本账没变过就不重读。 */
export function forgottenCopies(userId, now = Date.now()) {
  return new Set(hiddenRawIndex(userId).forgotten.filter((f) => !(Date.parse(f.until) > now)).flatMap((f) => f.ids));
}

/** 按文件 mtime 缓存的索引：turn 键（对话 + 链路号）与指纹键（对话 + 指纹）。 */
const _cache = new Map();

/**
 * @returns {{ turns: Set<string>, hashes: Set<string>, forgotten: Array<{ until: string, ids: string[] }>, size: number }}
 */
export function hiddenRawIndex(userId) {
  const empty = { turns: new Set(), hashes: new Set(), forgotten: [], size: 0 };
  if (!userId) return empty;
  let st;
  try { st = fs.statSync(ledgerPath(userId)); } catch { _cache.delete(userId); return empty; }
  const hit = _cache.get(userId);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.index;
  const data = readLedger(userId);
  const index = { turns: new Set(), hashes: new Set(), forgotten: Object.values(data.forgotten || {}), size: 0 };
  for (const entry of Object.values(data.episodes)) {
    for (const ref of entry.refs || []) {
      if (ref.turn_id) index.turns.add(`${ref.conversation_id || ''}|${ref.turn_id}`);
      if (ref.hash) index.hashes.add(`${ref.conversation_id || ''}|${ref.hash}`);
    }
    index.size += 1;
  }
  _cache.set(userId, { mtimeMs: st.mtimeMs, size: st.size, index });
  return index;
}

/** 一条原文条目在不在账上（按对话 + 链路号，或对话 + 原话指纹）。 */
export function isRawEntryHidden(index, entry) {
  if (!index?.size || !entry) return false;
  const conv = entry.conversation_id || '';
  if (entry.turn_id && index.turns.has(`${conv}|${entry.turn_id}`)) return true;
  if (entry.src_hash && index.hashes.has(`${conv}|${entry.src_hash}`)) return true;
  return false;
}

export default { sourceRefsOf, hideRawSources, unhideRawSources, noteForgotten, dropForgotten, notedForgets, forgottenCopies, hiddenRawIndex, isRawEntryHidden };
