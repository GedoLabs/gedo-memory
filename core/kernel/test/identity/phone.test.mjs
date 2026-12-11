// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/phone.mjs 与 identity/phone-otp.mjs：手机号归一化 / 展示 / 国家白名单（改写自旧树 test/account-security.test.mjs
 * 「手机号归一化」），短信码这一层的用途绑定、冷却与计数（Twilio 那一侧换成测试驱动；没有驱动就只测挡在它前面的分支）。
 */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { isSmsCountryAllowed, maskPhone, normalizePhone, redactPhone, smsCountryOptions } from '../../identity/phone.mjs';
import { PHONE_CODE_PURPOSES, _resetPhoneOtpForTests, checkPhoneCode, phoneAttemptAllow, sendPhoneCode } from '../../identity/phone-otp.mjs';
import { SMS_CODE_TTL_MS, SMS_DEFAULT_COUNTRIES, SMS_PHONE_COOLDOWN_MS } from '../../identity/rules.mjs';
import { captureWarn, withEnv } from './_support.mjs';

test('normalizePhone：带区号 / 本国写法 / 00 前缀 / 长途前缀 0 / +1 的美加', () => {
  assert.deepEqual(normalizePhone('+65 9123 4567'), { ok: true, e164: '+6591234567', country: 'SG' });
  assert.deepEqual(normalizePhone('9123-4567', 'sg'), { ok: true, e164: '+6591234567', country: 'SG' });
  assert.deepEqual(normalizePhone('0065 91234567'), { ok: true, e164: '+6591234567', country: 'SG' });
  assert.deepEqual(normalizePhone('090-1234-5678', 'JP'), { ok: true, e164: '+819012345678', country: 'JP' });
  assert.deepEqual(normalizePhone('0912 345 678', 'TW'), { ok: true, e164: '+886912345678', country: 'TW' });
  assert.deepEqual(normalizePhone('(415) 555-0100', 'US'), { ok: true, e164: '+14155550100', country: 'US' });
  assert.deepEqual(normalizePhone('+1 604 555 0100', 'CA'), { ok: true, e164: '+16045550100', country: 'CA' });
  assert.deepEqual(normalizePhone('+1 604 555 0100'), { ok: true, e164: '+16045550100', country: 'US' }, '+1 没给国家归 US');
  assert.deepEqual(normalizePhone('6591234567', 'SG'), { ok: true, e164: '+6591234567', country: 'SG' });
});

test('本国写法里多写了区号：去掉后位数对才去（10-13 审查）', () => {
  assert.deepEqual(normalizePhone('62812345678', 'ID'), { ok: true, e164: '+62812345678', country: 'ID' });
  assert.deepEqual(normalizePhone('6421123456', 'NZ'), { ok: true, e164: '+6421123456', country: 'NZ' });
  assert.deepEqual(normalizePhone('6512 3456', 'SG'), { ok: true, e164: '+6565123456', country: 'SG' }, '新加坡座机以 65 开头不被误剥');
});

test('+1 的加勒比 / 美国海外领地区号不当成美国', () => {
  assert.deepEqual(normalizePhone('+1 876 555 0100'), { ok: false, error: 'country_not_supported' });
  assert.deepEqual(normalizePhone('(787) 555-0100', 'US'), { ok: false, error: 'country_not_supported' });
});

test('拒：位数不对、认不出的区号、字母、没国家的本国写法、空', () => {
  assert.deepEqual(normalizePhone('+65 9123 456'), { ok: false, error: 'invalid_phone' });
  assert.deepEqual(normalizePhone('+7 912 345 6789'), { ok: false, error: 'country_not_supported' });
  assert.deepEqual(normalizePhone('9123abcd', 'SG'), { ok: false, error: 'invalid_phone' });
  assert.deepEqual(normalizePhone('91234567'), { ok: false, error: 'invalid_phone' });
  assert.deepEqual(normalizePhone('91234567', 'ZZ'), { ok: false, error: 'country_not_supported' });
  assert.deepEqual(normalizePhone(''), { ok: false, error: 'invalid_phone' });
  assert.deepEqual(normalizePhone(null), { ok: false, error: 'invalid_phone' });
});

test('白名单默认不含中国大陆，可被 SMS_ALLOWED_COUNTRIES 覆盖（表外的码忽略）；选择器按白名单顺序给区号', async () => {
  await withEnv({ SMS_ALLOWED_COUNTRIES: undefined }, () => {
    assert.equal(isSmsCountryAllowed('SG'), true);
    assert.equal(isSmsCountryAllowed('sg'), true);
    assert.equal(isSmsCountryAllowed('CN'), false);
    assert.deepEqual(smsCountryOptions().map((o) => o.country), [...SMS_DEFAULT_COUNTRIES]);
    assert.deepEqual(smsCountryOptions()[0], { country: 'SG', dial_code: '+65' });
  });
  await withEnv({ SMS_ALLOWED_COUNTRIES: 'cn, sg, ZZ' }, () => {
    assert.equal(isSmsCountryAllowed('CN'), true);
    assert.equal(isSmsCountryAllowed('JP'), false);
    assert.deepEqual(smsCountryOptions(), [{ country: 'CN', dial_code: '+86' }, { country: 'SG', dial_code: '+65' }]);
  });
});

test('maskPhone / redactPhone：展示只给区号与末四位；日志只留区号与末两位', () => {
  assert.equal(maskPhone('+6591234567'), '+65 •••• 4567');
  assert.equal(maskPhone('+819012345678'), '+81 •••• 5678');
  assert.equal(maskPhone('+7912345678'), '•••• 5678', '认不出区号只给末四位');
  assert.equal(maskPhone('nope'), '');
  assert.equal(maskPhone(null), '');
  assert.equal(redactPhone('+6591234567'), '+659…67');
  assert.equal(redactPhone('+65'), '…');
});

// ── phone-otp：我们这一层 ────────────────────────────────────────────────────

beforeEach(() => _resetPhoneOtpForTests());

test('sendPhoneCode：用途白名单先于一切；没有短信通道回 503，不记任何计数', async () => {
  assert.deepEqual(PHONE_CODE_PURPOSES, ['phone_bind', 'mfa_login', 'step_up']);
  assert.deepEqual(await sendPhoneCode({ userId: 'u1', e164: '+6591234567', country: 'SG', purpose: 'nope' }), { ok: false, status: 400, error: 'invalid_purpose' });
  await withEnv({ SMS_PROVIDER: undefined }, async () => {
    assert.deepEqual(await sendPhoneCode({ userId: 'u1', e164: '+6591234567', country: 'SG', purpose: 'mfa_login' }), { ok: false, status: 503, error: 'sms_unavailable' });
  });
});

test('checkPhoneCode：空码 / 没发过 / 用途对不上都不认', async () => {
  assert.deepEqual(await checkPhoneCode({ userId: 'u1', e164: '+6591234567', purpose: 'mfa_login', code: ' ' }), { ok: false, status: 400, error: 'code_required' });
  assert.deepEqual(await checkPhoneCode({ userId: 'u1', e164: '+6591234567', purpose: 'mfa_login', code: '123456' }), { ok: false, status: 400, error: 'expired_code' });
});

test('phoneAttemptAllow：一小时 20 次，按账号', () => {
  for (let i = 0; i < 20; i++) assert.equal(phoneAttemptAllow('u1'), true, `第 ${i + 1} 次`);
  assert.equal(phoneAttemptAllow('u1'), false);
  assert.equal(phoneAttemptAllow('u2'), true);
});

test('发 → 验全程（测试驱动代替 Twilio）：用途绑定、错码计数、对了清掉、冷却', async (t) => {
  const sms = await import('../../comms/sms/verify.mjs').catch(() => null);
  if (!sms?._setSmsDriverForTests) { t.skip('comms/sms/verify.mjs 没有测试驱动钩子'); return; }
  const sent = [];
  sms._setSmsDriverForTests({
    async start({ to, lang }) { sent.push({ to, lang }); return { ok: true }; },
    async check({ to, code }) { return code === '246810' ? { ok: true } : { ok: false, error: 'invalid_code' }; },
  });
  try {
    await withEnv({ SMS_ALLOWED_COUNTRIES: undefined }, async () => {
      const args = { userId: 'u1', e164: '+6591234567', country: 'SG', purpose: 'phone_bind', ip: '1.1.1.1', lang: 'zh' };
      assert.deepEqual(await sendPhoneCode({ ...args, country: 'CN' }), { ok: false, status: 400, error: 'country_not_supported' });
      assert.deepEqual(sent, [], '挡住的请求不花钱');
      const r = await sendPhoneCode(args);
      assert.deepEqual(r, { ok: true, expires_in: Math.floor(SMS_CODE_TTL_MS / 1000), resend_after: Math.floor(SMS_PHONE_COOLDOWN_MS / 1000) });
      assert.deepEqual(sent, [{ to: '+6591234567', lang: 'zh' }]);
      // 马上再发：冷却
      const again = await sendPhoneCode(args);
      assert.equal(again.error, 'cooldown');
      assert.equal(again.status, 429);
      assert.ok(again.retry_after >= 1 && again.retry_after <= 60);
      // 绑号码发的码不能拿去过两步验证
      assert.deepEqual(await checkPhoneCode({ userId: 'u1', e164: '+6591234567', purpose: 'mfa_login', code: '246810' }), { ok: false, status: 400, error: 'expired_code' });
      // 错码计数，到第 5 次变 too_many_attempts
      for (let i = 1; i <= 4; i++) assert.deepEqual(await checkPhoneCode({ userId: 'u1', e164: '+6591234567', purpose: 'phone_bind', code: '000000' }), { ok: false, status: 400, error: 'invalid_code' }, `第 ${i} 次`);
      assert.deepEqual(await checkPhoneCode({ userId: 'u1', e164: '+6591234567', purpose: 'phone_bind', code: '000000' }), { ok: false, status: 400, error: 'too_many_attempts' });
      assert.deepEqual(await checkPhoneCode({ userId: 'u1', e164: '+6591234567', purpose: 'phone_bind', code: '246810' }), { ok: false, status: 400, error: 'too_many_attempts' }, '锁死后对的码也不行');
      // 重置后对码放行，且一次性
      _resetPhoneOtpForTests();
      await sendPhoneCode(args);
      assert.deepEqual(await checkPhoneCode({ userId: 'u1', e164: '+6591234567', purpose: 'phone_bind', code: '246810' }), { ok: true });
      assert.deepEqual(await checkPhoneCode({ userId: 'u1', e164: '+6591234567', purpose: 'phone_bind', code: '246810' }), { ok: false, status: 400, error: 'expired_code' });
    });
    // 驱动那边的错误映射：发失败的状态码
    sms._setSmsDriverForTests({ async start() { return { ok: false, error: 'sms_country_blocked' }; }, async check() { return { ok: false, error: 'invalid_code' }; } });
    _resetPhoneOtpForTests();
    const { result } = await captureWarn(() => sendPhoneCode({ userId: 'u1', e164: '+6591234567', country: 'SG', purpose: 'mfa_login' }));
    assert.deepEqual(result, { ok: false, status: 400, error: 'country_not_supported' });
  } finally {
    sms._setSmsDriverForTests(null);
  }
});
