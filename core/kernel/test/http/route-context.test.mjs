// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * RouteContext：域路由模块与组合根之间的唯一契约。缺键在装配期就炸（搬迁最常见的失效形态是「某个 helper 悄悄变成
 * undefined、请求时才 500」）。它是纯机制：文件里没有一条 import。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRouteContext, ROUTE_CONTEXT_REQUIRED_KEYS } from '../../http/route-context.mjs';

const deps = () => ({
  store: { tag: 'store' },
  billing: { tag: 'billing' },
  sendJson() {},
  sendText() {},
  corsHeaders() { return {}; },
  readJsonBody: async () => ({}),
  sendInternalError() {},
  agents: { loadCareAgent: async () => ({}) },
});

test('必需键齐全 → 冻结的 ctx；可选键原样带过（不深拷贝）；装配后不能偷换', () => {
  const d = { ...deps(), MemoryFileService: { x: 1 }, issueSession: () => 's' };
  const ctx = createRouteContext(d);
  assert.ok(Object.isFrozen(ctx));
  assert.equal(ctx.store, d.store);
  assert.equal(ctx.MemoryFileService, d.MemoryFileService);
  assert.equal(ctx.issueSession, d.issueSession);
  assert.throws(() => { ctx.sendJson = () => {}; }, TypeError);
  assert.equal(ctx.sendJson, d.sendJson);
});

test('缺键在装配期就炸，并点名全部缺的键（undefined 与 null 都算缺）', () => {
  const d = deps(); delete d.store; d.agents = null;
  assert.throws(() => createRouteContext(d), /\[route-context\] missing required deps: store, agents/);
  assert.throws(() => createRouteContext(undefined), /missing required deps: store, billing, sendJson, sendText, corsHeaders, readJsonBody, sendInternalError, agents/);
  assert.throws(() => createRouteContext({}), /missing required deps/);
  for (const k of ROUTE_CONTEXT_REQUIRED_KEYS) {
    const one = deps(); delete one[k];
    assert.throws(() => createRouteContext(one), new RegExp(`missing required deps: ${k} `), k);
  }
});

test('函数键不是函数 → 抛，点名是哪一个', () => {
  for (const k of ['sendJson', 'sendText', 'corsHeaders', 'readJsonBody', 'sendInternalError']) {
    const d = deps(); d[k] = { not: 'fn' };
    assert.throws(() => createRouteContext(d), new RegExp(`\\[route-context\\] ${k} must be a function`));
  }
});

test('agents.loadCareAgent 必须是函数（组合根注入的 agent 加载器；域模块不得深路径 import agent）', () => {
  const a = deps(); a.agents = {};
  assert.throws(() => createRouteContext(a), /agents\.loadCareAgent must be a function/);
  const b = deps(); b.agents = { loadCareAgent: 'x' };
  assert.throws(() => createRouteContext(b), /agents\.loadCareAgent must be a function/);
});

test('ROUTE_CONTEXT_REQUIRED_KEYS：冻结、与校验用的一致', () => {
  assert.ok(Object.isFrozen(ROUTE_CONTEXT_REQUIRED_KEYS));
  assert.deepEqual([...ROUTE_CONTEXT_REQUIRED_KEYS], ['store', 'billing', 'sendJson', 'sendText', 'corsHeaders', 'readJsonBody', 'sendInternalError', 'agents']);
});

test('纯机制：route-context.mjs 不 import 任何东西（业务服务只能由组合根装进 ctx）', () => {
  const src = fs.readFileSync(new URL('../../http/route-context.mjs', import.meta.url), 'utf8');
  assert.equal(/^\s*import\s/m.test(src), false, 'route-context.mjs 里出现了 import');
  assert.equal(/\brequire\(/.test(src), false);
});
