// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 路由注册表（§2.4：各模块 routes.mjs 的 createRoutes(ctx) 登记进来）。纯机制：登记、匹配、参数解析、重名即抛。
 * 老家：旧树靠 test/http/server-smoke.test.mjs 从外面钉不变量，表本身从来没有单测；这里补上。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../../http/router.mjs';

const h = () => {};
const AUTHS = ['user', 'public', 'internal', 'pat', 'call', 'call-agent', 'talk', 'talk-inbound'];

test('精确路由：登记、按 METHOD + path 命中；方法大小写不敏感；缺省 auth=user；尾斜杠不等价', () => {
  const r = createRouter();
  const route = r.add({ method: 'get', path: '/v1/twin/status', handler: h });
  assert.equal(route.method, 'GET');
  assert.equal(route.auth, 'user');
  assert.equal(route.handler, h);
  assert.deepEqual(r.match('GET', '/v1/twin/status'), { route, params: {} });
  assert.deepEqual(r.match('get', '/v1/twin/status'), { route, params: {} });
  assert.equal(r.match('POST', '/v1/twin/status'), null);
  assert.equal(r.match('GET', '/v1/twin/status/'), null);
  assert.equal(r.match('GET', '/v1/twin'), null);
});

test('参数化路由：段数 + 字面段全等才命中；参数段 decodeURIComponent，解不开保留原串', () => {
  const r = createRouter();
  const dev = r.add({ method: 'DELETE', path: '/v1/push/devices/:deviceId', handler: h });
  r.add({ method: 'GET', path: '/v1/tasks/:id/items/:itemId', handler: h });
  // 参数化命中回的是登记表内部那条记录（多一个 segs 字段，与 add 回的不是同一个对象）：比 method / path / auth / handler
  const hit = r.match('DELETE', '/v1/push/devices/d1');
  assert.deepEqual(hit.params, { deviceId: 'd1' });
  assert.equal(hit.route.path, dev.path);
  assert.equal(hit.route.method, 'DELETE');
  assert.equal(hit.route.auth, 'user');
  assert.equal(hit.route.handler, h);
  assert.deepEqual(hit.route.segs, ['', 'v1', 'push', 'devices', ':deviceId']);
  assert.deepEqual(r.match('DELETE', '/v1/push/devices/abc%2F1').params, { deviceId: 'abc/1' });
  assert.deepEqual(r.match('GET', '/v1/tasks/t1/items/i%E4%B8%AD').params, { id: 't1', itemId: 'i中' });
  assert.deepEqual(r.match('DELETE', '/v1/push/devices/%E0%A4%A').params, { deviceId: '%E0%A4%A' });
  assert.equal(r.match('DELETE', '/v1/push/devices'), null, '少一段');
  assert.equal(r.match('DELETE', '/v1/push/devices/a/b'), null, '多一段');
  assert.equal(r.match('DELETE', '/v1/push/tokens/a'), null, '字面段不等');
  assert.equal(r.match('GET', '/v1/push/devices/a'), null, '方法不等');
  assert.equal(r.match('GET', '/v1/tasks/t1/items'), null);
});

test('精确表优先于参数化（与登记顺序无关）；多条参数化都配得上时按登记序取先登记的', () => {
  const r = createRouter();
  const byId = r.add({ method: 'GET', path: '/v1/users/:id', handler: h });
  const me = r.add({ method: 'GET', path: '/v1/users/me', handler: h });   // 后登记的精确路由也先命中
  assert.equal(r.match('GET', '/v1/users/me').route, me, '精确命中回的就是 add 回的那个对象');
  assert.deepEqual(r.match('GET', '/v1/users/me').params, {});
  assert.equal(r.match('GET', '/v1/users/u1').route.path, byId.path);
  assert.deepEqual(r.match('GET', '/v1/users/u1').params, { id: 'u1' });
  const first = r.add({ method: 'GET', path: '/v1/a/:x', handler: h });
  const second = r.add({ method: 'GET', path: '/v1/:y/b', handler: h });
  assert.equal(r.match('GET', '/v1/a/b').route.path, first.path);
  assert.deepEqual(r.match('GET', '/v1/a/b').params, { x: 'b' });
  assert.equal(r.match('GET', '/v1/c/b').route.path, second.path);
  assert.deepEqual(r.match('GET', '/v1/c/b').params, { y: 'c' });
});

test('重名即抛：精确对精确、参数化对参数化（同一字面串），方法归一成大写后比；方法不同不算重名', () => {
  const r = createRouter();
  r.add({ method: 'GET', path: '/v1/a', handler: h });
  assert.throws(() => r.add({ method: 'get', path: '/v1/a', handler: h }), /\[router\] duplicate route: GET \/v1\/a$/);
  r.add({ method: 'GET', path: '/v1/b/:id', handler: h });
  assert.throws(() => r.add({ method: 'GET', path: '/v1/b/:id', handler: h }), /duplicate route: GET \/v1\/b\/:id$/);
  r.add({ method: 'POST', path: '/v1/a', handler: h });
  assert.equal(r.list().length, 3);
});

test('定义校验在登记期就炸：方法 / 以 / 开头的路径 / handler 函数缺一不可', () => {
  const r = createRouter();
  assert.throws(() => r.add({ path: '/v1/a', handler: h }), /\[router\] invalid route definition/);
  assert.throws(() => r.add({ method: 'GET', path: 'v1/a', handler: h }), /invalid route definition/);
  assert.throws(() => r.add({ method: 'GET', handler: h }), /invalid route definition/);
  assert.throws(() => r.add({ method: 'GET', path: '/v1/a' }), /invalid route definition/);
  assert.throws(() => r.add({ method: 'GET', path: '/v1/a', handler: 'nope' }), /invalid route definition/);
  assert.throws(() => r.add(null), /invalid route definition/);
  assert.deepEqual(r.list(), [], '炸了的一条不入表');
});

test('auth 只认白名单；pat 必须带 scope，且只有 pat 带 scope', () => {
  const r = createRouter();
  assert.throws(
    () => r.add({ method: 'GET', path: '/v1/x', auth: 'admin', handler: h }),
    /auth must be one of user \| public \| internal \| pat \| call \| call-agent \| talk \| talk-inbound/,
  );
  assert.throws(() => r.add({ method: 'GET', path: '/v1/x', auth: 'pat', handler: h }), /auth 'pat' requires a scope string/);
  assert.throws(() => r.add({ method: 'GET', path: '/v1/x', auth: 'pat', scope: '', handler: h }), /requires a scope string/);
  const pat = r.add({ method: 'GET', path: '/v1/pat', auth: 'pat', scope: 'memory:read', handler: h });
  assert.equal(pat.scope, 'memory:read');
  const pub = r.add({ method: 'GET', path: '/public/x', auth: 'public', scope: 'ignored', handler: h });
  assert.equal(Object.hasOwn(pub, 'scope'), false);
  AUTHS.forEach((auth, i) => {
    const route = r.add({ method: 'POST', path: `/v1/auth-${i}`, auth, handler: h, ...(auth === 'pat' ? { scope: 's' } : {}) });
    assert.equal(route.auth, auth);
  });
});

test('addAll 整批登记（半路重名也抛，已登记的不回滚）；list 只给 method / path / auth，按登记序', () => {
  const r = createRouter();
  r.addAll([{ method: 'GET', path: '/v1/a', auth: 'public', handler: h }, { method: 'POST', path: '/v1/b/:id', handler: h }]);
  assert.deepEqual(r.list(), [
    { method: 'GET', path: '/v1/a', auth: 'public' },
    { method: 'POST', path: '/v1/b/:id', auth: 'user' },
  ]);
  assert.throws(() => r.addAll([{ method: 'GET', path: '/v1/c', handler: h }, { method: 'GET', path: '/v1/c', handler: h }]), /duplicate/);
  assert.equal(r.list().length, 3);
  for (const row of r.list()) assert.equal('handler' in row, false);
});

test('机制而非业务：空表不认识任何路径', () => {
  const r = createRouter();
  assert.equal(r.match('GET', '/v1/anything'), null);
  assert.equal(r.match('GET', '/'), null);
  assert.deepEqual(r.list(), []);
});
