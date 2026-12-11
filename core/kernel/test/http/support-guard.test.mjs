// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 登录外客服通道的防护：① IP 令牌桶（建单 / 验证码两个桶各算各的）③ 未验证工单总量闸。
 * 老家：test/support-public-channel.test.mjs 的 IP 桶一条；其余旧树没单测。额度在 import 期读 env，所以先清 env 钉缺省值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

for (const k of ['SUPPORT_CREATE_BURST', 'SUPPORT_CREATE_REFILL_MS', 'SUPPORT_VERIFY_BURST', 'SUPPORT_VERIFY_REFILL_MS', 'SUPPORT_UNVERIFIED_CAP']) delete process.env[k];
const { supportCreateAllow, supportVerifyAllow, unverifiedCapReached, SUPPORT_GUARD_LIMITS, _resetSupportGuard } = await import('../../http/support-guard.mjs');

test('缺省额度：建单 burst 3 / 10min 回充 1；验证码 burst 6 / 5min 回充 1；未验证工单总量 200', () => {
  assert.deepEqual(SUPPORT_GUARD_LIMITS, { createBurst: 3, createRefillMs: 600_000, verifyBurst: 6, verifyRefillMs: 300_000, unverifiedCap: 200 });
});

test('① IP 令牌桶：建单 burst 用完即拒；换 IP 即绕开（所以它不作主防线，还有②③两层）', () => {
  _resetSupportGuard();
  const ip = '203.0.113.9';
  for (let i = 0; i < SUPPORT_GUARD_LIMITS.createBurst; i++) assert.equal(supportCreateAllow(ip), true, `第 ${i + 1} 次应放行`);
  assert.equal(supportCreateAllow(ip), false);
  assert.equal(supportCreateAllow('203.0.113.10'), true);
});

test('建单与验证码两个桶各算各的：刷验证码吃不掉建单额度，反过来也一样', () => {
  _resetSupportGuard();
  const ip = '198.51.100.7';
  for (let i = 0; i < SUPPORT_GUARD_LIMITS.verifyBurst; i++) assert.equal(supportVerifyAllow(ip), true, `验证码第 ${i + 1} 次`);
  assert.equal(supportVerifyAllow(ip), false);
  assert.equal(supportCreateAllow(ip), true, '建单桶还是满的');
  for (let i = 1; i < SUPPORT_GUARD_LIMITS.createBurst; i++) supportCreateAllow(ip);
  assert.equal(supportCreateAllow(ip), false);
  assert.equal(supportVerifyAllow(ip), false, '验证码桶仍是空的，不因为建单桶动过而变');
});

test('到点回充 1 个、回满封顶；_resetSupportGuard 清桶', (t) => {
  _resetSupportGuard();
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const ip = '192.0.2.1';
  for (let i = 0; i < 3; i++) supportCreateAllow(ip);
  assert.equal(supportCreateAllow(ip), false);
  t.mock.timers.tick(SUPPORT_GUARD_LIMITS.createRefillMs - 1);
  assert.equal(supportCreateAllow(ip), false);
  t.mock.timers.tick(1);
  assert.equal(supportCreateAllow(ip), true);
  assert.equal(supportCreateAllow(ip), false);
  t.mock.timers.tick(SUPPORT_GUARD_LIMITS.createRefillMs * 100);
  for (let i = 0; i < 3; i++) assert.equal(supportCreateAllow(ip), true);
  assert.equal(supportCreateAllow(ip), false, '封顶 3');
  _resetSupportGuard();
  assert.equal(supportCreateAllow(ip), true);
});

test('③ 写入量上限 unverifiedCapReached：按 status=unverified 的 total 比 cap；数不出来放行（防滥用的加分项不该把求助的人挡在门外）', () => {
  const calls = [];
  const storeAt = (total) => ({ listSupportTickets(q) { calls.push(q); return { total, items: [] }; } });
  assert.equal(unverifiedCapReached(storeAt(200)), true);
  assert.equal(unverifiedCapReached(storeAt(201)), true);
  assert.equal(unverifiedCapReached(storeAt(199)), false);
  assert.equal(unverifiedCapReached(storeAt(0)), false);
  assert.deepEqual(calls[0], { status: 'unverified', limit: 1e9 });
  assert.equal(unverifiedCapReached({ listSupportTickets() { throw new Error('pg down'); } }), false);
  assert.equal(unverifiedCapReached({}), false);
  assert.equal(unverifiedCapReached(null), false);
});
