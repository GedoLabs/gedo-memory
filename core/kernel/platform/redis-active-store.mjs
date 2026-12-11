// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Redis 活跃用户信息读写接口。
 *
 * 键命名：{REDIS_ACTIVE_PREFIX}{userId}（与凭证缓存键空间隔离）
 * 值：JSON { user_id, email, display_name, avatar_url, last_active_at }
 * TTL：REDIS_ACTIVE_TTL_SEC（默认 30 天）
 *
 * 所有函数 best-effort：任何异常捕获后仅打印 warn 日志并返回，不抛出。
 */

import { getRedisClient, isRedisAvailable } from './redis-client.mjs';

const DEFAULT_TTL_SEC = 30 * 24 * 60 * 60;

function activePrefix() {
  return process.env.REDIS_ACTIVE_PREFIX || 'active:';
}

function activeTtlSec() {
  const v = Number(process.env.REDIS_ACTIVE_TTL_SEC);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TTL_SEC;
}

function activeKey(userId) {
  return `${activePrefix()}${userId}`;
}

/**
 * 写入活跃用户信息（touchUser 时调用）。
 * best-effort：任何异常捕获后仅打印 warn 日志并 return，不抛出、不影响主业务。
 */
export async function writeActiveUser(userId, payload) {
  if (!userId || !payload) return;
  if (!isRedisAvailable()) return;

  const client = getRedisClient();
  if (!client) return;

  try {
    const value = JSON.stringify({
      user_id: userId,
      email: payload.email || null,
      display_name: payload.display_name || null,
      avatar_url: payload.avatar_url || null,
      last_active_at: payload.last_active_at || null,
    });
    await client.set(activeKey(userId), value, 'EX', activeTtlSec());
  } catch (err) {
    console.warn('[redis-active] write failed:', err?.message || err);
  }
}

/**
 * 读取活跃用户信息（lastActiveOf 时调用）。
 * 不可达或未命中时返回 { last_active_at: null }（触发回源数据库）。
 * @returns {Promise<{hit: boolean, data?: object, last_active_at?: string|null}>}
 */
export async function readActiveUser(userId) {
  if (!userId) return { hit: false, last_active_at: null };
  if (!isRedisAvailable()) return { hit: false, last_active_at: null };

  const client = getRedisClient();
  if (!client) return { hit: false, last_active_at: null };

  try {
    const raw = await client.get(activeKey(userId));
    if (!raw) return { hit: false, last_active_at: null };
    const data = JSON.parse(raw);
    if (!data) return { hit: false, last_active_at: null };
    return { hit: true, data, last_active_at: data.last_active_at || null };
  } catch (err) {
    console.warn('[redis-active] read failed:', err?.message || err);
    return { hit: false, last_active_at: null };
  }
}

export default { writeActiveUser, readActiveUser };