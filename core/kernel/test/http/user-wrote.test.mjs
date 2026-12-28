// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 一个人的写请求成了以后，总线上说一声（../../http/user-wrote.mjs）。两个分发器真的调了它、后端的 waiting-prod。*/
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { on } from '../../events/live-bus.mjs';
import { announceWrite } from '../../http/user-wrote.mjs';

const heard = [];
let off;
beforeEach(() => { heard.length = 0; off = on('kernel.user_wrote', (p) => heard.push(p)); });
afterEach(() => off());

/** 一次请求走完：状态码、怎么收的场（finish 写完了，后面还会跟一个 close；只有 close 是半路断了）。 */
function request(what, { status = 200, ends = ['finish', 'close'] } = {}) {
  const res = Object.assign(new EventEmitter(), { statusCode: 200 });
  announceWrite(res, { userId: 'u1', method: 'POST', route: '/v1/tasks/:taskId/checkin', params: { taskId: 't1' }, ...what });
  assert.deepEqual(heard, [], '还没写完就不说');
  res.statusCode = status;
  for (const e of ends) res.emit(e);
  return heard.splice(0);
}

describe('announceWrite', () => {
  it('写完说一声：是谁、哪条路由、地址里的编号；一次请求只说一声', () => {
    assert.deepEqual(request({}), [{ user_id: 'u1', method: 'POST', route: '/v1/tasks/:taskId/checkin', ids: ['t1'], status: 200 }]);
    assert.deepEqual(request({ route: '/v1/goals', params: {} })[0].ids, []);
    assert.deepEqual(request({ route: '/v1/goals', params: undefined })[0].ids, []);
    for (const method of ['PUT', 'PATCH', 'DELETE']) assert.equal(request({ method }).length, 1, method);
  });

  it('没成的、半路断了的也说，带着状态码（断了的是 0）；读请求、没登录的不说', () => {
    for (const status of [400, 402, 404, 500]) assert.deepEqual(request({}, { status }).map((p) => p.status), [status]);
    assert.deepEqual(request({}, { ends: ['close'] }).map((p) => p.status), [0]);
    for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.deepEqual(request({ method }), [], method);
    assert.deepEqual(request({ userId: null }), []);
  });

  it('测试里那种没有事件的假响应：不抛', () => {
    assert.doesNotThrow(() => announceWrite({}, { userId: 'u1', method: 'POST', route: '/v1/goals' }));
  });
});
