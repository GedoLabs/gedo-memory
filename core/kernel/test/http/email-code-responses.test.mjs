// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 验证码发送 / 拒绝的统一响应（工厂：需要 store）。发信那头不配 RESEND_API_KEY / EMAIL_FROM 就只记一条 warn、不出网。
 * 注意它经 comms/email.service.mjs 走到 identity / store：那两边 import 不通时本文件整体红——看 import-smoke 的逐文件结果定位。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeRes, json } from './_helpers.mjs';

delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_FROM;
process.env.EMAIL_ENABLED = 'false';
process.env.CORS_ORIGIN = 'https://app.example';
// comms/email.service → store/index → store/data-dir 在 import 期定数据根：给一个临时目录，别让它去找 data/store.json
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-http-email-code-'));
process.env.GEDO_DATA_DIR = dataDir;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
const { createEmailCodeResponders } = await import('../../http/email-code-responses.mjs');

function fakeStore(results) {
  const calls = [];
  return { calls, createEmailCode(args) { calls.push(args); return results.shift(); } };
}
const settle = () => new Promise((r) => setTimeout(r, 20));   // 让发信那个 promise 跑完（失败也只 warn）

test('issueAndSendCode：发码 + 发信 + 200 { ok, expires_in 600, resend_after 60 }；store 收到 TTL / 冷却 / 位数三件套；带 CORS', async (t) => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const store = fakeStore([{ code: '123456' }]);
  const { issueAndSendCode } = createEmailCodeResponders({ store });
  const res = fakeRes({ headers: { origin: 'https://app.example' } });
  issueAndSendCode(res, { purpose: 'login', to: 'a@b.c', locale: 'zh' });
  assert.equal(res.status, 200);
  assert.deepEqual(json(res), { ok: true, expires_in: 600, resend_after: 60 });
  assert.deepEqual(store.calls, [{ purpose: 'login', email: 'a@b.c', user_id: null, ttlMs: 600_000, cooldownMs: 60_000, digits: 6 }]);
  assert.equal(res.headers['access-control-allow-origin'], 'https://app.example');
  await settle();
});

test('带 user：user_id 是 user.id', async (t) => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const store = fakeStore([{ code: '654321' }]);
  const { issueAndSendCode } = createEmailCodeResponders({ store });
  issueAndSendCode(fakeRes(), { purpose: 'email_change', to: 'new@b.c', user: { id: 'u_1', email: 'old@b.c', name: 'N' } });
  assert.equal(store.calls[0].user_id, 'u_1');
  assert.equal(store.calls[0].email, 'new@b.c');
  await settle();
});

test('冷却中：429 cooldown + retry_after（60s 冷却由 store 判，这里只翻成响应）', () => {
  const store = fakeStore([{ error: 'cooldown', retry_after: 42 }]);
  const { issueAndSendCode } = createEmailCodeResponders({ store });
  const res = fakeRes();
  issueAndSendCode(res, { purpose: 'signup', to: 'a@b.c' });
  assert.equal(res.status, 429);
  assert.deepEqual(json(res), { error: 'cooldown', retry_after: 42 });
});

test('rejectCode：把 checkEmailCode 的失败码翻成 400 { error }', () => {
  const { rejectCode } = createEmailCodeResponders({ store: fakeStore([]) });
  for (const code of ['expired', 'mismatch', 'too_many_attempts']) {
    const res = fakeRes();
    rejectCode(res, code);
    assert.equal(res.status, 400);
    assert.deepEqual(json(res), { error: code });
  }
});
