// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/password-policy.mjs：新密码规则（NIST 800-63B 思路——要长度、拦常见弱密码与「就是邮箱」，
 * 不要求混排）。改写自旧树 test/account-security.test.mjs「新密码规则」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkNewPassword } from '../../identity/password-policy.mjs';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../../identity/rules.mjs';

test('长度、常见弱密码、等于邮箱、全同字符；错误码恒为 weak_password，reason 说明细', () => {
  assert.deepEqual(checkNewPassword('short1'), { ok: false, error: 'weak_password', reason: 'too_short' });
  assert.deepEqual(checkNewPassword('x'.repeat(PASSWORD_MAX_LENGTH) + 'y'), { ok: false, error: 'weak_password', reason: 'too_long' });
  assert.equal(checkNewPassword('ab'.repeat(PASSWORD_MAX_LENGTH / 2)).ok, true, '刚好到上限可以（长度先于其他规则：全同字符的 129 位报 too_long 而不是 repetitive）');
  assert.equal(checkNewPassword('Password').reason, 'common', '不认大小写');
  assert.equal(checkNewPassword('12345678').reason, 'common');
  assert.equal(checkNewPassword('gedo1234').reason, 'common');
  assert.equal(checkNewPassword('aaaaaaaaaa').reason, 'repetitive');
  assert.equal(checkNewPassword('alice.wong', { email: 'Alice.Wong@example.com' }).reason, 'matches_email');
  assert.equal(checkNewPassword('alice.wong@example.com', { email: 'alice.wong@example.com' }).reason, 'matches_email');
  assert.equal(checkNewPassword('bob12345', { email: 'bob@example.com' }).ok, true, '本地部分不足 4 位不拿来比');
  assert.deepEqual(checkNewPassword('correct horse battery'), { ok: true });
  assert.deepEqual(checkNewPassword('correct horse battery', { email: null }), { ok: true });
  assert.equal(checkNewPassword(undefined).reason, 'too_short');
});

test('按码点数长度：一个 emoji 算一位；8 个码点就够', () => {
  assert.equal(PASSWORD_MIN_LENGTH, 8);
  assert.deepEqual(checkNewPassword('我的密码很长了🙂'), { ok: true });
  assert.equal('我的密码七位🙂'.length, 8, 'UTF-16 单元数是 8');
  assert.equal([...'我的密码七位🙂'].length, 7, '码点数是 7');
  assert.deepEqual(checkNewPassword('我的密码七位🙂'), { ok: false, error: 'weak_password', reason: 'too_short' });
});
