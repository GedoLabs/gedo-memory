// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 写幂等键（APPLE_WATCH_EXECUTION_2026-09 §2.3）——全仓第一处。
 *
 * ── 它补的是什么 ──────────────────────────────────────────────────────────
 * 手表脱机时，打卡与速记先进本地队列、联网再重放。**重放是常态而不是异常**：
 * 网络抖一下、后台窗口被系统掐断、请求发出去但响应没回来，客户端都只能再发一次。
 * 而 `POST /v1/tasks/:id/checkin` 会再写一条活动轨迹、再触发一次 P14 自动化，
 * `POST /v1/memory/episodes` 会再落一条记忆——用户看到的是「我点了一下，怎么有两条」。
 *
 * ── 为什么回**第一次的结果**而不是 200 空体 ───────────────────────────────
 * 客户端要靠响应判断「这条能出队了吗」。给个空的 200，它就分不清「真成功」与
 * 「服务端随口答应」；把第一次的响应原样再给一遍，重放在客户端看来与首次完全一样，
 * 队列逻辑不需要为幂等再长一个分支。
 *
 * ── 在飞中（in_flight）为什么要单独一档 ──────────────────────────────────
 * 两次重放撞在一起时，第二次若按「没见过」处理就还是会写两遍。所以先占位再干活：
 * 占位期间的同键请求回 409，客户端稍后重试即可拿到第一次的结果。占位有 30s 的
 * 短 TTL —— 进程在中途崩了也不会把这个键永久锁死。
 *
 * ── 存内存 ────────────────────────────────────────────────────────────────
 * 单 API 实例。进程重启丢掉记忆的后果是「重放可能写两次」，
 * 回到今天的行为，不会更糟。PG 化之后这层要落表（见 §6-4 立的碑）。
 */

const RESULT_TTL_MS = 24 * 60 * 60 * 1000;   // 记住结果一天：离线队列不会隔夜还在重放
const INFLIGHT_TTL_MS = 30 * 1000;           // 占位短命：中途崩了也不锁死这个键
const MAX_ENTRIES = 20_000;

/** `${userId}:${key}` → { expiresAt, inFlight, status, body } */
const entries = new Map();

function purge(now) {
  for (const [k, v] of entries) if (v.expiresAt <= now) entries.delete(k);
}

/**
 * 客户端请求 id 的规范形。够长才防得住碰撞，够短才不会被拿来当存储用。
 * 认不出的一律当「没给」——**不报错**：幂等是加固，不是新的必填参数，
 * 老客户端不带它照旧工作。
 * @returns {string|null}
 */
export function normalizeRequestId(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s.length < 8 || s.length > 64) return null;
  return /^[A-Za-z0-9_.:-]+$/.test(s) ? s : null;
}

/**
 * 开一次幂等写。
 * @returns {{ state:'fresh' }|{ state:'replay', status:number, body:any }|{ state:'in_flight' }}
 */
export function beginIdempotent(userId, key, now = Date.now()) {
  purge(now);
  const k = `${userId}:${key}`;
  const hit = entries.get(k);
  if (hit) {
    if (hit.inFlight) return { state: 'in_flight' };
    return { state: 'replay', status: hit.status, body: hit.body };
  }
  if (entries.size >= MAX_ENTRIES) {
    // 满了就不占位：宁可退化成「没有幂等」，也不要因为一张内存表把写请求拒掉。
    return { state: 'fresh' };
  }
  entries.set(k, { expiresAt: now + INFLIGHT_TTL_MS, inFlight: true, status: 0, body: null });
  return { state: 'fresh' };
}

/** 写成功：把响应记下来，之后的同键重放原样再给一遍。 */
export function settleIdempotent(userId, key, status, body, now = Date.now()) {
  entries.set(`${userId}:${key}`, { expiresAt: now + RESULT_TTL_MS, inFlight: false, status, body });
}

/**
 * 写失败（抛错 / 4xx / 5xx）：撤掉占位。
 * **失败的结果一律不记**——记住一次 500 会让客户端永远重放不出成功来。
 */
export function abortIdempotent(userId, key) {
  const k = `${userId}:${key}`;
  if (entries.get(k)?.inFlight) entries.delete(k);
}

/** 测试用：清空。 */
export function _resetIdempotency() {
  entries.clear();
}

export default { normalizeRequestId, beginIdempotent, settleIdempotent, abortIdempotent };
