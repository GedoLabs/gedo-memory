// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/ban.mjs 与它在守卫、会话签发、登录收尾里的接线。
 * store 用假的；每个入口一条：封着 → 403 account_banned、限期过了 → 放行、没封 → 照旧。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOffVaultPort, registerVaultPort } from '../../contract/vault-port.mjs';
import { hashPatToken, signJwt } from '../../identity/crypto.mjs';
import {
  AccountBannedError, BAN_REASONS, assertNotBanned, banPublicView, banRecord, bannedBody, canonicalEmail,
  findBannedByEmail, isAccountBannedError, isBanned,
} from '../../identity/ban.mjs';
import * as publicFace from '../../identity/index.mjs';
import { bearerReq, fakeRes, importIdentity } from './_support.mjs';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86400_000;

test('isBanned：没封 / 永久 / 限期未到 / 限期已过 / until 写坏按封着', () => {
  assert.equal(isBanned(null, NOW), false);
  assert.equal(isBanned({ id: 'u' }, NOW), false);
  assert.equal(isBanned({ banned_at: iso(NOW - DAY), ban_until: null }, NOW), true);
  assert.equal(isBanned({ banned_at: iso(NOW - DAY), ban_until: iso(NOW + DAY) }, NOW), true);
  assert.equal(isBanned({ banned_at: iso(NOW - 8 * DAY), ban_until: iso(NOW - 1) }, NOW), false);
  assert.equal(isBanned({ banned_at: iso(NOW - DAY), ban_until: 'not-a-date' }, NOW), true);
});

test('banPublicView / bannedBody 带恢复时间与原因类别（12-04），不带说明、谁封的', () => {
  const u = { id: 'u', banned_at: iso(NOW), ban_until: iso(NOW + 7 * DAY), ban_reason: 'spam', ban_note: '内部说明', banned_by: { id: 'a1', username: 'op' } };
  assert.deepEqual(banPublicView(u), { until: iso(NOW + 7 * DAY), reason: 'spam' });
  assert.deepEqual(bannedBody(u), { error: 'account_banned', ban: { until: iso(NOW + 7 * DAY), reason: 'spam' } });
  assert.deepEqual(bannedBody({ banned_at: iso(NOW) }), { error: 'account_banned', ban: { until: null, reason: null } });
  // 行上的原因认不出（旧数据、手改）按 other，不把原样的字串带出去
  assert.deepEqual(banPublicView({ banned_at: iso(NOW), ban_reason: 'ssrf probing 59 connectors' }), { until: null, reason: 'other' });
  for (const leak of ['内部说明', 'op', 'a1']) assert.ok(!JSON.stringify(bannedBody(u)).includes(leak), leak);
});

test('banRecord：没封过 null；封着 / 已到期两种都给全字段', () => {
  assert.equal(banRecord({ id: 'u' }, NOW), null);
  const u = { banned_at: iso(NOW - DAY), ban_until: iso(NOW - 1), ban_reason: 'fraud', ban_note: 'n', banned_by: { id: 'a', username: 'op' }, ban_notified: true, ban_appeal_after: iso(NOW + DAY), ban_renewal: 'stopped' };
  assert.deepEqual(banRecord(u, NOW), {
    active: false, expired: true, banned_at: u.banned_at, until: u.ban_until, reason: 'fraud', note: 'n',
    by: { id: 'a', username: 'op' }, notified: true, appeal_closed: false, appeal_after: u.ban_appeal_after, renewal: 'stopped',
  });
  assert.equal(banRecord({ banned_at: iso(NOW) }, NOW).active, true);
  assert.deepEqual([...BAN_REASONS], ['security_abuse', 'spam', 'fraud', 'harmful_content', 'other']);
});

test('canonicalEmail：小写去空格、去 +后缀、gmail 去点并认 googlemail、结尾点；认不出的原样', () => {
  assert.equal(canonicalEmail('  Foo.Bar+x@Gmail.com '), 'foobar@gmail.com');
  assert.equal(canonicalEmail('f.o.o@googlemail.com'), 'foo@gmail.com');
  assert.equal(canonicalEmail('a.b+tag@example.com'), 'a.b@example.com');
  assert.equal(canonicalEmail('x@euploading.com.'), 'x@euploading.com');
  assert.equal(canonicalEmail('+only@example.com'), '+only@example.com', '+ 在开头不截（截完是空的本地部分）');
  assert.equal(canonicalEmail('no-at-sign'), 'no-at-sign');
  assert.equal(canonicalEmail(null), '');
});

test('findBannedByEmail：规范化后相同且此刻封着才算；已到期的不算', () => {
  const users = [
    { id: 'a', email: 'foobar@gmail.com', banned_at: iso(NOW - DAY), ban_until: null },
    { id: 'b', email: 'old@example.com', banned_at: iso(NOW - 9 * DAY), ban_until: iso(NOW - DAY) },
    { id: 'c', email: 'ok@example.com' },
  ];
  assert.equal(findBannedByEmail(users, 'Foo.Bar+new@googlemail.com', NOW)?.id, 'a');
  assert.equal(findBannedByEmail(users, 'old@example.com', NOW), null);
  assert.equal(findBannedByEmail(users, 'ok@example.com', NOW), null);
  assert.equal(findBannedByEmail(users, '', NOW), null);
});

test('AccountBannedError：码与状态；assertNotBanned 只在封着时抛', () => {
  const e = new AccountBannedError({ banned_at: iso(NOW), ban_until: null, ban_reason: 'fraud' });
  assert.equal(e.code, 'account_banned');
  assert.equal(e.status, 403);
  assert.deepEqual(e.ban, { until: null, reason: 'fraud' });
  assert.ok(isAccountBannedError(e));
  assert.ok(!isAccountBannedError(new Error('account_banned')));
  assert.doesNotThrow(() => assertNotBanned({ id: 'u' }));
  assert.throws(() => assertNotBanned({ banned_at: iso(Date.now()) }), AccountBannedError);
});

test('identity 公开面转出同一份', () => {
  for (const k of ['isBanned', 'bannedBody', 'banRecord', 'canonicalEmail', 'findBannedByEmail', 'AccountBannedError', 'isAccountBannedError', 'assertNotBanned', 'BAN_REASONS', 'BAN_DURATION_DAYS', 'BAN_NOTE_MAX', 'BAN_APPEAL_COOLDOWN_DAYS', 'banPublicView']) {
    assert.ok(publicFace[k] !== undefined, k);
  }
  assert.equal(publicFace.isBanned, isBanned);
});

// ── 守卫 ──
const loadedAuth = await importIdentity('auth.mjs');
if (loadedAuth.blocked) {
  test('auth.mjs 封禁接线（被兄弟车道挡住，skip）', (t) => { t.skip(`blocked: ${loadedAuth.blocked}`); });
} else {
  const { createAuthGuards } = loadedAuth.mod;
  const SECRET = 'ban-test-secret';
  const off = await createOffVaultPort();
  registerVaultPort(off, { by: 'test' });

  const banned = { id: 'ub', email: 'b@x.co', token_version: 1, banned_at: iso(Date.now() - DAY), ban_until: null };
  const expired = { id: 'ue', email: 'e@x.co', token_version: 0, banned_at: iso(Date.now() - 9 * DAY), ban_until: iso(Date.now() - DAY) };
  const temp = { id: 'ut', email: 't@x.co', token_version: 0, banned_at: iso(Date.now()), ban_until: iso(Date.now() + 7 * DAY) };
  const users = [banned, expired, temp];
  const pats = [{ id: 'p1', user_id: 'ub', token_hash: hashPatToken('gedo_pat_banned'), scopes: ['sources.write'] }];
  const store = {
    getUserById: (id) => users.find((u) => u.id === id) || null,
    getAuthSession: () => null, touchAuthSession() {},
    getPatByHash: (h) => pats.find((p) => p.token_hash === h) || null, touchPat() {},
  };
  const g = createAuthGuards({ store, jwtSecret: SECRET, touchUser() {} });

  test('requireUser：封着 → 403 account_banned（排在 token_version 之前：旧 v 的令牌也拿到封禁码）', () => {
    const res = fakeRes();
    assert.equal(g.requireUser(bearerReq(signJwt({ sub: 'ub', v: 0 }, SECRET)), res), null);
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { error: 'account_banned', ban: { until: null, reason: null } });
  });

  test('requireUser：限期封着带恢复时间；限期过了照常放行', () => {
    const res = fakeRes();
    assert.equal(g.requireUser(bearerReq(signJwt({ sub: 'ut', v: 0 }, SECRET)), res), null);
    assert.equal(res.status, 403);
    assert.equal(res.body.ban.until, temp.ban_until);
    const ok = fakeRes();
    assert.equal(g.requireUser(bearerReq(signJwt({ sub: 'ue', v: 0 }, SECRET)), ok)?.id, 'ue');
    assert.equal(ok.status, 0);
  });

  test('requireUserOrPatScope：PAT 不带 token_version，被封照样 403', () => {
    const res = fakeRes();
    assert.equal(g.requireUserOrPatScope(bearerReq('gedo_pat_banned'), res, 'sources.write'), null);
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'account_banned');
  });

  test('optionalUserId：被封的主人当没登录', () => {
    assert.equal(g.optionalUserId(bearerReq(signJwt({ sub: 'ub', v: 1 }, SECRET))), null);
    assert.equal(g.optionalUserId(bearerReq(signJwt({ sub: 'ue', v: 0 }, SECRET))), 'ue');
  });
}

// ── 会话签发与登录收尾 ──
const loadedSession = await importIdentity('session.mjs');
if (loadedSession.blocked) {
  test('session.mjs 封禁接线（被兄弟车道挡住，skip）', (t) => { t.skip(`blocked: ${loadedSession.blocked}`); });
} else {
  const { createSessionHelpers } = loadedSession.mod;
  const users = [];
  const sessions = [];
  const store = {
    getUserById: (id) => users.find((u) => u.id === id) || null,
    createAuthSession(row) { const r = { id: `s${sessions.length + 1}`, ...row }; sessions.push(r); return r; },
    findAuthSessionByHash: () => null, addSecurityEvent() {}, listSecurityEvents: () => ({ items: [] }),
    getTotpFactor: () => null, listAuthFactors: () => [], findTrustedDevice: () => null,
  };
  const h = createSessionHelpers({ store, jwtSecret: 'ban-session-secret', inviteRequired: () => false, INVITE_CODES: [] });
  users.push({ id: 'ok', email: 'ok@x.co', token_version: 0 }, { id: 'bad', email: 'bad@x.co', token_version: 0, banned_at: iso(Date.now()), ban_until: null });

  test('issueSession / startSession：封着抛 AccountBannedError，且不建会话行；按库里那行判（传投影也拦）', () => {
    assert.ok(h.issueSession({ id: 'ok', token_version: 0 }));
    assert.throws(() => h.issueSession({ id: 'bad' }), AccountBannedError);
    const before = sessions.length;
    assert.throws(() => h.startSession({ headers: {} }, { id: 'bad' }, { client: 'mobile' }), AccountBannedError);
    assert.equal(sessions.length, before, '先判再建行');
  });

  test('finishFirstFactor：第一步过了、被封 → 403 account_banned，不发会话', () => {
    const res = fakeRes();
    h.security.finishFirstFactor({ headers: {} }, res, users[1], { client: 'mobile', channel: 'password' });
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'account_banned');
    const ok = fakeRes();
    h.security.finishFirstFactor({ headers: { 'user-agent': 'okhttp/4' } }, ok, users[0], { client: 'mobile', channel: 'password' });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.token);
  });
}
