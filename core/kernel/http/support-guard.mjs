// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 登录外客服通道的防护。
 *
 * 这条通道按定义服务的是**最需要帮助的人**：忘密码、收不到验证码、只有 OAuth、
 * 误删账号。所以每一层都要挡住滥用，又不能把真正卡住的人挡在门外 —— 这是本文件
 * 全部取舍的来源。
 *
 * 四层，各挡各的：
 *   ① IP 令牌桶     —— 挡单机连点。换 IP 即绕开，故不作主防线。
 *   ② 邮箱验证码    —— **必须独立于注册发码那条路由**（见下方长注释）。
 *   ③ 写入量上限    —— 评审补的第四层。美元预算保护的是 LLM 账单，**不是 store**。
 *   ④ janitor 过期  —— 未验证工单 24h 清掉（在 server.mjs 的 support-janitor 里）。
 *
 * 桶都是进程内的（同 rate-limit.mjs）。多实例部署时这里要换 Redis。
 */

// ── ① IP 令牌桶 ──────────────────────────────────────────────────────────────
//
// 两个桶分开：建单是重动作（写库 + 发信），提问/查看是轻动作。共用一个桶会让
// 「反复刷新自己的工单页」把建单额度耗掉。
const createBucket = new Map();
const CREATE_CAP = Number(process.env.SUPPORT_CREATE_BURST || 3);
const CREATE_REFILL_MS = Number(process.env.SUPPORT_CREATE_REFILL_MS || 10 * 60_000);

const verifyBucket = new Map();
const VERIFY_CAP = Number(process.env.SUPPORT_VERIFY_BURST || 6);
const VERIFY_REFILL_MS = Number(process.env.SUPPORT_VERIFY_REFILL_MS || 5 * 60_000);

function take(map, key, cap, refillMs) {
  const now = Date.now();
  let b = map.get(key);
  if (!b) { b = { tokens: cap, ts: now }; map.set(key, b); }
  const refill = Math.floor((now - b.ts) / refillMs);
  if (refill > 0) { b.tokens = Math.min(cap, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

export const supportCreateAllow = (ip) => take(createBucket, `c:${ip}`, CREATE_CAP, CREATE_REFILL_MS);

/**
 * 验证码发送额度。
 *
 * **刻意不复用 `emailCodeRateAllow`**：那个桶是注册发码在用的（burst 8 / 5min 回充 1）。
 * 共用的话，一个人反复申请客服验证码就能把**注册**发码额度吃光 —— 新用户收不到码，
 * 看起来像后端故障。两条通道的额度必须各算各的。
 */
export const supportVerifyAllow = (ip) => take(verifyBucket, `v:${ip}`, VERIFY_CAP, VERIFY_REFILL_MS);

// 已回满的桶等价于不存在，定期清掉（P0-B1 的内存耗尽向量，同 rate-limit.mjs）。
const sweep = setInterval(() => {
  const now = Date.now();
  for (const [k, b] of createBucket) if (now - b.ts > CREATE_CAP * CREATE_REFILL_MS) createBucket.delete(k);
  for (const [k, b] of verifyBucket) if (now - b.ts > VERIFY_CAP * VERIFY_REFILL_MS) verifyBucket.delete(k);
}, 10 * 60_000);
sweep.unref?.();

// ── ③ 写入量上限 ────────────────────────────────────────────────────────────
//
// **美元预算保护的是 LLM 账单，不是 store。** store 是一张整份水化的文档表，
// `writeStorePg` 每次全量重持久化 —— 主方案 §1.3-2 已经点名它是第一个爆的点。
// 所以未验证工单本身要有一个总量闸：满了就拒绝新建（而不是继续写），配合 janitor
// 的 24h 过期，未验证队列按构造不会无限增长。
//
// ⚠ 这个闸是**全局**的，不是按 IP —— 按 IP 的那层已经在 ① 了。它挡的是分布式来源。
const UNVERIFIED_CAP = Number(process.env.SUPPORT_UNVERIFIED_CAP || 200);

export function unverifiedCapReached(store) {
  try {
    return store.listSupportTickets({ status: 'unverified', limit: 1e9 }).total >= UNVERIFIED_CAP;
  } catch {
    // 数不出来时**放行**：这一层是防滥用的加分项，不该因为自己出错而把求助的人挡在门外。
    return false;
  }
}

export const SUPPORT_GUARD_LIMITS = {
  createBurst: CREATE_CAP,
  createRefillMs: CREATE_REFILL_MS,
  verifyBurst: VERIFY_CAP,
  verifyRefillMs: VERIFY_REFILL_MS,
  unverifiedCap: UNVERIFIED_CAP,
};

/** 测试用：清桶。 */
export function _resetSupportGuard() { createBucket.clear(); verifyBucket.clear(); }
