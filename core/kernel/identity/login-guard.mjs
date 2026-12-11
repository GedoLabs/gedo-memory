// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 登录防暴力破解。三层，数都在 rules.mjs：
 *
 *   1. 每 IP 一个令牌桶：密码、邮箱验证码登录、两步验证、二次验证共用。挡的是一个来源刷很多账号。
 *   2. 同账号 + 同 IP 的失败计数：错满 → 这个 IP 对这个账号锁一段时间。挡的是盯着一个账号猜。
 *   3. 同账号所有 IP 合计：错满 → 这个账号的**密码登录**锁一段时间并发邮件。挡的是换着 IP 撞库。
 *      只锁密码这一条路：本人还能用邮箱验证码 / Google / Apple 进来——不然谁都能把别人刷锁。
 *
 * 另有一组按账号的两步验证失败计数（第二步与二次验证共用）。
 *
 * 和 http/rate-limit.mjs 一样是进程内状态：单实例部署够用，多实例要换 Redis（v2 Phase D-3）。
 * 重启清零是可接受的——攻击者也没法靠「等重启」规模化地绕过。
 *
 * 12-11 起是一个工厂（回归第 8 批 F18）：`createLoginGuard(limits)` 按给定阈值起一份各算各的计数；
 * 下面那组模块级导出绑在用 rules.mjs 缺省值建的那一份上，用户登录的行为一字不变。
 * 运营台用自己的阈值另起一份——它只有密码一条路，阈值与用户端不同。
 */
import {
  LOGIN_ACCOUNT_LOCK_MS, LOGIN_ACCOUNT_MAX_FAILURES, LOGIN_ACCOUNT_WINDOW_MS,
  LOGIN_IP_BURST, LOGIN_IP_REFILL_MS,
  LOGIN_PAIR_LOCK_MS, LOGIN_PAIR_MAX_FAILURES, LOGIN_PAIR_WINDOW_MS,
  MFA_USER_LOCK_MAX_MS, MFA_USER_LOCK_MS, MFA_USER_MAX_FAILURES, MFA_USER_WINDOW_MS,
} from './rules.mjs';

/** 缺省阈值（用户登录那一份）。次数写 Infinity＝那一层永不锁。 */
export const DEFAULT_LOGIN_LIMITS = Object.freeze({
  ipBurst: LOGIN_IP_BURST, ipRefillMs: LOGIN_IP_REFILL_MS,
  pairMaxFailures: LOGIN_PAIR_MAX_FAILURES, pairWindowMs: LOGIN_PAIR_WINDOW_MS, pairLockMs: LOGIN_PAIR_LOCK_MS,
  accountMaxFailures: LOGIN_ACCOUNT_MAX_FAILURES, accountWindowMs: LOGIN_ACCOUNT_WINDOW_MS, accountLockMs: LOGIN_ACCOUNT_LOCK_MS,
  mfaMaxFailures: MFA_USER_MAX_FAILURES, mfaWindowMs: MFA_USER_WINDOW_MS, mfaLockMs: MFA_USER_LOCK_MS, mfaLockMaxMs: MFA_USER_LOCK_MAX_MS,
});

function normEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function slide(entry, windowMs, now) {
  entry.hits = entry.hits.filter((t) => now - t < windowMs);
}

function retryAfter(lockedUntil, now) {
  return Math.max(1, Math.ceil((lockedUntil - now) / 1000));
}

const DAY_MS = 24 * 60 * 60 * 1000;
// 定期清掉已经没意义的条目（同 rate-limit.mjs 的 P0-B1：可伪造的 IP 不该能把 Map 撑爆）。
// 内核规矩：import 期不起定时器——第一次记账时才起（unref，不拖住进程退出）；没人登录过的进程里什么都不跑。
const SWEEP_MS = 10 * 60 * 1000;

/**
 * 起一份登录防护计数。limits 没给的项用 DEFAULT_LOGIN_LIMITS。
 * @param {Partial<typeof DEFAULT_LOGIN_LIMITS>} [limits]
 */
export function createLoginGuard(limits = {}) {
  const L = { ...DEFAULT_LOGIN_LIMITS, ...limits };
  const ipBuckets = new Map();      // ip → { tokens, ts }
  const pairFails = new Map();      // `${email}|${ip}` → { hits: number[], lockedUntil }
  const accountFails = new Map();   // email → { hits: number[], lockedUntil, notified }
  const mfaFails = new Map();       // userId → { hits: number[], lockedUntil }

  let sweepTimer = null;
  function sweep() {
    const now = Date.now();
    for (const [k, b] of ipBuckets) if (now - b.ts > L.ipBurst * L.ipRefillMs) ipBuckets.delete(k);
    for (const [k, v] of pairFails) if (v.lockedUntil <= now && v.hits.every((t) => now - t >= L.pairWindowMs)) pairFails.delete(k);
    for (const [k, v] of accountFails) if (v.lockedUntil <= now && v.hits.every((t) => now - t >= L.accountWindowMs)) accountFails.delete(k);
    for (const [k, v] of mfaFails) {
      // 锁的计数要留满 24 小时（加倍靠它），别被清扫提前清掉
      if (v.lockedUntil <= now && v.hits.every((t) => now - t >= L.mfaWindowMs) && (v.locks || []).every((t) => now - t >= DAY_MS)) mfaFails.delete(k);
    }
  }
  function ensureSweep() {
    if (sweepTimer) return;
    sweepTimer = setInterval(sweep, SWEEP_MS);
    sweepTimer.unref?.();
  }

  /** 每 IP 的登录尝试桶。返回 false＝这次不让试（429 rate_limited）。 */
  function loginIpAllow(ip) {
    ensureSweep();
    const key = String(ip || 'unknown');
    const now = Date.now();
    let b = ipBuckets.get(key);
    if (!b) { b = { tokens: L.ipBurst, ts: now }; ipBuckets.set(key, b); }
    const refill = Math.floor((now - b.ts) / L.ipRefillMs);
    if (refill > 0) { b.tokens = Math.min(L.ipBurst, b.tokens + refill); b.ts = now; }
    if (b.tokens <= 0) return false;
    b.tokens -= 1;
    return true;
  }

  /** 这个 IP 的桶下一个令牌还要等几秒（桶没空时 0）。给 429 的 Retry-After 用，不扣令牌。 */
  function loginIpRetryAfter(ip) {
    const b = ipBuckets.get(String(ip || 'unknown'));
    if (!b || b.tokens > 0) return 0;
    return retryAfter(b.ts + L.ipRefillMs, Date.now());
  }

  /**
   * 密码登录前问一句：这个账号（从这个 IP）现在能不能试。
   * @returns {{ locked: false } | { locked: true, scope: 'pair'|'account', retry_after: number }}
   */
  function passwordLoginLock(email, ip) {
    const now = Date.now();
    const e = normEmail(email);
    const acc = accountFails.get(e);
    if (acc?.lockedUntil > now) return { locked: true, scope: 'account', retry_after: retryAfter(acc.lockedUntil, now) };
    const pair = pairFails.get(`${e}|${ip || 'unknown'}`);
    if (pair?.lockedUntil > now) return { locked: true, scope: 'pair', retry_after: retryAfter(pair.lockedUntil, now) };
    return { locked: false };
  }

  /**
   * 记一次密码错。
   * @returns {{ lockedNow: null | 'pair' | 'account', notifyAccountLock: boolean }}
   *   notifyAccountLock：这一次刚好把账号锁上、且这一轮还没发过提醒 → 调用方发一封邮件
   */
  function recordPasswordFailure(email, ip) {
    ensureSweep();
    const now = Date.now();
    const e = normEmail(email);
    const pairKey = `${e}|${ip || 'unknown'}`;
    const pair = pairFails.get(pairKey) || { hits: [], lockedUntil: 0 };
    slide(pair, L.pairWindowMs, now);
    pair.hits.push(now);
    let lockedNow = null;
    if (pair.hits.length >= L.pairMaxFailures) {
      pair.lockedUntil = now + L.pairLockMs;
      pair.hits = [];
      lockedNow = 'pair';
    }
    pairFails.set(pairKey, pair);

    const acc = accountFails.get(e) || { hits: [], lockedUntil: 0, notified: false };
    slide(acc, L.accountWindowMs, now);
    acc.hits.push(now);
    let notifyAccountLock = false;
    if (acc.hits.length >= L.accountMaxFailures) {
      acc.lockedUntil = now + L.accountLockMs;
      acc.hits = [];
      lockedNow = 'account';
      if (!acc.notified) { notifyAccountLock = true; acc.notified = true; }
    }
    if (acc.lockedUntil <= now) acc.notified = false;
    accountFails.set(e, acc);
    return { lockedNow, notifyAccountLock };
  }

  /** 密码对了：清掉这对（账号, IP）的计数。账号级计数不清——别的 IP 上的撞库还在继续。 */
  function recordPasswordSuccess(email, ip) {
    pairFails.delete(`${normEmail(email)}|${ip || 'unknown'}`);
  }

  /** 两步验证 / 二次验证：这个账号现在能不能再试。 */
  function mfaLock(userId) {
    const now = Date.now();
    const m = mfaFails.get(userId);
    if (m?.lockedUntil > now) return { locked: true, retry_after: retryAfter(m.lockedUntil, now) };
    return { locked: false };
  }

  /**
   * 记一次第二步 / 二次验证错码。返回这一次是否刚好锁上、锁多久。
   * 24 小时内每多锁一次，时长翻倍（15 分钟 → 30 → 1 小时 …，封顶 24 小时）：拿着密码的人不能靠「等锁过去再试」
   * 一天试上千次 6 位码（10-13 审查：固定 15 分钟锁 ≈ 一天 960 次、一个月约 8% 猜中）。
   */
  function recordMfaFailure(userId) {
    ensureSweep();
    const now = Date.now();
    const m = mfaFails.get(userId) || { hits: [], lockedUntil: 0, locks: [] };
    slide(m, L.mfaWindowMs, now);
    m.locks = (m.locks || []).filter((t) => now - t < DAY_MS);
    m.hits.push(now);
    let lockedNow = false;
    let lockMs = 0;
    if (m.hits.length >= L.mfaMaxFailures) {
      m.locks.push(now);
      lockMs = Math.min(L.mfaLockMaxMs, L.mfaLockMs * 2 ** (m.locks.length - 1));
      m.lockedUntil = now + lockMs;
      m.hits = [];
      lockedNow = true;
    }
    mfaFails.set(userId, m);
    return { lockedNow, lockMs };
  }

  function recordMfaSuccess(userId) {
    mfaFails.delete(userId);
  }

  /** 清空全部计数（连清扫定时器一起停，下次记账再起）。测试用。 */
  function reset() {
    ipBuckets.clear(); pairFails.clear(); accountFails.clear(); mfaFails.clear();
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  }

  return {
    limits: Object.freeze(L),
    loginIpAllow, loginIpRetryAfter, passwordLoginLock, recordPasswordFailure, recordPasswordSuccess,
    mfaLock, recordMfaFailure, recordMfaSuccess, reset,
  };
}

// 用户登录那一份（缺省阈值）。导出名与搬入前一致，旧树 shim 与 identity/index.mjs 照旧拿这几个。
// 写成先解构、再 `export { … };`：test/identity/import-smoke 按源码文本认导出声明（不认 `export const { … } =`）。
const defaultGuard = createLoginGuard();
const {
  loginIpAllow, passwordLoginLock, recordPasswordFailure, recordPasswordSuccess, mfaLock, recordMfaFailure, recordMfaSuccess,
} = defaultGuard;
export { loginIpAllow, passwordLoginLock, recordPasswordFailure, recordPasswordSuccess, mfaLock, recordMfaFailure, recordMfaSuccess };

/** 只给测试用：清空缺省那一份的全部计数（连清扫定时器一起停，下次记账再起）。 */
export function _resetLoginGuardForTests() {
  defaultGuard.reset();
}
