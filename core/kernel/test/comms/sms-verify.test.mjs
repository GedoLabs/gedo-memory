// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 短信验证码通道，不出网的部分：驱动选择（env 开关、生产拒用 dev）、dev 驱动的发 / 验 / 过期 / 次数上限、
 * 测试驱动注入、码格式前置校验。Twilio 驱动要真网，不在这里。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSmsAvailable, smsProviderName, startVerification, checkVerification,
  _setSmsDriverForTests, _devLastCode, _resetDevSmsForTests,
} from '../../comms/sms/verify.mjs';
import { SMS_CODE_MAX_ATTEMPTS } from '../../identity/rules.mjs';

const SAVED = {};
for (const k of ['SMS_PROVIDER', 'NODE_ENV', 'TWILIO_VERIFY_SERVICE_SID', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN']) { SAVED[k] = process.env[k]; delete process.env[k]; }
test.after(() => { for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
test.afterEach(() => { _setSmsDriverForTests(null); _resetDevSmsForTests(); delete process.env.SMS_PROVIDER; delete process.env.NODE_ENV; });

const quiet = (t) => { for (const m of ['log', 'warn']) t.mock.method(console, m, () => {}); };
const TO = '+6591234567';

test('没有 SMS_PROVIDER → 没有通道：isSmsAvailable=false，发 / 验都回 sms_unavailable', async () => {
  assert.equal(smsProviderName(), null);
  assert.equal(isSmsAvailable(), false);
  assert.deepEqual(await startVerification({ to: TO }), { ok: false, error: 'sms_unavailable' });
  assert.deepEqual(await checkVerification({ to: TO, code: '123456' }), { ok: false, error: 'sms_unavailable' });
});

test('驱动选择：twilio 没配齐＝没有；dev 在生产等于没配', () => {
  process.env.SMS_PROVIDER = 'twilio';
  assert.equal(smsProviderName(), null, '缺 Verify SID 与凭据');
  process.env.TWILIO_VERIFY_SERVICE_SID = 'VAtest';
  assert.equal(smsProviderName(), null, '只有 SID 没凭据');
  process.env.TWILIO_API_KEY_SID = 'SKtest'; process.env.TWILIO_API_KEY_SECRET = 'secret';
  assert.equal(smsProviderName(), 'twilio');
  delete process.env.TWILIO_VERIFY_SERVICE_SID; delete process.env.TWILIO_API_KEY_SID; delete process.env.TWILIO_API_KEY_SECRET;

  process.env.SMS_PROVIDER = 'Dev';
  assert.equal(smsProviderName(), 'dev', '大小写不敏感');
  process.env.NODE_ENV = 'production';
  assert.equal(smsProviderName(), null, '生产拒用 dev 驱动');
  assert.equal(isSmsAvailable(), false);
});

test('dev 驱动：发码 6 位、验对一次性、验错计次、满 SMS_CODE_MAX_ATTEMPTS 作废', async (t) => {
  quiet(t);
  process.env.SMS_PROVIDER = 'dev';
  assert.equal(isSmsAvailable(), true);
  assert.deepEqual(await startVerification({ to: TO, lang: 'zh' }), { ok: true });
  const code = _devLastCode(TO);
  assert.match(code, /^\d{6}$/);
  assert.equal(_devLastCode('+10000000000'), null);

  const wrong = code === '000000' ? '111111' : '000000';
  assert.deepEqual(await checkVerification({ to: TO, code: wrong }), { ok: false, error: 'invalid_code' });
  assert.deepEqual(await checkVerification({ to: TO, code: ` ${code} ` }), { ok: true }, '去空格后命中');
  assert.deepEqual(await checkVerification({ to: TO, code }), { ok: false, error: 'expired_code' }, '一次性：用过即无');

  await startVerification({ to: TO });
  const fresh = _devLastCode(TO);
  const bad = fresh === '000000' ? '111111' : '000000';
  for (let i = 1; i < SMS_CODE_MAX_ATTEMPTS; i++) assert.equal((await checkVerification({ to: TO, code: bad })).error, 'invalid_code', `第 ${i} 次`);
  assert.equal((await checkVerification({ to: TO, code: bad })).error, 'too_many_attempts', `第 ${SMS_CODE_MAX_ATTEMPTS} 次失败即作废`);
  assert.equal((await checkVerification({ to: TO, code: fresh })).error, 'expired_code', '作废后对码也不放行');
});

test('码格式前置校验：非 4–10 位数字直接 invalid_code，不碰驱动', async (t) => {
  quiet(t);
  let hits = 0;
  _setSmsDriverForTests({ async start() { return { ok: true }; }, async check() { hits++; return { ok: true }; } });
  assert.equal(smsProviderName(), 'test');
  assert.equal(isSmsAvailable(), true, '注入了驱动就算有通道，不看 env');
  for (const code of ['', 'abc', '12', '12345678901', '12 34']) assert.deepEqual(await checkVerification({ to: TO, code }), { ok: false, error: 'invalid_code' }, JSON.stringify(code));
  assert.equal(hits, 0);
  assert.deepEqual(await checkVerification({ to: TO, code: '1234' }), { ok: true });
  assert.equal(hits, 1);
});

test('驱动抛异常不外泄：start → sms_send_failed，check → sms_check_failed', async (t) => {
  quiet(t);
  _setSmsDriverForTests({ async start() { throw new Error('boom'); }, async check() { throw new Error('boom'); } });
  assert.deepEqual(await startVerification({ to: TO }), { ok: false, error: 'sms_send_failed' });
  assert.deepEqual(await checkVerification({ to: TO, code: '123456' }), { ok: false, error: 'sms_check_failed' });
});
