// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Agent bridge —— backend 业务代码取用 agent 纯函数的唯一口子。
 *
 * 边界规则：backend-api 的业务模块
 * 不再新增对 源码的深路径 import；跨包接线只发生在组合根
 * `src/jobs/cron-triggers.mjs`（它本来就 import 了 BalanceAgent 等 agent）。
 *
 * 于是 agent 侧那些**两边都要用同一份实现**的纯判据（例如「维度沉默」
 * `pickSilentDimension`，智察发现⑤与周一的主动提醒共用），由组合根在加载时绑进来，
 * 业务代码从这里取。没绑上（ROLE=api 的进程不加载 jobs）就是 null，调用方按「没有」处理，
 * 不抛。
 */

const bridge = {
  /** BalanceAgent.pickSilentDimension(dimensions, { now, lastNudgedAt, ignoredCount }) */
  pickSilentDimension: null,
  /** BalanceAgent.DIM_SKILL：维度 → 推荐技能 id */
  dimSkill: null,
};

export function bindAgentBridge(parts = {}) {
  for (const k of Object.keys(bridge)) if (typeof parts[k] !== 'undefined') bridge[k] = parts[k];
  return bridge;
}

export function agentBridge() { return bridge; }

export default { bindAgentBridge, agentBridge };
