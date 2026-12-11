// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 批量注册识别。纯函数，零依赖。
 *
 * 起因：12-04 一个人一天用同一个 IP 注册了 15 个号（一次性邮箱）拿来探测内网。
 *
 * 注册 IP 不另存字段：每次注册都写一条 `signup` 安全事件（带 ip，留 365 天），这里只从那些事件里数。
 * 三边读同一页：
 *   · 注册路由（新树 account 的 signup.mjs、旧树 domains/auth/routes.mjs）：同一 IP 窗口内已注册满 limit 个 → 429 rate_limited，不建号；
 *   · 运营台功能可用性表：窗口内同一 IP 注册 ≥ SIGNUP_IP_ALERT_AT 个 → 红并发提醒信；
 *   · 运营台用户列表：按注册 IP 聚合、按 IP 筛（注册 IP＝这个号最早那条 signup 事件的 ip）。
 *
 * 门槛（12-04 按推荐定，见计划「要用户拍的」第 11 条）：24 小时内满 5 个限速、≥ 3 个告警。办公室、校园网共用出口偶尔会撞上——
 * 撞上的人换个网络或第二天再注册；`SIGNUP_IP_DAILY_LIMIT` 可调，0＝不限。
 *
 * IP 取自 `clientIp`（X-Forwarded-For 第一段）：生产 nginx 用 Cloudflare 还原出的 $remote_addr **覆盖** 这个头（nginx-http.conf），
 * 客户端自己带的伪造不进来。本机回环（127.0.0.0/8、::1）与认不出的（unknown）不计不拦：本机开发、测试一个进程里建很多号，
 * 生产的请求不会从回环来。
 */

export const SIGNUP_IP_WINDOW_MS = 24 * 3600_000;
/** 同一 IP 窗口内最多注册几个号；满了之后再注册回 429。 */
export const SIGNUP_IP_LIMIT_DEFAULT = 5;
/** 同一 IP 窗口内注册到几个号就告警。 */
export const SIGNUP_IP_ALERT_AT = 3;

/** 环境变量 SIGNUP_IP_DAILY_LIMIT：没设或写坏 → 缺省；0 → 不限。 */
export function signupIpLimitOf(env = {}) {
  const raw = env?.SIGNUP_IP_DAILY_LIMIT;
  if (raw === undefined || raw === null || String(raw).trim() === '') return SIGNUP_IP_LIMIT_DEFAULT;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : SIGNUP_IP_LIMIT_DEFAULT;
}

/** 本机回环与认不出的来源：不计不拦。 */
export function isUncountedIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  return !s || s === 'unknown' || s === '::1' || s.startsWith('127.') || s.startsWith('::ffff:127.');
}

const isSignup = (e) => e && e.type === 'signup' && !isUncountedIp(e.ip);
const atOf = (e) => Date.parse(e?.created_at || '') || 0;

/** 这个 IP 在窗口内注册了几个号。 */
export function recentSignupsFrom(events, ip, { now = Date.now(), windowMs = SIGNUP_IP_WINDOW_MS } = {}) {
  if (isUncountedIp(ip)) return 0;
  const since = now - windowMs;
  let n = 0;
  for (const e of events || []) if (isSignup(e) && e.ip === ip && atOf(e) > since) n += 1;
  return n;
}

/** 这次注册要不要拦：limit 为 0 或没有 IP（认不出来源）不拦。 */
export function signupIpBlocked(events, ip, { now = Date.now(), limit = SIGNUP_IP_LIMIT_DEFAULT, windowMs = SIGNUP_IP_WINDOW_MS } = {}) {
  if (!limit || isUncountedIp(ip)) return false;
  return recentSignupsFrom(events, ip, { now, windowMs }) >= limit;
}

/**
 * 按注册 IP 聚合：窗口内（windowMs 为 null＝不限时间）注册数 ≥ min 的 IP，多的在前。
 * @returns {Array<{ ip: string, n: number, first_at: string, last_at: string, user_ids: string[] }>}
 */
export function signupGroups(events, { now = Date.now(), windowMs = SIGNUP_IP_WINDOW_MS, min = 2 } = {}) {
  const since = windowMs == null ? -Infinity : now - windowMs;
  const by = new Map();
  for (const e of events || []) {
    if (!isSignup(e) || atOf(e) <= since) continue;
    const g = by.get(e.ip) || { ip: e.ip, n: 0, first_at: e.created_at, last_at: e.created_at, user_ids: [] };
    g.n += 1;
    if (String(e.created_at) < String(g.first_at)) g.first_at = e.created_at;
    if (String(e.created_at) > String(g.last_at)) g.last_at = e.created_at;
    if (e.user_id && !g.user_ids.includes(e.user_id)) g.user_ids.push(e.user_id);
    by.set(e.ip, g);
  }
  return [...by.values()].filter((g) => g.n >= min).sort((a, b) => b.n - a.n || String(b.last_at).localeCompare(String(a.last_at)));
}

/** 每个号的注册 IP（最早那条 signup 事件的 ip）：Map<user_id, ip>。 */
export function signupIpByUser(events) {
  const out = new Map();
  const at = new Map();
  for (const e of events || []) {
    if (!isSignup(e) || !e.user_id) continue;
    const t = atOf(e);
    if (!out.has(e.user_id) || t < at.get(e.user_id)) { out.set(e.user_id, e.ip); at.set(e.user_id, t); }
  }
  return out;
}
