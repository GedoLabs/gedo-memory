// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 旧 lib/store.mjs 顶上几条被别的模块拿走、但本身是业务的常量与小函数（public.json 里有、引擎里不该有）。
 * 第 1 轮先原样放在这里让 import 解析得通；归块时各自搬走：SESSION_POLICIES / isOwnerTestSession → avatar（访客会话），
 * pendingActionTtlMs → connect（确认卡），recordsBackendName → records。搬走一条就从这里删一条。
 */

/** 外部会话的记忆策略（旧 store.mjs:1425）。 */
export const SESSION_POLICIES = Object.freeze(['off', 'candidates', 'as_own']);

/** 主人自己在预览里试的会话（旧 store.mjs:1615）：不算访客。 */
export const isOwnerTestSession = (sess) => sess?.channel === 'preview' || sess?.owner_self === true;

/** 确认卡的时限：缺省 1 小时；分身后台工作里出的卡带 ttl_ms，上限 24 小时、下限 1 小时（旧 store.mjs:1044–1061）。 */
export const PENDING_ACTION_TTL_MS = 60 * 60 * 1000;
const PENDING_ACTION_TTL_MAX_MS = 24 * 60 * 60 * 1000;
export function pendingActionTtlMs(row) {
  const v = Number(row?.ttl_ms);
  return Number.isFinite(v) && v > 0 ? Math.min(PENDING_ACTION_TTL_MAX_MS, Math.max(PENDING_ACTION_TTL_MS, v)) : PENDING_ACTION_TTL_MS;
}

/**
 * records 域的后端开关（旧 store.mjs:206）：必须显式，拼错即抛——有人以为自己在 PG 上、实际写着 JSON，比启动失败严重一个量级。
 */
export function recordsBackendName() {
  const v = String(process.env.RECORDS_BACKEND || 'file').toLowerCase();
  if (v !== 'file' && v !== 'postgres') throw new Error(`invalid RECORDS_BACKEND "${v}" — expected "file" or "postgres"`);
  return v;
}
