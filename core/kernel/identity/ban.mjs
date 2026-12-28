// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 账号封禁的判定。
 *
 * 规则本身（常量、isBanned、banRecord、邮箱规范化、请求校验）住 ../contract/ban.mjs，这里转出；
 * 这里另有内核自己用的：按邮箱找被封账号、AccountBannedError 与 assertNotBanned（会话守卫 auth.mjs、
 * 会话签发 session.mjs、登录收尾 service.mjs 都要判，而内核在 account 的下层）。
 */
import crypto from 'node:crypto';
import {
  BAN_APPEAL_COOLDOWN_DAYS, BAN_DURATION_DAYS, BAN_NOTE_MAX, BAN_REASONS,
  banPublicView, bannedBody, banRecord, canonicalEmail, isBanned, normalizeBanRequest, normalizeUnbanRequest,
  TOMBSTONE_BAN_REASONS, tombstoneActive, tombstoneAsBanned, tombstoneFromBan, tombstoneView,
} from '../contract/ban.mjs';
import { deriveTokenSecret } from './crypto.mjs';

// 先 import 再导出（不写 export … from）：test/identity/import-smoke.test.mjs 按源文件里的导出声明核对 public.json
export {
  BAN_APPEAL_COOLDOWN_DAYS, BAN_DURATION_DAYS, BAN_NOTE_MAX, BAN_REASONS,
  banPublicView, bannedBody, banRecord, canonicalEmail, isBanned, normalizeBanRequest, normalizeUnbanRequest,
  TOMBSTONE_BAN_REASONS, tombstoneActive, tombstoneAsBanned, tombstoneFromBan, tombstoneView,
};

/**
 * 墓碑的键：规范化邮箱（canonicalEmail，gmail 加点、+后缀算同一个）的带密钥哈希。密钥由 JWT_SECRET 经 HKDF 派生（用途标签
 * email-tombstone/v1），库里只有哈希——没有密钥反推不出是哪个邮箱，拿到库的人也不能拿常见邮箱逐个撞。
 * 换了 JWT_SECRET 旧墓碑整体失效（与 opaqueUserRef 同一个取舍）。认不出邮箱形状回 null。
 */
export function emailTombstoneKey(email, rootSecret = process.env.JWT_SECRET || 'gedo-dev-insecure-jwt-secret') {
  const want = canonicalEmail(email);
  const at = want.lastIndexOf('@');
  if (at <= 0 || at === want.length - 1) return null;
  return crypto.createHmac('sha256', deriveTokenSecret(rootSecret, 'email-tombstone/v1')).update(want).digest('hex');
}

/**
 * 建号前的那一问：这个邮箱（规范化后）是不是一个此刻封着的账号，或者一条还算数的墓碑。
 * 回被封账号行，或墓碑变成的被封账号形状（tombstoneAsBanned）；都不是回 null。
 * store 要有 listAllUsers（账号表）；有 emailTombstoneFor 才查墓碑（account 的切片与旧 store 都有，同名同义）。
 * 墓碑只挡**建号**：这个邮箱眼下就有一个账号（getUserByEmail）时不看墓碑——那个号自己封没封由它自己的行说了算
 *（登录收尾的 finishFirstFactor 拦），比如注销删到一半失败、号还在又被解封，墓碑不该把它锁在门外。
 */
export function findBlockedByEmail(store, email, now = Date.now()) {
  const banned = findBannedByEmail(typeof store?.listAllUsers === 'function' ? store.listAllUsers() : [], email, now);
  if (banned) return banned;
  if (typeof store?.getUserByEmail === 'function' && store.getUserByEmail(String(email ?? '').trim().toLowerCase())) return null;
  const row = typeof store?.emailTombstoneFor === 'function' ? store.emailTombstoneFor(email) : null;
  return row && tombstoneActive(row, now) ? tombstoneAsBanned(row) : null;
}

/**
 * 在一批 users 行里找「规范化后与这个邮箱相同、此刻封着」的那个账号；没有回 null。
 * 调用方传自己能拿到的用户列表（account 切片的整表、旧 store 的 listAllUsers）。被封的号极少，
 * 先按 banned_at 筛再比邮箱，整表扫一遍的开销只在注册、发码这类低频入口上。
 */
export function findBannedByEmail(users, email, now = Date.now()) {
  const want = canonicalEmail(email);
  if (!want || !want.includes('@')) return null;
  for (const u of users || []) {
    if (!u?.banned_at || !isBanned(u, now)) continue;
    if (canonicalEmail(u.email) === want) return u;
  }
  return null;
}

/**
 * 签发会话、登录收尾这类「不该替被封账号做下去」的地方抛它；两个总错误处理
 * 把它映射成 403 bannedBody。自己 catch 住的路由按 `isAccountBannedError` 判。
 */
export class AccountBannedError extends Error {
  constructor(user) {
    super('account_banned');
    this.name = 'AccountBannedError';
    this.code = 'account_banned';
    this.status = 403;
    this.ban = banPublicView(user);
  }
}

export function isAccountBannedError(err) {
  return err?.code === 'account_banned' && err?.name === 'AccountBannedError';
}

/** 封着就抛；给签发会话这种「最后一道」用。 */
export function assertNotBanned(user, now = Date.now()) {
  if (isBanned(user, now)) throw new AccountBannedError(user);
}
