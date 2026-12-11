// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * redis-client / redis-credential-cache / redis-active-store：import 不建连接（规矩 3）；REDIS_HOST 没配时一律降级、不抛。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

for (const k of ['REDIS_HOST', 'REDIS_PORT', 'REDIS_PASSWORD', 'REDIS_DB', 'REDIS_CRED_PREFIX', 'REDIS_CRED_TTL_SEC', 'REDIS_ACTIVE_PREFIX', 'REDIS_ACTIVE_TTL_SEC']) delete process.env[k];

const RC = await import('../../platform/redis-client.mjs');
const Cred = await import('../../platform/redis-credential-cache.mjs');
const Active = await import('../../platform/redis-active-store.mjs');
const { hashPassword } = await import('../../identity/crypto.mjs');

const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };

test('redis-client：import 后没有客户端；REDIS_HOST 没配 → null、不可用、健康检查 connected=false', async () => {
  RC.__resetRedisForTest();
  assert.equal(RC.isRedisAvailable(), false, 'nothing connected at import time');
  assert.equal(await quiet(() => RC.getRedisClient()), null);
  assert.equal(RC.isRedisAvailable(), false);
  assert.deepEqual(await RC.redisHealthCheck(), { connected: false, latency_ms: null });
  await RC.closeRedisClient();
  RC.__resetRedisForTest();
});

test('redis-credential-cache：形状校验在触达 Redis 之前；不可用时结构化降级', async () => {
  RC.__resetRedisForTest();
  const hash = hashPassword('correct-horse-battery');
  assert.deepEqual(await Cred.writeCredentialCache('a@x.com', { password_hash: 'not-an-object', user_id: 'u1' }), { ok: false, error: 'invalid_input' });
  assert.deepEqual(await Cred.writeCredentialCache('', { password_hash: hash, user_id: 'u1' }), { ok: false, error: 'invalid_input' });
  assert.deepEqual(await Cred.writeCredentialCache('a@x.com', { password_hash: hash, user_id: 'u1' }), { ok: false, error: 'cache_unavailable' });
  assert.deepEqual(await Cred.readCredentialCache('a@x.com'), { hit: false });
  assert.deepEqual(await Cred.readCredentialCache(''), { hit: false });
  assert.deepEqual(await Cred.updateCredentialCachePassword('a@x.com', 'nope'), { ok: false, error: 'invalid_input' });
  assert.deepEqual(await Cred.updateCredentialCachePassword('a@x.com', hash), { ok: false, error: 'cache_unavailable' });
  assert.deepEqual(await Cred.deleteCredentialCache('a@x.com'), { ok: false, error: 'cache_unavailable' });
  assert.deepEqual(await Cred.deleteCredentialCache(''), { ok: false, error: 'invalid_input' });
});

test('redis-active-store：不可用时写是空操作、读回 { hit:false, last_active_at:null }', async () => {
  RC.__resetRedisForTest();
  assert.equal(await Active.writeActiveUser('u1', { email: 'a@x.com' }), undefined);
  assert.equal(await Active.writeActiveUser('', { email: 'a@x.com' }), undefined);
  assert.deepEqual(await Active.readActiveUser('u1'), { hit: false, last_active_at: null });
  assert.deepEqual(await Active.readActiveUser(''), { hit: false, last_active_at: null });
});
