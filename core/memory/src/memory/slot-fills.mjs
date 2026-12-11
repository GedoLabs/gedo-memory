// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 核心槽位第一次被填上的时刻（主产品活跃账 `profile.slot`，AVATAR_WORLD_PRD §10.5 #15、§10.14.2）。
 *
 * 槽位填没填是从画像正文里看出来的（core-slots.mjs `isSlotFilled`），画像上没有逐槽的时间戳，
 * 夜里的活跃账任务又不读正文——所以在**写画像与工作记忆的那一刻**（手上本来就拿着这两份）
 * 比一下写前写后哪些槽位从空变满、从满变空，只把结论落成一张小表：
 *
 *   memories/{userId}/slot-fills.json
 *   { v, baseline_at, slots: { [slotId]: { first_at, by, cleared_at? } | { baseline: true } } }
 *
 *   · first_at    这个槽位**第一次**被填上的时刻；之后清空再填不改它（「同一槽位一次，删后再填不再算」）
 *   · by          'you'（你亲手填的：画像页、工作记忆页、建档问答）| 'system'（Gedo 从对话、整理里补的）
 *   · cleared_at  第一次填上之后第一次被清空的时刻（72 小时内清空的那次少算，之后不回扣）
 *   · baseline    这张表建起来之前就已经填着的槽位——活跃账上线前的事，永远不算
 *
 * 只有槽位 id、时刻与两个枚举，没有一个字的正文。与其余记忆文件同目录，注销时随
 * `wipeUserMemory` 一起清掉。写这张表**永不抛**：它是旁证，不能拖垮正经的画像写入。
 */
// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import path from 'node:path';
import { dataPath } from '../lib/data-dir.mjs';
import { writeJsonAtomic } from '../lib/vault-fs.mjs';
import { CORE_SLOTS, isSlotFilled } from './core-slots.mjs';

const DATA_DIR = dataPath('memories');
const fileOf = (userId) => path.join(DATA_DIR, String(userId), 'slot-fills.json');
const VERSION = 1;

/** 这两份文档下哪些槽位是满的。 */
export function slotFillSet(profile = {}, working = {}) {
  const out = new Set();
  for (const s of CORE_SLOTS) {
    try { if (isSlotFilled(s.id, profile || {}, working || {})) out.add(s.id); } catch { /* 脏数据当没填 */ }
  }
  return out;
}

/** 读表（没有就是 null：这个人还没有任何一次被跟踪到的画像写入）。 */
export function readSlotFills(userId) {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(userId), 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.slots !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * 记下一次写入前后的槽位变化。永不抛。
 * @param {string} userId
 * @param {Set<string>} before 写之前满着的槽位
 * @param {Set<string>} after  写之后满着的槽位
 * @param {{ actor?: 'user'|'system', now?: number }} [opts]
 * @returns {boolean} 表有没有变
 */
export function noteSlotFills(userId, before, after, { actor = 'system', now = Date.now() } = {}) {
  try {
    const at = new Date(now).toISOString();
    let state = readSlotFills(userId);
    let changed = false;
    if (!state) {
      // 第一次跟踪到：写之前就满着的槽位是上线前的事，记成 baseline、永远不算
      state = { v: VERSION, baseline_at: at, slots: {} };
      for (const id of before) state.slots[id] = { baseline: true };
      changed = true;
    }
    for (const id of after) {
      if (before.has(id) || state.slots[id]) continue;
      state.slots[id] = { first_at: at, by: actor === 'user' ? 'you' : 'system' };
      changed = true;
    }
    for (const id of before) {
      if (after.has(id)) continue;
      const cur = state.slots[id];
      if (cur?.first_at && !cur.cleared_at) { cur.cleared_at = at; changed = true; }
    }
    if (!changed) return false;
    const file = fileOf(userId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, state);
    return true;
  } catch (e) {
    console.warn('[slot-fills] note failed:', e?.message || e);
    return false;
  }
}
