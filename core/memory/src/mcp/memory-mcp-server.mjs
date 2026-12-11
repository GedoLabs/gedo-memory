// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter sink — 旧树：只拿回两样归记忆的东西——工具面契约版本号与 capture 两道按人上限（数的是引擎自己的 pendingCaptures，经 Store() 适配器的 countCaptures 读记忆切片）；MCP 服务本身归 connect，不在这里*/

/**
 * 工具面契约版本（旧树同名常量，原值照抄）。记忆即服务的 REST 路由（domains/memory-api/routes.mjs）把它放进每个返回体的
 * contract_version——与 MCP 工具面是同一份契约，所以两边必须同值：旧树改了这里要跟着改（npm run ledger 不盯适配器，换装前人工核一次）。
 * 兼容规则见旧文件同名注释：major 必须相等，minor 只增不减，不传视为兼容。
 */
export const MEMORY_CONTRACT_VERSION = '1.8';

/** 每人 24 小时内经 MCP 进来的记忆候选上限（按人算，不按连接：换个连接不该绕过去）。 */
const MCP_CAPTURE_DAILY_CAP = 100;
/** 每人待确认总量上限（所有来源）：队列满了还往里塞，用户只会整批拒掉。 */
const PENDING_REVIEW_CAP = 500;
const DAY_MS = 24 * 3600 * 1000;

/**
 * memory_capture 的两道按人上限。纯判定、只数不取（store.countCaptures），给测试直接调。
 * @returns {{ ok: true } | { ok: false, notice: string }}
 */
export function captureCapCheck(store, userId, now = Date.now()) {
  if (store.countCaptures(userId, { status: 'pending' }) >= PENDING_REVIEW_CAP) {
    return { ok: false, notice: `review_queue_full — the owner already has ${PENDING_REVIEW_CAP} memories waiting for review; do not retry until they catch up` };
  }
  if (store.countCaptures(userId, { source: 'mcp', sinceMs: now - DAY_MS }) >= MCP_CAPTURE_DAILY_CAP) {
    return { ok: false, notice: `daily_limit_reached — ${MCP_CAPTURE_DAILY_CAP} memories were proposed through AI connections in the last 24 hours; do not retry today` };
  }
  return { ok: true };
}
