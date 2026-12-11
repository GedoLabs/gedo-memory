// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/email-code.mjs：邮箱验证码的策略收口——用途白名单、邮箱形状、强制校验开关、发码参数（TTL / 冷却 / 位数）、
 * 校验与消费的分支。码的存储（一次性、尝试次数、冷却）在 store 那边，这里用假 store 只看传了什么、怎么处理回包。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CODE_DIGITS, CODE_MAX_ATTEMPTS, CODE_RESEND_COOLDOWN_MS, CODE_TTL_MS, EMAIL_CODE_PURPOSES, checkEmailCode, emailCodeRequired,
  isValidEmail, issueEmailCode, normalizePurpose,
} from '../../identity/email-code.mjs';
import { withEnv } from './_support.mjs';

test('策略常数：6 位、10 分钟、60 秒冷却、5 次', () => {
  assert.equal(CODE_DIGITS, 6);
  assert.equal(CODE_TTL_MS, 10 * 60 * 1000);
  assert.equal(CODE_RESEND_COOLDOWN_MS, 60 * 1000);
  assert.equal(CODE_MAX_ATTEMPTS, 5);
});

test('用途白名单：八种（persona_request 随 PR #135 分身页第 6 批并入，11-03）；feedback 已移除；带空白的归一化', () => {
  assert.deepEqual(EMAIL_CODE_PURPOSES, ['signup', 'login', 'email_change', 'password_change', 'support', 'inbound_sender', 'step_up', 'persona_request']);
  for (const p of EMAIL_CODE_PURPOSES) assert.equal(normalizePurpose(` ${p} `), p);
  assert.equal(normalizePurpose('feedback'), null);
  assert.equal(normalizePurpose('SIGNUP'), null);
  assert.equal(normalizePurpose(undefined), null);
});

test('isValidEmail：粗形状', () => {
  assert.equal(isValidEmail(' a@b.co '), true);
  assert.equal(isValidEmail('a@b'), false);
  assert.equal(isValidEmail('a b@c.d'), false);
  assert.equal(isValidEmail('@b.co'), false);
  assert.equal(isValidEmail(null), false);
});

test('emailCodeRequired：默认开；0 / false / no 关（灰度兜底）', async () => {
  await withEnv({ AUTH_EMAIL_CODE_REQUIRED: undefined }, () => assert.equal(emailCodeRequired(), true));
  for (const v of ['0', 'false', ' NO ', 'False']) await withEnv({ AUTH_EMAIL_CODE_REQUIRED: v }, () => assert.equal(emailCodeRequired(), false, v));
  for (const v of ['1', 'true', 'yes', '']) await withEnv({ AUTH_EMAIL_CODE_REQUIRED: v }, () => assert.equal(emailCodeRequired(), true, JSON.stringify(v)));
});

test('issueEmailCode：把统一策略交给 store.createEmailCode，原样回传', () => {
  const calls = [];
  const store = { createEmailCode(args) { calls.push(args); return { code: '123456', row: { id: 'c1' } }; } };
  const r = issueEmailCode(store, { purpose: 'signup', email: 'a@b.co' });
  assert.deepEqual(r, { code: '123456', row: { id: 'c1' } });
  assert.deepEqual(calls, [{ purpose: 'signup', email: 'a@b.co', user_id: null, ttlMs: CODE_TTL_MS, cooldownMs: CODE_RESEND_COOLDOWN_MS, digits: CODE_DIGITS }]);
  issueEmailCode(store, { purpose: 'step_up', email: 'a@b.co', userId: 'u1' });
  assert.equal(calls[1].user_id, 'u1');
});

test('checkEmailCode：没码看开关；有码交 store 消费并带上次数上限；store 的错误原样回', async () => {
  const calls = [];
  const store = {
    consumeEmailCode(args) {
      calls.push(args);
      if (args.code === '000000') return { error: 'invalid_code' };
      if (args.code === '999999') return { error: 'too_many_attempts' };
      return { id: 'row', consumed_at: 'now' };
    },
  };
  await withEnv({ AUTH_EMAIL_CODE_REQUIRED: undefined }, () => {
    assert.deepEqual(checkEmailCode(store, { purpose: 'signup', email: 'a@b.co', code: '' }), { ok: false, error: 'code_required' });
    assert.deepEqual(checkEmailCode(store, { purpose: 'signup', email: 'a@b.co', code: '   ' }), { ok: false, error: 'code_required' });
    assert.deepEqual(calls, [], '没码不碰 store');
  });
  await withEnv({ AUTH_EMAIL_CODE_REQUIRED: '0' }, () => {
    assert.deepEqual(checkEmailCode(store, { purpose: 'signup', email: 'a@b.co', code: '' }), { ok: true }, '开关关着、没码放行，且没有 row（二次验证据此不吃这个兜底）');
    assert.deepEqual(checkEmailCode(store, { purpose: 'signup', email: 'a@b.co', code: '000000' }), { ok: false, error: 'invalid_code' }, '开关关着、带了码照常校验');
  });
  const ok = checkEmailCode(store, { purpose: 'login', email: 'a@b.co', code: ' 123456 ' });
  assert.deepEqual(ok, { ok: true, row: { id: 'row', consumed_at: 'now' } });
  assert.deepEqual(calls.at(-1), { purpose: 'login', email: 'a@b.co', code: '123456', maxAttempts: CODE_MAX_ATTEMPTS });
  assert.deepEqual(checkEmailCode(store, { purpose: 'login', email: 'a@b.co', code: '999999' }), { ok: false, error: 'too_many_attempts' });
});

test('store 上没有 createEmailCode / consumeEmailCode（新树组合：码表归内核门面）：退到 mutate 读写同一张 email_codes，发码 → 验码 → 一次性', () => {
  const doc = { email_codes: [] };
  const store = { mutate: (fn) => fn(doc) };
  const issued = issueEmailCode(store, { purpose: 'step_up', email: 'A@Example.com', userId: 'u1' });
  assert.match(issued.code, /^\d{6}$/);
  assert.equal(doc.email_codes.length, 1);
  assert.equal(doc.email_codes[0].email, 'a@example.com');
  assert.notEqual(doc.email_codes[0].code_hash, issued.code, '只存哈希');
  assert.deepEqual(issueEmailCode(store, { purpose: 'step_up', email: 'a@example.com' }).error, 'cooldown');
  assert.equal(checkEmailCode(store, { purpose: 'step_up', email: 'a@example.com', code: issued.code }).ok, true);
  assert.equal(checkEmailCode(store, { purpose: 'step_up', email: 'a@example.com', code: issued.code }).ok, false, '一次性');
  // 旧方法在的时候仍然走旧方法（换装期 legacy 切片）
  const calls = [];
  const legacy = { createEmailCode: (o) => { calls.push(['create', o.purpose]); return { code: '123456', row: {} }; }, consumeEmailCode: (o) => { calls.push(['consume', o.code]); return { id: 'r' }; } };
  issueEmailCode(legacy, { purpose: 'signup', email: 'b@example.com' });
  checkEmailCode(legacy, { purpose: 'signup', email: 'b@example.com', code: '123456' });
  assert.deepEqual(calls, [['create', 'signup'], ['consume', '123456']]);
  assert.throws(() => issueEmailCode({}, { purpose: 'signup', email: 'c@example.com' }), /neither createEmailCode/);
});
