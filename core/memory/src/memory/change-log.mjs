// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆变更流水：一条记忆「什么时候、被谁、因为什么」变成现在这样。
 *
 * 对标的是 git 的 log / blame，但**不用 git 存**：删除仍按硬删定案，
 * 所以这里只记**事实**，不记**正文**——
 *   · 每条事件：{ at, op, episode_id, actor, origin?, fields?, supersedes?, superseded_by?, run_id?, fp?,
 *                 authority?, status?, fictional?, filed? }
 *   · 删除事件只留指纹前 8 位（与护照页「删了的」那张遗忘表同一口径），正文不进流水；
 *   · create 事件也带指纹（`episodeFingerprint` 本来就是 8 位）与三个非正文的枚举——authority、
 *     非 active 时的 status、虚构 / 世界来源的标记。主产品活跃账（AVATAR_WORLD_PRD §10.14.3）每晚
 *     只读这份流水数「记忆新增」：180 天同指纹去重、你 / 系统两列、待定收下才算、虚构的不算，
 *     都靠这几个字段，夜里不必再打开记忆正文；
 *   · flag 事件只记**改了哪些键**与非正文的新值（AI 可见、状态、权重……），不记正文。
 *
 * 落点：`memories/{userId}/changes.jsonl`，追加写。与该用户其余记忆文件同目录，
 * 所以 `wipeUserMemory`（注销账号）会连同流水一起清掉——不另留一份。
 *
 * 写流水**永不抛**：它是旁证，不能因为旁证写失败把正经写入拖垮。
 *
 * actor 口径（给人看的「谁」）：
 *   user       你自己（手动记、改、删、在收件箱点收下、采纳访客的话）
 *   chat       智伴在对话里（自动记下、调工具记下）
 *   mcp        你接入的外部 AI
 *   import     导入（资料、.gmp、别家记忆）
 *   organizer  夜间整理（复盘、巩固、整理批次）
 *   system     其余内部流程（回填脚本、存量修正）
 */

import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../lib/data-dir.mjs';

const DATA_DIR = dataPath('memories');
const fileOf = (userId) => path.join(DATA_DIR, String(userId), 'changes.jsonl');

export const CHANGE_OPS = Object.freeze([
  'create', 'flag', 'supersede', 'delete',
  // O2 整理批次
  'merge', 'archive', 'organize_accept', 'organize_undo',
  // NOWLEDGE R3-c：把改掉的旧版恢复成当前版
  'restore',
  // 分级存储（记忆模块优化方案 2026-10 §4.5）：夜间升 / 降层、用则确认转正
  'tier_promote', 'tier_demote', 'use_confirm',
]);

export const CHANGE_ACTORS = Object.freeze(['user', 'chat', 'mcp', 'import', 'organizer', 'system']);

/** writeOrigin（memory/trust.mjs 的键）→ 给人看的 actor。没登记的落 system。 */
const ACTOR_BY_ORIGIN = Object.freeze({
  manual: 'user', onboarding: 'user', quick_log: 'user', inbox_confirm: 'user', visitor_approve: 'user',
  chat_auto: 'chat', chat_tool: 'chat', provisional: 'chat', chat_provisional: 'chat',
  mcp: 'mcp',
  import_auto: 'import', gmp_import: 'import', memories_list: 'import', legacy_import: 'import',
  review_auto: 'organizer', consolidation: 'organizer',
});

export function actorOfOrigin(writeOrigin) {
  return ACTOR_BY_ORIGIN[writeOrigin] || 'system';
}

/**
 * flag 事件里值得给人看的键。其余（tags / source / fingerprint / evidence 的存量修正、建卡回链……）
 * 是回填与内部流程的维护动作，记进流水只会把「这条记忆的经历」淹没。
 * 值只留这些键自己的新值——都不是正文。
 */
const LOGGED_FLAG_KEYS = Object.freeze([
  'ai_excluded', 'outside_ai_excluded', 'impact_score', 'persona_audience', 'status', 'superseded_by',
  'dimensions', 'event_time', 'life_event', 'invalid_at', 'valid_at', 'expired_at', 'confirmed',
  // 分级存储（2026-10 §4.3）：层的升降要能在「这条记忆的经历」里看到；salience 是连续值、每晚重算，不进流水
  'tier', 'decay_class',
]);

export function loggedFlagFields(patch = {}) {
  const out = {};
  for (const k of LOGGED_FLAG_KEYS) {
    if (!(k in patch)) continue;
    const v = patch[k];
    // life_event 是对象：只记它是被清掉还是被标注了，以及类目——卡面上的文字不进流水
    out[k] = k === 'life_event' ? (v === null ? null : { category: v?.category ?? null }) : v ?? null;
  }
  return out;
}

/**
 * 追加一条。永不抛。
 * @param {string} userId
 * @param {object} ev
 * @param {string} ev.op           CHANGE_OPS 之一
 * @param {string} ev.episodeId
 * @param {string} [ev.actor]      CHANGE_ACTORS 之一；缺省 system
 * @param {string} [ev.origin]     writeOrigin（create 时）
 * @param {object} [ev.fields]     flag 时改了的键与新值（loggedFlagFields 的结果）
 * @param {string[]} [ev.supersedes]
 * @param {string} [ev.supersededBy]
 * @param {string} [ev.runId]      整理批次的 run_id（O2：按它整批撤销）
 * @param {string} [ev.fingerprint] 删除与新建时：完整指纹，这里只留前 8 位
 * @param {string} [ev.authority]  新建时：这条落库时的权威（memory/trust.mjs AUTHORITIES）
 * @param {string} [ev.status]     新建时：非 active 的状态（provisional / superseded …）
 * @param {boolean} [ev.fictional] 新建时：带虚构标签（FICTIONAL_TAGS）或来自世界
 * @param {string[]} [ev.filed]    新建时：归到这几面是按正文里的字眼归的（dimension-classifier），不是谁选的
 * @returns {object|null} 写下的事件
 */
export function recordChange(userId, ev = {}) {
  try {
    if (!userId || !ev.episodeId || !CHANGE_OPS.includes(ev.op)) return null;
    const row = {
      at: new Date().toISOString(),
      op: ev.op,
      episode_id: String(ev.episodeId),
      actor: CHANGE_ACTORS.includes(ev.actor) ? ev.actor : 'system',
      ...(ev.origin ? { origin: String(ev.origin) } : {}),
      ...(ev.fields && Object.keys(ev.fields).length ? { fields: ev.fields } : {}),
      ...(Array.isArray(ev.supersedes) && ev.supersedes.length ? { supersedes: ev.supersedes.map(String) } : {}),
      ...(ev.supersededBy ? { superseded_by: String(ev.supersededBy) } : {}),
      ...(ev.runId ? { run_id: String(ev.runId) } : {}),
      // fpk：带密钥的指纹（memory/types.mjs，10-26 起）。没有它的 fp 是老的 FNV，存量迁移时去掉（lib/vault-migrate.mjs）
      ...(ev.fingerprint ? { fp: String(ev.fingerprint).slice(0, 8), fpk: 1 } : {}),
      ...(ev.authority ? { authority: String(ev.authority) } : {}),
      ...(ev.status && ev.status !== 'active' ? { status: String(ev.status) } : {}),
      ...(ev.fictional ? { fictional: true } : {}),
      ...(ev.filed?.length ? { filed: ev.filed.map(String) } : {}),
    };
    const file = fileOf(userId);
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    notifyListeners(userId, row);
    return row;
  } catch (e) {
    console.warn('[change-log] append failed:', e?.message || e);
    return null;
  }
}

// ── 订阅──────────────────────
// 每一次记忆变动都从 recordChange 过，所以「这条记忆删了 / 设成 AI 不可见 / 收紧了范围」挂在这里就覆盖了全部写路径
//（路由、对话工具、MCP、整理批次、遗忘）。监听者同步跑、不许抛：抛了只记一行，记忆的写入照常算成功。

const listeners = new Set();

/**
 * @param {(userId: string, row: object) => void} fn
 * @returns {() => void} 退订
 */
export function onChangeRecorded(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notifyListeners(userId, row) {
  for (const fn of listeners) {
    try { fn(String(userId), row); } catch (e) { console.warn('[change-log] listener failed:', e?.message || e); }
  }
}

/**
 * 读流水（旧的在前）。
 * @param {string} userId
 * @param {{ episodeIds?: string[]|Set<string>, runId?: string, limit?: number }} [opts]
 * @returns {object[]}
 */
export function listChanges(userId, { episodeIds, runId, limit = 500 } = {}) {
  let raw;
  try { raw = fs.readFileSync(fileOf(userId), 'utf8'); } catch { return []; }
  const ids = episodeIds ? new Set([...episodeIds].map(String)) : null;
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ids && !ids.has(ev.episode_id)) continue;
    if (runId && ev.run_id !== runId) continue;
    out.push(ev);
  }
  return out.length > limit ? out.slice(out.length - limit) : out;
}
