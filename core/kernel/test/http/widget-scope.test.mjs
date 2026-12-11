// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * widget token 的路由围栏：方法 + 路径判据。老家：test/widget-snapshot.test.mjs「widget token 围栏」那条。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { widgetTokenAllows, WIDGET_TOKEN_ROUTES } from '../../http/widget-scope.mjs';

test('只放快照 / 打勾 / 记一笔 / 续期；方法与路径都要对', () => {
  assert.equal(widgetTokenAllows({ method: 'GET', url: '/v1/widgets/snapshot?lang=zh' }), true);
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/v1/tasks/abc/checkin' }), true);
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/v1/records' }), true);
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/v1/auth/renew' }), true);

  assert.equal(widgetTokenAllows({ method: 'GET', url: '/v1/memory/episodes' }), false);
  assert.equal(widgetTokenAllows({ method: 'GET', url: '/v1/conversations' }), false);
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/v1/chat/stream' }), false);
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/v1/auth/widget-token' }), false, '签新 token 不在面上');
  assert.equal(widgetTokenAllows({ method: 'DELETE', url: '/v1/tasks/abc' }), false);
  assert.equal(widgetTokenAllows({ method: 'GET', url: '/v1/records' }), false, '同路径不同方法');
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/v1/widgets/snapshot' }), false);
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/v1/tasks/abc/checkin/extra' }), false);
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/v1/tasks//checkin' }), false, '空 id 段');
});

test('/api 前缀（反代原样带进来）两种都认；query 不影响；方法大小写归一；缺省 GET；坏 URL / 没 req → false', () => {
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/api/v1/tasks/abc/checkin' }), true);
  assert.equal(widgetTokenAllows({ method: 'GET', url: '/api/v1/widgets/snapshot' }), true);
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/apix/v1/records' }), false);
  assert.equal(widgetTokenAllows({ method: 'POST', url: '/api/api/v1/records' }), false, '只剥一层');
  assert.equal(widgetTokenAllows({ method: 'post', url: '/v1/records' }), true);
  assert.equal(widgetTokenAllows({ url: '/v1/widgets/snapshot' }), true);
  assert.equal(widgetTokenAllows({ method: 'GET', url: 'http://[bad' }), false);
  assert.equal(widgetTokenAllows(undefined), false);
  assert.equal(widgetTokenAllows({}), false);
});

test('WIDGET_TOKEN_ROUTES：冻结、四条、每条 [METHOD, RegExp]（加一条要过这里和 server-smoke 的逐条登记）', () => {
  assert.ok(Object.isFrozen(WIDGET_TOKEN_ROUTES));
  assert.equal(WIDGET_TOKEN_ROUTES.length, 4);
  for (const [m, re] of WIDGET_TOKEN_ROUTES) {
    assert.match(m, /^[A-Z]+$/);
    assert.ok(re instanceof RegExp);
    assert.ok(re.source.startsWith('^') && re.source.endsWith('$'), '整串匹配，前后都钉死');
  }
});
