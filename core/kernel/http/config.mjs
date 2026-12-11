// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 由 env 派生的进程级开关（v2 B2 从 server.mjs 沉淀到 src/http/），在 lib/load-env.mjs 之后求值。
 * 域模块直接 import，不经 ctx——它们是常量，不是 server 的运行时状态。
 */
export const ENABLE_LLM = process.env.ENABLE_LLM !== 'false';

/**
 * 进程角色（架构升级方案 v2 B6 / 9.1 D7）：
 *   all    单容器（现状缺省）：HTTP + 全部后台任务
 *   api    只服务 HTTP；不注册定时任务 / cron-triggers / 推送 worker / 扫描
 *   worker 只跑后台任务；不 listen，靠心跳文件探活
 * ⚠ 启用 api/worker 拆分的硬前提见 server.mjs 里的 E2 闸：STORE_BACKEND=postgres 下第二个写进程会
 *   按各自旧快照 diff 互相删数据，所以拆分只在 json 后端允许（且仍有 last-writer-wins 风险），
 *   真正安全要等 v2 Phase D-1（快照换行级访问 + 集合级失效）。
 */
export function resolveRole(env = process.env) {
  const v = String(env.ROLE || 'all').trim().toLowerCase();
  if (!['all', 'api', 'worker'].includes(v)) throw new Error(`[config] ROLE must be all | api | worker (got "${env.ROLE}")`);
  return v;
}
export const ROLE = resolveRole();
export const RUNS_API = ROLE !== 'worker';
export const RUNS_JOBS = ROLE !== 'api';

/**
 * 写者闸（v2 E2 → D-1）：pg 后端下多进程写是否被允许，取决于变更监听是否在线。
 *   - json 后端：多进程只是 last-writer-wins（过渡形态），允许但告警；
 *   - pg + 监听在线：多进程各持快照也一致（代际戳 + NOTIFY 重载 + 版本对账），允许；
 *   - pg + 监听不在线：退回单写者假设，非 all 角色拒绝启动（第二个写进程会按旧快照 diff 幻删）。
 */
export function writerGateDecision({ role, backend, listenerStatus }) {
  if (backend !== 'postgres') {
    return role === 'all'
      ? { ok: true, warn: null }
      : { ok: true, warn: `ROLE=${role}：json 后端下多进程共享同一份 store.json，写入是 last-writer-wins（过渡形态）` };
  }
  if (listenerStatus === 'listening') return { ok: true, warn: null };
  if (role === 'all') {
    return { ok: true, warn: `pg 变更监听未在线（${listenerStatus}）：本进程按单写者假设运行，不要再起第二个写进程` };
  }
  return {
    ok: false,
    warn: `ROLE=${role} 需要 pg 变更监听在线（当前 ${listenerStatus}）——没有它，第二个写进程会按各自旧快照 diff 互相删数据（v2 E2 / D-1）`,
  };
}
