// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * contract/signup-ip.mjs：批量注册识别。
 * 注册路由（限速）、运营台功能可用性表（告警）、用户列表（按注册 IP 聚合 / 筛）读的是这同一页规则。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SIGNUP_IP_ALERT_AT, SIGNUP_IP_LIMIT_DEFAULT, SIGNUP_IP_WINDOW_MS,
  isUncountedIp, recentSignupsFrom, signupGroups, signupIpBlocked, signupIpByUser, signupIpLimitOf,
} from '../../contract/signup-ip.mjs';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const ev = (ip, hoursAgo, user_id, type = 'signup') => ({ type, ip, user_id, created_at: new Date(NOW - hoursAgo * 3600e3).toISOString() });

test('门槛：24 小时、满 5 个限速、≥ 3 个告警', () => {
  assert.equal(SIGNUP_IP_WINDOW_MS, 24 * 3600e3);
  assert.equal(SIGNUP_IP_LIMIT_DEFAULT, 5);
  assert.equal(SIGNUP_IP_ALERT_AT, 3);
});

test('SIGNUP_IP_DAILY_LIMIT：没设、空串、写坏 → 5；0 → 不限；小数取整', () => {
  assert.equal(signupIpLimitOf({}), 5);
  assert.equal(signupIpLimitOf(undefined), 5);
  assert.equal(signupIpLimitOf({ SIGNUP_IP_DAILY_LIMIT: ' ' }), 5);
  assert.equal(signupIpLimitOf({ SIGNUP_IP_DAILY_LIMIT: 'abc' }), 5);
  assert.equal(signupIpLimitOf({ SIGNUP_IP_DAILY_LIMIT: '-1' }), 5);
  assert.equal(signupIpLimitOf({ SIGNUP_IP_DAILY_LIMIT: '0' }), 0);
  assert.equal(signupIpLimitOf({ SIGNUP_IP_DAILY_LIMIT: '8.9' }), 8);
});

test('回环与认不出的来源不计不拦', () => {
  for (const ip of ['', null, undefined, 'unknown', '::1', '127.0.0.1', '127.8.8.8', '::ffff:127.0.0.1', ' UNKNOWN ']) assert.equal(isUncountedIp(ip), true, String(ip));
  for (const ip of ['203.0.113.7', '::ffff:203.0.113.7', '2001:db8::1', '10.0.0.1']) assert.equal(isUncountedIp(ip), false, ip);
});

test('数窗口内这个 IP 的注册：窗口外、别的事件类型、别的 IP 不算', () => {
  const events = [ev('203.0.113.7', 1, 'a'), ev('203.0.113.7', 23, 'b'), ev('203.0.113.7', 25, 'c'), ev('203.0.113.7', 1, 'a', 'login'), ev('198.51.100.2', 1, 'd')];
  assert.equal(recentSignupsFrom(events, '203.0.113.7', { now: NOW }), 2);
  assert.equal(recentSignupsFrom(events, '203.0.113.7', { now: NOW, windowMs: 48 * 3600e3 }), 3);
  assert.equal(recentSignupsFrom(events, '127.0.0.1', { now: NOW }), 0);
});

test('限速：满 limit 个之后再注册才拦；limit 0 或回环不拦', () => {
  const four = [1, 2, 3, 4].map((h) => ev('203.0.113.7', h, `u${h}`));
  const five = [...four, ev('203.0.113.7', 5, 'u5')];
  assert.equal(signupIpBlocked(four, '203.0.113.7', { now: NOW }), false);
  assert.equal(signupIpBlocked(five, '203.0.113.7', { now: NOW }), true);
  assert.equal(signupIpBlocked(five, '203.0.113.7', { now: NOW, limit: 0 }), false);
  assert.equal(signupIpBlocked(five, '198.51.100.2', { now: NOW }), false);
  const loop = [1, 2, 3, 4, 5, 6].map((h) => ev('127.0.0.1', h, `l${h}`));
  assert.equal(signupIpBlocked(loop, '127.0.0.1', { now: NOW }), false);
});

test('按 IP 聚合：≥ min 个的组，多的在前；同一个号两条只算一次账号；不限时间窗用 null', () => {
  const events = [
    ev('203.0.113.7', 1, 'a'), ev('203.0.113.7', 2, 'b'), ev('203.0.113.7', 3, 'c'),
    ev('198.51.100.2', 1, 'd'), ev('198.51.100.2', 2, 'd'),
    ev('192.0.2.9', 30, 'e'), ev('192.0.2.9', 31, 'f'),
    ev('127.0.0.1', 1, 'x'), ev('127.0.0.1', 1, 'y'),
    ev('203.0.113.99', 1, 'z'),
  ];
  const g = signupGroups(events, { now: NOW });
  assert.deepEqual(g.map((x) => [x.ip, x.n, x.user_ids]), [['203.0.113.7', 3, ['a', 'b', 'c']], ['198.51.100.2', 2, ['d']]]);
  assert.equal(g[0].first_at, events[2].created_at);
  assert.equal(g[0].last_at, events[0].created_at);
  assert.deepEqual(signupGroups(events, { now: NOW, min: SIGNUP_IP_ALERT_AT }).map((x) => x.ip), ['203.0.113.7']);
  assert.deepEqual(signupGroups(events, { now: NOW, windowMs: null }).map((x) => x.ip), ['203.0.113.7', '198.51.100.2', '192.0.2.9']);
});

test('每个号的注册 IP：最早那条 signup；回环的、没 user_id 的跳过', () => {
  const m = signupIpByUser([
    ev('198.51.100.2', 1, 'a'), ev('203.0.113.7', 5, 'a'),
    ev('127.0.0.1', 9, 'b'), ev('192.0.2.9', 2, 'b'),
    ev('192.0.2.1', 1, null), ev('192.0.2.2', 1, 'c', 'login'),
  ]);
  assert.deepEqual([...m.entries()].sort(), [['a', '203.0.113.7'], ['b', '192.0.2.9']]);
});
