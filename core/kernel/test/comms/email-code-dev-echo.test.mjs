// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 本机验证码回显（v0.22.0 回归 E1，12-11）：AUTH_DEV_ECHO_CODE 显式开、且 NODE_ENV 不是 production 时，sendEmailCode
 * 把码打一行到服务端日志；**生产开了也绝不回显**。发信客户端换成假的，不出网。
 *
 * email.service 经 store/index.mjs 间接 import data-dir.mjs，后者在 import 期要 GEDO_DATA_DIR：给一个空的临时目录再动态 import。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-comms-dev-echo-'));
process.env.GEDO_DATA_DIR = dataDir;
const svc = await import('../../comms/email.service.mjs');
const sent = [];
svc.configureEmailClient({ sendEmail: async (msg) => { sent.push(msg); return { ok: true, skipped: true }; } });
test.after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

const CODE = '418273';
const KEYS = ['NODE_ENV', 'AUTH_DEV_ECHO_CODE'];
/** 这条用例期间把 NODE_ENV / AUTH_DEV_ECHO_CODE 设成给的值（undefined＝删掉），完了还原。 */
function setEnv(t, env) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const apply = (vals) => { for (const k of KEYS) { if (vals[k] === undefined) delete process.env[k]; else process.env[k] = vals[k]; } };
  apply(env);
  t.after(() => apply(saved));
}
/** 调一次 sendEmailCode，收集这期间所有控制台输出（info / log / warn / error / debug），回拼起来的文本。 */
async function consoleDuringSend(t, args = {}) {
  const lines = [];
  for (const m of ['info', 'log', 'warn', 'error', 'debug']) t.mock.method(console, m, (...a) => { lines.push(a.map(String).join(' ')); });
  const before = sent.length;
  await svc.sendEmailCode({ to: 'dev@test.local', code: CODE, purpose: 'signup', ...args });
  assert.equal(sent.length, before + 1, '照常走发信（客户端是假的）');
  return lines.join('\n');
}

test('devEchoCodeEnabled：只认显式开（1 / true / on，大小写不论）且 NODE_ENV 不是 production', () => {
  for (const v of ['1', 'true', 'TRUE', 'on', ' On ']) assert.equal(svc.devEchoCodeEnabled({ NODE_ENV: 'development', AUTH_DEV_ECHO_CODE: v }), true, v);
  for (const v of [undefined, '', '0', 'false', 'off', 'yes', '2']) assert.equal(svc.devEchoCodeEnabled({ NODE_ENV: 'development', AUTH_DEV_ECHO_CODE: v }), false, String(v));
  assert.equal(svc.devEchoCodeEnabled({ AUTH_DEV_ECHO_CODE: '1' }), true, 'NODE_ENV 没设＝非生产');
  assert.equal(svc.devEchoCodeEnabled({ NODE_ENV: 'test', AUTH_DEV_ECHO_CODE: '1' }), true);
  for (const v of ['1', 'true', 'on']) assert.equal(svc.devEchoCodeEnabled({ NODE_ENV: 'production', AUTH_DEV_ECHO_CODE: v }), false, `生产 + ${v}`);
});

test('非生产 + 开关开：日志里一行带用途、收件地址和码', async (t) => {
  setEnv(t, { NODE_ENV: 'development', AUTH_DEV_ECHO_CODE: '1' });
  const out = await consoleDuringSend(t, { purpose: 'login' });
  assert.match(out, /\[dev-echo\] 验证码 login → dev@test\.local：418273/);
});

test('生产 + 开关开：绝不回显——控制台任何一级都不出现这个码', async (t) => {
  setEnv(t, { NODE_ENV: 'production', AUTH_DEV_ECHO_CODE: '1' });
  const out = await consoleDuringSend(t);
  assert.ok(!out.includes(CODE), `生产把验证码打出来了：${out}`);
  assert.ok(!out.includes('[dev-echo]'));
});

test('非生产但开关没开：不回显（缺省行为不变）', async (t) => {
  setEnv(t, { NODE_ENV: 'development', AUTH_DEV_ECHO_CODE: undefined });
  const out = await consoleDuringSend(t);
  assert.ok(!out.includes(CODE), out);
});
