// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Redis 凭证缓存读写接口。
 *
 * 键命名：{REDIS_CRED_PREFIX}{email}（email 强制小写规范化）
 * 值：JSON { password_hash, user_id, email, display_name, avatar_url, last_active_at }
 *     其中 password_hash 是 hashPassword() 的对象 { algo, salt, hash }，不是字符串。
 * TTL：REDIS_CRED_TTL_SEC（不配置则永久）
 *
 * 所有函数 best-effort：Redis 不可达或异常时返回结构化结果，不抛出。
 */

import { getRedisClient, isRedisAvailable } from './redis-client.mjs';
import { isPasswordHash } from '../identity/crypto.mjs';

function credPrefix() {
  return process.env.REDIS_CRED_PREFIX || 'cred:';
}

function credTtlSec() {
  const v = Number(process.env.REDIS_CRED_TTL_SEC);
  if (Number.isFinite(v) && v > 0) return v;
  // P0-B2（架构文档 H6）：缺省 24h 兜底 TTL，不再允许永久键。password_hash 在
  // Redis 无限期留存与 PDPA 硬删承诺矛盾，且任何漏网的失效点都会变成永久后门；
  // TTL 只是最后兜底，主失效仍靠写路径的 deleteCredentialCache。
  return 24 * 3600;
}

// 登录热路径的 Redis 读必须有硬超时：ioredis 在断连/重连风暴下 get 可以悬挂很久，
// 而 isRedisAvailable 在 reconnecting 状态仍可能报可用——超时即当 miss 回源。
function withTimeout(promise, ms = 150) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error('redis_timeout')), ms);
      t.unref?.();
    }),
  ]);
}

function credKey(email) {
  return `${credPrefix()}${String(email || '').trim().toLowerCase()}`;
}

// password_hash 是 hashPassword() 的对象产出 { algo, salt, hash }（crypto.mjs），
// 判形一律走 isPasswordHash——此处曾要求 typeof === 'string'，结果每次写入都在
// 触达 Redis 之前返回 invalid_input，缓存永远为空且白喂一条补偿记录。
function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (!isPasswordHash(payload.password_hash)) return false;
  if (typeof payload.user_id !== 'string' || !payload.user_id) return false;
  return true;
}

/**
 * 写入凭证缓存（注册/登录回填时调用）。
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function writeCredentialCache(email, payload) {
  if (!email || !validatePayload(payload)) {
    return { ok: false, error: 'invalid_input' };
  }
  if (!isRedisAvailable()) {
    return { ok: false, error: 'cache_unavailable' };
  }
  const client = getRedisClient();
  if (!client) return { ok: false, error: 'cache_unavailable' };

  const value = JSON.stringify({
    password_hash: payload.password_hash,
    user_id: payload.user_id,
    email: String(email).trim().toLowerCase(),
    display_name: payload.display_name || null,
    avatar_url: payload.avatar_url || null,
    last_active_at: payload.last_active_at || null,
  });

  try {
    const ttl = credTtlSec();
    if (ttl) {
      await client.set(credKey(email), value, 'EX', ttl);
    } else {
      await client.set(credKey(email), value);
    }
    return { ok: true };
  } catch (err) {
    console.warn('[redis-cred] write failed:', err?.message || err);
    return { ok: false, error: 'write_failed' };
  }
}

/**
 * 读取凭证缓存（登录时调用）。
 * @returns {Promise<{hit: boolean, data?: object}>}
 */
export async function readCredentialCache(email) {
  if (!email) return { hit: false };
  if (!isRedisAvailable()) return { hit: false };

  const client = getRedisClient();
  if (!client) return { hit: false };

  try {
    const raw = await withTimeout(client.get(credKey(email)));
    if (!raw) return { hit: false };
    const data = JSON.parse(raw);
    if (!data || !data.password_hash) return { hit: false };
    return { hit: true, data };
  } catch (err) {
    if (err?.message !== 'redis_timeout') console.warn('[redis-cred] read failed:', err?.message || err);
    return { hit: false };
  }
}

/**
 * 更新凭证缓存中的密码哈希（改密时调用）。
 * 采用读-改-写保留其他字段。
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function updateCredentialCachePassword(email, newPasswordHash) {
  // 与 validatePayload 同一形状契约：放行非法形状等于往缓存里投毒——
  // 登录侧 verifyPassword 对非 scrypt 形状恒 false，而命中缓存后不回源（§3.4.5 缺陷 5）。
  if (!email || !isPasswordHash(newPasswordHash)) {
    return { ok: false, error: 'invalid_input' };
  }
  if (!isRedisAvailable()) {
    return { ok: false, error: 'cache_unavailable' };
  }
  const client = getRedisClient();
  if (!client) return { ok: false, error: 'cache_unavailable' };

  try {
    const key = credKey(email);
    const raw = await client.get(key);
    if (!raw) return { ok: false, error: 'not_found' };

    const data = JSON.parse(raw);
    data.password_hash = newPasswordHash;
    const value = JSON.stringify(data);

    const ttl = credTtlSec();
    if (ttl) {
      await client.set(key, value, 'EX', ttl);
    } else {
      await client.set(key, value);
    }
    return { ok: true };
  } catch (err) {
    console.warn('[redis-cred] update password failed:', err?.message || err);
    return { ok: false, error: 'update_failed' };
  }
}

/**
 * 删除凭证缓存（注销账号时调用）。
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function deleteCredentialCache(email) {
  if (!email) return { ok: false, error: 'invalid_input' };
  if (!isRedisAvailable()) return { ok: false, error: 'cache_unavailable' };

  const client = getRedisClient();
  if (!client) return { ok: false, error: 'cache_unavailable' };

  try {
    await client.del(credKey(email));
    return { ok: true };
  } catch (err) {
    console.warn('[redis-cred] delete failed:', err?.message || err);
    return { ok: false, error: 'delete_failed' };
  }
}

export default { writeCredentialCache, readCredentialCache, updateCredentialCachePassword, deleteCredentialCache };