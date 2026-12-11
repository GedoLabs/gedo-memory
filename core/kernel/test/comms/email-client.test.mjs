// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Resend 传输层里不出网就能验的两条：未配置 / 无收件人时的 skipped 路径，以及发信日志**不打主题**
 * （旧树 test/email-client-log.test.mjs 的 skipped / untagged 两例；sent / failed 两例要 mock undici，留给旧树的 vitest）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sendEmail, isEmailConfigured, configureEmailFetch } from '../../comms/email/client.mjs';

const CODE = '483920';
const SUBJECT = `${CODE} is your Gedo verification code`;
const TAGS = [{ name: 'template', value: 'email_code' }];

const SAVED = {};
for (const k of ['RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_ENABLED']) { SAVED[k] = process.env[k]; delete process.env[k]; }
test.after(() => { for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

function captureConsole(t) {
  const lines = [];
  for (const m of ['log', 'warn', 'error']) t.mock.method(console, m, (...a) => { lines.push(a.map(String).join(' ')); });
  return lines;
}

test('isEmailConfigured：要 RESEND_API_KEY + EMAIL_FROM，EMAIL_ENABLED=false 是总闸', () => {
  assert.equal(isEmailConfigured(), false);
  process.env.RESEND_API_KEY = 're_test_key';
  assert.equal(isEmailConfigured(), false, '缺 EMAIL_FROM');
  process.env.EMAIL_FROM = 'Gedo <no-reply@mail.example.com>';
  assert.equal(isEmailConfigured(), true);
  process.env.EMAIL_ENABLED = 'false';
  assert.equal(isEmailConfigured(), false, '总闸');
  delete process.env.RESEND_API_KEY; delete process.env.EMAIL_FROM; delete process.env.EMAIL_ENABLED;
});

test('未配置 → { ok:false, skipped:true }，日志只打模板名与掩码收件人，不打主题', async (t) => {
  const lines = captureConsole(t);
  const r = await sendEmail({ to: 'alice@example.com', subject: SUBJECT, html: '<p>x</p>', text: 'x', tags: TAGS });
  assert.deepEqual(r, { ok: false, skipped: true });
  assert.ok(lines.length > 0);
  assert.match(lines.join('\n'), /template=email_code/);
  assert.match(lines.join('\n'), /a\*\*\*@example\.com/);
  for (const l of lines) { assert.ok(!l.includes(CODE), `日志行泄漏了主题：${l}`); assert.ok(!l.includes('verification code'), l); }
});

test('没有收件人 → skipped；没带 tags → template=(untagged)，仍不打主题', async (t) => {
  const lines = captureConsole(t);
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.EMAIL_FROM = 'Gedo <no-reply@mail.example.com>';
  try {
    assert.deepEqual(await sendEmail({ to: '', subject: SUBJECT, html: '', text: '' }), { ok: false, skipped: true });
  } finally { delete process.env.RESEND_API_KEY; delete process.env.EMAIL_FROM; }
  assert.match(lines.join('\n'), /template=\(untagged\)/);
  assert.match(lines.join('\n'), /no recipient/);
  for (const l of lines) assert.ok(!l.includes(CODE), `日志行泄漏了主题：${l}`);
});

test('attachments 原样交给 Resend（filename + base64 content）；不带就不出现这个键', async (t) => {
  captureConsole(t);
  const bodies = [];
  configureEmailFetch(async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ id: 'em_1' }), { status: 200 }); });
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.EMAIL_FROM = 'Gedo <no-reply@mail.example.com>';
  try {
    const content = Buffer.from('%PDF-1.4 test').toString('base64');
    const r = await sendEmail({ to: 'jobs@example.com', subject: 's', html: '<p>x</p>', text: 'x', replyTo: 'cand@example.com', attachments: [{ filename: 'cv.pdf', content }], tags: [{ name: 'template', value: 'inbound_apply' }] });
    assert.deepEqual(r, { ok: true, id: 'em_1' });
    assert.deepEqual(bodies[0].attachments, [{ filename: 'cv.pdf', content }]);
    assert.equal(bodies[0].reply_to, 'cand@example.com');
    await sendEmail({ to: 'jobs@example.com', subject: 's', html: '', text: '' });
    assert.equal('attachments' in bodies[1], false);
  } finally { delete process.env.RESEND_API_KEY; delete process.env.EMAIL_FROM; }
});
