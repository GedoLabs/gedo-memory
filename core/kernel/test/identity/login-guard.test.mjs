// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/login-guard.mjs：登录防暴力破解的三层计数（IP 桶 / 账号 + IP / 账号合计）与两步验证的加倍锁。
 * 改写自旧树 test/account-security.test.mjs「登录锁」，加了 IP 桶、加倍、成功清零、import 期不起定时器。
 */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as guard from '../../identity/login-guard.mjs';
import {
  LOGIN_ACCOUNT_MAX_FAILURES, LOGIN_IP_BURST, LOGIN_PAIR_MAX_FAILURES, MFA_USER_LOCK_MAX_MS, MFA_USER_LOCK_MS, MFA_USER_MAX_FAILURES,
} from '../../identity/rules.mjs';

beforeEach(() => guard._resetLoginGuardForTests());

test('每 IP 令牌桶：连发到 burst 用完就 429，别的 IP 不受影响', () => {
  for (let i = 0; i < LOGIN_IP_BURST; i++) assert.equal(guard.loginIpAllow('1.1.1.1'), true, `第 ${i + 1} 次`);
  assert.equal(guard.loginIpAllow('1.1.1.1'), false);
  assert.equal(guard.loginIpAllow('2.2.2.2'), true);
  assert.equal(guard.loginIpAllow(undefined), true, '没有 IP 记到 unknown 一桶');
});

test('同账号 + 同 IP 错满锁这一对，别的 IP 不受影响；邮箱不认大小写；对了清这一对', () => {
  for (let i = 0; i < LOGIN_PAIR_MAX_FAILURES - 1; i++) assert.equal(guard.recordPasswordFailure('a@x.co', '1.1.1.1').lockedNow, null);
  assert.deepEqual(guard.passwordLoginLock('a@x.co', '1.1.1.1'), { locked: false });
  assert.equal(guard.recordPasswordFailure('A@x.co', '1.1.1.1').lockedNow, 'pair');
  const lock = guard.passwordLoginLock('a@x.co', '1.1.1.1');
  assert.equal(lock.locked, true);
  assert.equal(lock.scope, 'pair');
  assert.ok(lock.retry_after >= 1 && lock.retry_after <= 15 * 60);
  assert.deepEqual(guard.passwordLoginLock('a@x.co', '2.2.2.2'), { locked: false });
  // 成功只清这一对；账号级计数不清（别的 IP 上的撞库还在继续）
  guard.recordPasswordSuccess('a@x.co', '1.1.1.1');
  assert.deepEqual(guard.passwordLoginLock('a@x.co', '1.1.1.1'), { locked: false });
});

test('同账号所有 IP 合计错满锁账号、只提醒一次；账号锁优先于对锁', () => {
  let notified = 0;
  let last = null;
  for (let i = 0; i < LOGIN_ACCOUNT_MAX_FAILURES; i++) {
    last = guard.recordPasswordFailure('b@x.co', `10.0.0.${i}`);
    if (last.notifyAccountLock) notified += 1;
  }
  assert.equal(last.lockedNow, 'account');
  assert.equal(notified, 1);
  assert.equal(guard.passwordLoginLock('b@x.co', '9.9.9.9').scope, 'account');
  // 锁着的时候再错，不再重复提醒
  assert.equal(guard.recordPasswordFailure('b@x.co', '9.9.9.9').notifyAccountLock, false);
});

test('两步验证错满锁账号；24 小时内再锁翻倍、封顶；成功清零', () => {
  for (let i = 0; i < MFA_USER_MAX_FAILURES - 1; i++) assert.deepEqual(guard.recordMfaFailure('u1'), { lockedNow: false, lockMs: 0 });
  assert.deepEqual(guard.mfaLock('u1'), { locked: false });
  const first = guard.recordMfaFailure('u1');
  assert.deepEqual(first, { lockedNow: true, lockMs: MFA_USER_LOCK_MS });
  assert.equal(guard.mfaLock('u1').locked, true);
  assert.ok(guard.mfaLock('u1').retry_after > 0);
  // 不等锁过去继续错：第二次锁翻倍
  for (let i = 0; i < MFA_USER_MAX_FAILURES - 1; i++) guard.recordMfaFailure('u1');
  assert.equal(guard.recordMfaFailure('u1').lockMs, MFA_USER_LOCK_MS * 2);
  // 多锁几轮也不超过封顶
  let lockMs = 0;
  for (let round = 0; round < 12; round++) {
    for (let i = 0; i < MFA_USER_MAX_FAILURES - 1; i++) guard.recordMfaFailure('u1');
    lockMs = guard.recordMfaFailure('u1').lockMs;
  }
  assert.equal(lockMs, MFA_USER_LOCK_MAX_MS);
  assert.equal(guard.mfaLock('u2').locked, false, '别的账号不受影响');
  guard.recordMfaSuccess('u1');
  assert.deepEqual(guard.mfaLock('u1'), { locked: false });
});

test('没有 ref 住事件循环的定时器：import 后、记账后都没有（清扫定时器惰性起、unref），子进程自行退出', async () => {
  // getActiveResourcesInfo 只列拖着事件循环的资源：import 期不该起任何定时器；记账后起的那个 unref 了，照样不在里面。
  // 子进程在 spawnSync 的超时之内退出，就是「没被拖住」的实证。
  const { spawnSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const url = pathToFileURL(new URL('../../identity/login-guard.mjs', import.meta.url).pathname).href;
  const script = `
    const g = await import(${JSON.stringify(url)});
    const before = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    g.loginIpAllow('1.2.3.4');
    g.recordPasswordFailure('a@x.co', '1.2.3.4');
    g.recordMfaFailure('u1');
    const after = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    console.log(JSON.stringify({ before, after }));
  `;
  const started = Date.now();
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 15_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Date.now() - started < 15_000, '子进程自行退出');
  assert.deepEqual(JSON.parse(r.stdout.trim()), { before: 0, after: 0 });
});

test('createLoginGuard：按给定阈值另起一份，与缺省那一份各算各的；Infinity＝那一层不锁', () => {
  const g = guard.createLoginGuard({ ipBurst: 2, ipRefillMs: 60_000, pairMaxFailures: 2, pairLockMs: 1000, accountMaxFailures: Infinity });
  assert.equal(g.limits.pairWindowMs, guard.DEFAULT_LOGIN_LIMITS.pairWindowMs, '没给的项用缺省');
  // IP 桶：两次用完；Retry-After 给到下一个令牌（≤ 60 秒）；缺省那一份不受影响
  assert.equal(g.loginIpRetryAfter('1.1.1.1'), 0);
  assert.equal(g.loginIpAllow('1.1.1.1'), true);
  assert.equal(g.loginIpAllow('1.1.1.1'), true);
  assert.equal(g.loginIpAllow('1.1.1.1'), false);
  const wait = g.loginIpRetryAfter('1.1.1.1');
  assert.ok(wait >= 1 && wait <= 60, `retry ${wait}`);
  assert.equal(guard.loginIpAllow('1.1.1.1'), true, '缺省那一份没被扣');
  // 对锁：错 2 次锁上；缺省那一份同一对没锁
  assert.equal(g.recordPasswordFailure('ops', '1.1.1.1').lockedNow, null);
  assert.equal(g.recordPasswordFailure('ops', '1.1.1.1').lockedNow, 'pair');
  assert.equal(g.passwordLoginLock('ops', '1.1.1.1').scope, 'pair');
  assert.deepEqual(guard.passwordLoginLock('ops', '1.1.1.1'), { locked: false });
  // 账号合计关掉了：换 IP 错多少次都不锁账号
  for (let i = 0; i < 50; i++) g.recordPasswordFailure('ops', `10.0.1.${i}`);
  assert.notEqual(g.passwordLoginLock('ops', '9.9.9.9').scope, 'account');
  g.reset();
  assert.deepEqual(g.passwordLoginLock('ops', '1.1.1.1'), { locked: false });
});
