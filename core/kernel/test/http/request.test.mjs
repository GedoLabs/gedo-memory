// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 请求侧小工具：clientIp（XFF 首段）与 clientKind（验过的 claim 优先、头只在 claim 没说话时才认；只用于口径不用于鉴权）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { clientIp, clientKind } from '../../http/request.mjs';

test('clientIp：取 X-Forwarded-For 首段（去空白）；没有就 socket.remoteAddress；都没有 → unknown', () => {
  assert.equal(clientIp({ headers: { 'x-forwarded-for': ' 203.0.113.9 , 10.0.0.1' } }), '203.0.113.9');
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '10.0.0.1' } }), '203.0.113.9');
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '::1' } }), '::1');
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '' }, socket: { remoteAddress: '1.2.3.4' } }), '1.2.3.4');
  assert.equal(clientIp({ headers: {} }), 'unknown');
});

test('clientKind：验过的 claim 优先；头只在 claim 没说话时才认（大小写与空白容忍）；白名单之外 → null', () => {
  assert.equal(clientKind({ authClaim: { c: 'watch' }, headers: { 'x-gedo-client': 'mobile' } }), 'watch');
  assert.equal(clientKind({ authClaim: { c: 'tv' }, headers: { 'x-gedo-client': 'mobile' } }), 'mobile');
  assert.equal(clientKind({ authClaim: { c: 'desktop' } }), 'desktop');
  assert.equal(clientKind({ headers: { 'x-gedo-client': ' Watch ' } }), 'watch');
  assert.equal(clientKind({ headers: { 'x-gedo-client': 'web' } }), 'web');
  assert.equal(clientKind({ headers: { 'x-gedo-client': 'toaster' } }), null);
  assert.equal(clientKind({ headers: {} }), null);
  assert.equal(clientKind(), null);
});
