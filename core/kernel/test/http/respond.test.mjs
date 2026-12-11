// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 响应层单一出口：CORS 白名单回显、JSON / 文本、内部错误不外泄、423 vault_locked 经 vault 门面判别、SSE 头。
 * 老家：test/sse-headers.test.mjs（no-transform 那条线上级缺陷）；其余是旧树一直没单测的部分。
 * CORS_ORIGIN 在 import 期定死，所以先设 env 再 import。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeRes, json } from './_helpers.mjs';

process.env.CORS_ORIGIN = ' https://app.example , https://alt.example ,';
const { allowOrigin, corsHeaders, sendJson, sendText, sendInternalError, sendVaultLocked, sseHeaders } = await import('../../http/respond.mjs');
const { useOffVaultPort, registerVaultPort, createOffVaultPort } = await import('../../contract/vault-port.mjs');
const Metrics = await import('../../platform/metrics.mjs');

const lockedError = (tier) => Object.assign(new Error('vault: locked'), { code: 'vault_locked', ...(tier ? { tier } : {}) });

test('allowOrigin：按 Origin 白名单回显；未命中 / 拿不到 req 回退首个配置值；配置串去空白与空项', () => {
  assert.equal(allowOrigin(), 'https://app.example');
  assert.equal(allowOrigin({ headers: {} }), 'https://app.example');
  assert.equal(allowOrigin({ headers: { origin: 'https://alt.example' } }), 'https://alt.example');
  assert.equal(allowOrigin({ headers: { origin: 'https://evil.example' } }), 'https://app.example');
});

test('corsHeaders：方法、放行的请求头（含 mcp-* 与 x-gedo-step-up）、暴露头、凭据、vary', () => {
  const h = corsHeaders({ headers: { origin: 'https://alt.example' } });
  assert.equal(h['access-control-allow-origin'], 'https://alt.example');
  assert.equal(h.vary, 'origin');
  assert.equal(h['access-control-allow-methods'], 'GET,POST,PATCH,DELETE,OPTIONS');
  const allowed = h['access-control-allow-headers'].split(',');
  for (const name of ['content-type', 'authorization', 'mcp-protocol-version', 'mcp-session-id', 'x-gedo-step-up']) assert.ok(allowed.includes(name), name);
  assert.equal(h['access-control-expose-headers'], 'mcp-session-id');
  assert.equal(h['access-control-allow-credentials'], 'true');
  assert.equal(corsHeaders()['access-control-allow-origin'], 'https://app.example');
});

test('sendJson：状态、content-type、按字节算的 content-length、额外头合并、end', () => {
  const res = fakeRes();
  sendJson(res, 201, { ok: true, name: '中文' }, { 'x-extra': '1' });
  assert.equal(res.status, 201);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['content-length'], Buffer.byteLength(res.body));
  assert.ok(res.headers['content-length'] > res.body.length, '字节数 ≠ 字符数');
  assert.equal(res.headers['x-extra'], '1');
  assert.deepEqual(json(res), { ok: true, name: '中文' });
  assert.equal(res.writableEnded, true);
});

test('唯一出口补正 CORS origin：调用点拿不到 req 时按 res.req 的 Origin 回显；不在白名单仍回退；没有 allow-origin 头就不碰', () => {
  const req = { headers: { origin: 'https://alt.example' } };
  const a = fakeRes(req);
  sendJson(a, 200, {}, corsHeaders());
  assert.equal(a.headers['access-control-allow-origin'], 'https://alt.example');
  const b = fakeRes({ headers: { origin: 'https://evil.example' } });
  sendJson(b, 200, {}, corsHeaders());
  assert.equal(b.headers['access-control-allow-origin'], 'https://app.example');
  const c = fakeRes(req);
  sendJson(c, 200, {});
  assert.equal('access-control-allow-origin' in c.headers, false);
  const d = fakeRes(req);
  sendText(d, 200, 'x', corsHeaders());
  assert.equal(d.headers['access-control-allow-origin'], 'https://alt.example');
});

test('sendText：text/plain 与原文', () => {
  const res = fakeRes();
  sendText(res, 404, 'not here');
  assert.equal(res.status, 404);
  assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(res.body, 'not here');
  assert.equal(res.writableEnded, true);
});

test('sendInternalError：500 internal_error + error_id；e.message 绝不外泄；详情只进 console.error（带 scope 与同一个 error_id）', (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const res = fakeRes();
  sendInternalError(res, new Error('SECRET /etc/path leaked'), 'tasks');
  assert.equal(res.status, 500);
  const body = json(res);
  assert.equal(body.error, 'internal_error');
  assert.equal(typeof body.error_id, 'string');
  assert.ok(body.error_id.length >= 8);
  assert.equal(res.body.includes('SECRET'), false);
  assert.equal(res.headers['access-control-allow-origin'], 'https://app.example');
  assert.equal(logged.mock.callCount(), 1);
  const line = logged.mock.calls[0].arguments.join(' ');
  assert.ok(line.startsWith(`[tasks] internal error ${body.error_id}: `), line);
  assert.ok(line.includes('SECRET'), '日志里要有详情（排障用），响应里没有');
  const plain = fakeRes();
  sendInternalError(plain, 'a string, not an Error');
  assert.equal(plain.status, 500);
});

test('vault 门面没登记（起动早期）：code=vault_locked 的错误按普通 500 处理，出口不抛', (t) => {
  // 本文件是一个新进程，到这里还没有人 registerVaultPort——正是起动早期的形态。
  t.mock.method(console, 'error', () => {});
  const res = fakeRes();
  sendInternalError(res, lockedError('strict'));
  assert.equal(res.status, 500);
  assert.equal(json(res).error, 'internal_error');
});

test('登记 off 门面之后：同一个错误走 423 vault_locked，tier 透传，按路由计数；别的错误仍 500', async (t) => {
  await useOffVaultPort();
  const res = fakeRes({ method: 'GET', url: '/v1/memory/items?x=1', headers: {} });
  sendInternalError(res, lockedError('strict'));
  assert.equal(res.status, 423);
  assert.deepEqual(json(res), { error: 'vault_locked', tier: 'strict' });
  assert.equal(Metrics.getCounter('vault_locked_read_denied_total{route="GET /v1/memory/items"}'), 1);
  t.mock.method(console, 'error', () => {});
  const plain = fakeRes();
  sendInternalError(plain, new Error('other'));
  assert.equal(plain.status, 500);
  const notLocked = fakeRes();
  sendInternalError(notLocked, Object.assign(new Error('x'), { code: 'vault_open_failed' }));
  assert.equal(notLocked.status, 500, '密文打不开不是「先解锁」，是故障');
});

test('门面的判别函数自己抛：按「不是锁着的错误」兜住——错误出口不能再炸', async (t) => {
  const off = await createOffVaultPort();
  registerVaultPort({ ...off, unlock: { ...off.unlock, isVaultLockedError: () => { throw new Error('boom'); } } }, { by: 'test' });
  t.mock.method(console, 'error', () => {});
  const res = fakeRes();
  assert.doesNotThrow(() => sendInternalError(res, lockedError()));
  assert.equal(res.status, 500);
  await useOffVaultPort();   // 还原给后面的测试
});

test('sendVaultLocked：423 + tier（缺省 null）；没有 req 也不炸', () => {
  const res = fakeRes();
  sendVaultLocked(res, new Error('x'));
  assert.equal(res.status, 423);
  assert.deepEqual(json(res), { error: 'vault_locked', tier: null });
  assert.equal(res.headers['access-control-allow-origin'], 'https://app.example');
});

test('sseHeaders：no-transform（中间层不许 gzip 这条流）+ no-cache、event-stream、x-accel-buffering no、keep-alive，带 CORS 回显', () => {
  const h = sseHeaders({ headers: { origin: 'https://alt.example' } });
  const cc = String(h['cache-control']);
  assert.ok(cc.includes('no-transform'), cc);
  assert.ok(cc.includes('no-cache'), cc);
  assert.match(h['content-type'], /^text\/event-stream/);
  assert.equal(h['x-accel-buffering'], 'no');
  assert.equal(h.connection, 'keep-alive');
  assert.equal(h['access-control-allow-origin'], 'https://alt.example');
  assert.equal(h['access-control-allow-credentials'], 'true');
});
