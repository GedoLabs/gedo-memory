// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「这次出站是替谁发的」——请求级的用户上下文（AsyncLocalStorage）。
 *
 * 为什么需要它：模型路由（llm/router.mjs）、转写、合成、画图这几个出站口都不知道自己在替谁干活
 * （调用点三十来处，没有一处把 userId 往下传）。而「拒绝把数据交给第三方 AI」（见
 * lib/ai-consent.mjs）必须在**出站那一步**执行：按路由拦会漏掉请求里顺手触发的
 * 后续处理（抽取、复盘、整理），它们走的也是这几个口。
 *
 * 用法：
 *   · server.mjs 给每个请求开一个**新的**上下文（`runWithRequestContext`），鉴权通过时
 *     `setRequestUser` 把用户记进去；请求里派生的异步工作（包括它挂的定时器）都看得见。
 *   · 出站口调 `currentUserId()`。拿到 null ＝ 不在任何用户的请求里（公开页、启动逻辑、批任务），
 *     那些路径各自在入口处按用户过滤（批任务走 `listUsersForJob`）。
 *   · 批任务里要替某个人跑、又想让出站口认得他：`runAsUser(userId, fn)`。
 *
 * ⚠ 不用 `enterWith`：它改的是当前异步资源的存储，同一条 keep-alive 连接上的下一个请求会
 * 继承上一个人的身份。每个请求 `run` 一个新对象、鉴权时改这个对象的字段，才不会串。
 *
 * 所在地（country）有三种来路：
 *   · 用户自己的请求：Cloudflare 边缘给的 cf-ipcountry（`runWithRequestContext` 的 init.country）。
 *   · 替一通电话干活的请求（talk-agent / call-agent 从 LiveKit、内网打回来）：边缘看到的是 agent 自己在哪，
 *     不是打电话的人在哪。路由取到这一通之后用 `setRequestCountry` 换成开这通电话那一刻的所在地。
 *   · 批任务（`runAsUser`）：没有请求，用这个人**最近一次**的所在地——本进程里见过的最后一次登录态请求，
 *     没见过就看最近一次登录会话记下的国家（`setAccessCountrySeed` 接进来的那份，一小时重读一次）。都没有才是 null。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

/**
 * 每个 HTTP 请求一个新的上下文。
 * init.country：这次请求的所在地（Cloudflare 边缘给的 cf-ipcountry，经 identity/devices.mjs 的 requestCountry 认过），
 * 给模型路由按地区换车道用（llm/regions.mjs）；不知道就是 null。只在后台用，不对用户显示。
 */
export function runWithRequestContext(fn, init = {}) {
  return als.run({ userId: null, country: init?.country || null }, fn);
}

/** 鉴权通过后记下是谁。不在请求上下文里调用时什么都不做。 */
export function setRequestUser(userId) {
  const ctx = als.getStore();
  if (ctx) ctx.userId = userId || null;
}

/**
 * 把这次请求的所在地换成别的（替一通电话干活的请求：换成开这通电话的人当时在哪，见文件头）。
 * 认不出的码当 null。不在请求上下文里调用时什么都不做。
 */
export function setRequestCountry(country) {
  const ctx = als.getStore();
  if (ctx) ctx.country = codeOf(country);
}

/** 本进程见过的每个人最后一次的所在地（只在内存里；重启后由 seed 兜底）。 */
const recentCountry = new Map();
const RECENT_MAX = 50_000;
/** 最近一次登录会话的国家：() => [{ user_id, country, created_at }]，由内核会话守卫接进来。 */
let seedLoader = null;
let seed = null;
let seededAt = 0;
const SEED_TTL_MS = 60 * 60 * 1000;

function codeOf(v) {
  const c = String(v ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : null;
}

/**
 * 用户自己的会话请求过了鉴权：记下这次的所在地，给之后替 TA 跑的批任务用。
 * 只由会话 token 那条守卫调（令牌 PAT 常从别人的服务器打进来，那不是 TA 在哪）。
 */
export function rememberAccessCountry(userId) {
  const ctx = als.getStore();
  const code = codeOf(ctx?.country);
  if (!userId || !code) return;
  recentCountry.delete(userId);   // 重新插到最后：超上限时先丢最久没来的
  recentCountry.set(userId, code);
  if (recentCountry.size > RECENT_MAX) recentCountry.delete(recentCountry.keys().next().value);
}

/** 接上「最近一次登录会话的国家」那份数据（会话守卫建好时调；测试传 null 拆掉）。 */
export function setAccessCountrySeed(loader) {
  seedLoader = typeof loader === 'function' ? loader : null;
  seed = null;
  seededAt = 0;
}

function seededCountry(userId) {
  if (!seedLoader) return null;
  const now = Date.now();
  if (!seed || now - seededAt > SEED_TTL_MS) {
    const next = new Map();
    try {
      for (const r of seedLoader() || []) {
        const code = codeOf(r?.country);
        if (!code || !r?.user_id) continue;
        const at = String(r.created_at ?? '');
        const prev = next.get(r.user_id);
        if (!prev || at > prev.at) next.set(r.user_id, { code, at });
      }
    } catch { /* 读不到就当不知道：批任务照旧走主车道 */ }
    seed = next;
    seededAt = now;
  }
  return seed.get(userId)?.code ?? null;
}

/** 这个人最近一次的所在地（见文件头）；不知道回 null。 */
export function lastAccessCountry(userId) {
  if (!userId) return null;
  return recentCountry.get(userId) ?? seededCountry(userId);
}

/** 以某个用户的身份跑 fn（批任务、测试）。所在地用这个人最近一次的（见文件头），不知道就是 null。 */
export function runAsUser(userId, fn) {
  return als.run({ userId: userId || null, country: lastAccessCountry(userId) }, fn);
}

export function currentUserId() {
  return als.getStore()?.userId ?? null;
}

/** 这次请求的所在地两位码；不在请求里、或不知道，回 null。 */
export function currentRequestCountry() {
  return als.getStore()?.country ?? null;
}

export default { runWithRequestContext, setRequestUser, setRequestCountry, rememberAccessCountry, setAccessCountrySeed, lastAccessCountry, runAsUser, currentUserId, currentRequestCountry };
