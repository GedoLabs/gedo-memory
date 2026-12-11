// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Redis 客户端单例（best-effort 降级）。
 *
 * 设计要点：
 * - REDIS_HOST 未配置或连接失败时返回 null，不阻断应用启动。
 * - 所有调用方通过 isRedisAvailable() 判断是否可用，不可用时走降级路径。
 * - lazyConnect：构造不立即连接，首次命令才建立，避免启动期阻塞。
 * - maxRetriesPerRequest: null → 命令级不重试，由上层补偿队列负责重试。
 */

import Redis from 'ioredis';

// 换装期注入（§10.3）：旧树的 shim 把自己那份 ioredis 递进来——旧测试 vi.mock('ioredis') 只拦得住旧树解析到的那份；没人注入就用内核自己的
let RedisCtor = Redis;
export function configureRedisDriver(ctor) { if (typeof ctor === 'function') RedisCtor = ctor; }

let _client = null;
let _unavailable = false;
let _unavailableReason = '';

function readEnvInt(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

function shouldDegradeOnUnavailable() {
  return String(process.env.REDIS_DEGRADE_ON_UNAVAILABLE || 'true').toLowerCase() !== 'false';
}

/**
 * 获取 Redis 客户端单例。
 * - 首次调用时按环境变量构造 ioredis 实例（lazyConnect）。
 * - REDIS_HOST 未配置 → 返回 null。
 * - 构造失败 → 返回 null（降级模式）。
 * @returns {import('ioredis').default | null}
 */
export function getRedisClient() {
  if (_client) return _client;
  if (_unavailable) return null;

  const host = process.env.REDIS_HOST;
  if (!host) {
    _unavailable = true;
    _unavailableReason = 'REDIS_HOST not configured';
    console.warn('[redis] unavailable: REDIS_HOST not configured, degrade=on');
    return null;
  }

  try {
    _client = new RedisCtor({
      host,
      port: readEnvInt('REDIS_PORT', 6379),
      password: process.env.REDIS_PASSWORD || undefined,
      db: readEnvInt('REDIS_DB', 0),
      maxRetriesPerRequest: null,
      lazyConnect: true,
      enableReadyCheck: true,
      retryStrategy: (times) => Math.min(times * 200, 2000),
      reconnectOnError: (err) => {
        if (err && /NOAUTH|WRONGPASS/.test(String(err.message || ''))) return false;
        return true;
      },
    });

    _client.on('error', (err) => {
      console.warn('[redis] client error:', err?.message || err);
    });
    _client.on('connect', () => {
      console.log('[redis] connected');
    });
    _client.on('close', () => {
      console.warn('[redis] connection closed');
    });

    _client.connect().catch((err) => {
      console.warn('[redis] connect failed:', err?.message || err);
      if (!shouldDegradeOnUnavailable()) {
        _unavailable = true;
        _unavailableReason = `connect failed: ${err?.message || err}`;
        try { _client.disconnect(); } catch {}
        _client = null;
      }
    });

    return _client;
  } catch (err) {
    console.warn('[redis] init failed:', err?.message || err);
    _unavailable = true;
    _unavailableReason = `init failed: ${err?.message || err}`;
    return null;
  }
}

/**
 * Redis 是否可用（已连接或正在连接）。
 */
export function isRedisAvailable() {
  if (_unavailable) return false;
  if (!_client) return false;
  if (_client.status === 'end' || _client.status === 'close') return false;
  return true;
}

/**
 * 健康检查：返回 { connected, latency_ms }。
 */
export async function redisHealthCheck() {
  if (_unavailable || !_client) {
    return { connected: false, latency_ms: null };
  }
  try {
    const start = Date.now();
    const pong = await _client.ping();
    const latency = Date.now() - start;
    return { connected: pong === 'PONG', latency_ms: latency };
  } catch (err) {
    return { connected: false, latency_ms: null, error: err?.message || String(err) };
  }
}

/**
 * 优雅关闭连接（SIGTERM/SIGINT 时调用）。
 */
export async function closeRedisClient() {
  if (_client) {
    try { await _client.quit(); } catch {}
    _client = null;
  }
}

/** 测试用：重置单例状态。 */
export function __resetRedisForTest() {
  if (_client) {
    try { _client.disconnect(); } catch {}
  }
  _client = null;
  _unavailable = false;
  _unavailableReason = '';
}

export default { getRedisClient, isRedisAvailable, redisHealthCheck, closeRedisClient, __resetRedisForTest };
