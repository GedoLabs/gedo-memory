// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/session.mjs：会话 token 的 claim 登记表与判据、按端的期限、createSessionHelpers（签发、开会话、web 续期 Cookie、
 * 社交登录发会话、绑定身份）。store 用假的；两步验证没开，所以 sendSocialSession 走到 completeLogin。
 * session.mjs 经 service.mjs → http/respond.mjs / comms/email.service.mjs——那边的反向引用没解完时整份 skip。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyJwt } from '../../identity/crypto.mjs';
import { readRefreshCookie, refreshTokenHash } from '../../identity/refresh-cookie.mjs';
import { fakeRes, importIdentity, withEnv } from './_support.mjs';

const loaded = await importIdentity('session.mjs');

if (loaded.blocked) {
  test('identity/session.mjs（被兄弟车道挡住，整份 skip）', (t) => { t.skip(`blocked: ${loaded.blocked}`); });
} else {
  const { DEFAULT_TOKEN_TTL_SEC, DEVICE_CLIENTS, DEVICE_TOKEN_TTL_SEC, SESSION_CLAIMS, createSessionHelpers, isSessionPayload, nonSessionClaims, sessionTtlSec } = loaded.mod;
  const SECRET = 'session-test-secret';
  const UA_MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';

  /** 够 createSessionHelpers（含它装配的 security 服务）用的内存 store。 */
  function fakeStore() {
    const users = [];
    const sessions = [];
    const identities = [];
    const calls = { createAuthSession: [], rotateAuthSession: [], markAuthSessionLogin: [], revokeAuthSession: [], upsertAuthIdentity: [], addSecurityEvent: [], ensurePasswordIdentity: [] };
    let seq = 0;
    return {
      users, sessions, identities, calls,
      createUser(row) { const u = { id: `u${users.length + 1}`, token_version: 0, created_at: '2026-11-03T00:00:00.000Z', ...row }; users.push(u); return u; },
      getUserById(id) { return users.find((u) => u.id === id) || null; },
      getUserByEmail(email) { return users.find((u) => u.email === String(email || '').toLowerCase()) || null; },
      getUserByProviderSubject(provider, subject) {
        const i = identities.find((x) => x.provider === provider && x.provider_subject === subject);
        return i ? users.find((u) => u.id === i.user_id) || null : null;
      },
      listAuthIdentities(userId) { return identities.filter((i) => i.user_id === userId); },
      upsertAuthIdentity(row) {
        calls.upsertAuthIdentity.push(row);
        const i = identities.find((x) => x.provider === row.provider && x.provider_subject === row.provider_subject);
        if (i) Object.assign(i, row); else identities.push({ id: `i${identities.length + 1}`, created_at: 'then', ...row });
      },
      ensurePasswordIdentity(userId, email) { calls.ensurePasswordIdentity.push([userId, email]); },
      redeemInviteCode() { return { ok: false }; },
      createAuthSession(row) { calls.createAuthSession.push(row); const r = { id: `s${++seq}`, revoked_at: null, ...row }; sessions.push(r); return r; },
      findAuthSessionByHash(hash) { const row = sessions.find((s) => s.token_hash === hash); return row ? { row } : null; },
      rotateAuthSession(id, args) { calls.rotateAuthSession.push([id, args]); const s = sessions.find((x) => x.id === id); if (s) s.token_hash = args.token_hash; },
      markAuthSessionLogin(id) { calls.markAuthSessionLogin.push(id); },
      revokeAuthSession(userId, id) { calls.revokeAuthSession.push([userId, id]); const s = sessions.find((x) => x.id === id); if (s) s.revoked_at = 'now'; },
      addSecurityEvent(ev) { calls.addSecurityEvent.push(ev); },
      // security 服务那边：没开两步验证、没有登录记录
      getTotpFactor() { return null; },
      listAuthFactors() { return []; },
      listSecurityEvents() { return { items: [] }; },
      findTrustedDevice() { return null; },
    };
  }
  const helpers = (store, extra = {}) => createSessionHelpers({ store, jwtSecret: SECRET, inviteRequired: () => false, INVITE_CODES: [], ...extra });

  test('SESSION_CLAIMS 是会话 token 的 claim 全集；isSessionPayload 只认自己写的；期限按端', () => {
    assert.deepEqual([...SESSION_CLAIMS], ['sub', 'v', 'c', 'wv', 'sid', 'iat', 'exp']);
    assert.ok(Object.isFrozen(SESSION_CLAIMS));
    assert.equal(isSessionPayload({ sub: 'u1' }), true);
    assert.equal(isSessionPayload({ sub: 'u1', v: 0, c: 'watch', wv: 0, sid: 's', iat: 1, exp: 2 }), true);
    assert.equal(isSessionPayload({ sub: 'u1', scope: 'email_unsub' }), false);
    assert.deepEqual(nonSessionClaims({ sub: 'u1', scope: 'email_unsub', typ: 'x' }), ['scope', 'typ']);
    assert.deepEqual(nonSessionClaims(null), []);
    assert.equal(isSessionPayload({ v: 0 }), false, '没有 sub');
    assert.equal(isSessionPayload({ sub: '' }), false);
    assert.equal(isSessionPayload(['sub']), false);
    assert.equal(isSessionPayload(null), false);
    assert.deepEqual([...DEVICE_CLIENTS].sort(), ['desktop', 'mobile', 'watch', 'widget']);
    assert.equal(DEVICE_TOKEN_TTL_SEC, 30 * 24 * 3600);
    assert.equal(DEFAULT_TOKEN_TTL_SEC, 7 * 24 * 3600);
    for (const c of DEVICE_CLIENTS) assert.equal(sessionTtlSec(c), DEVICE_TOKEN_TTL_SEC, c);
    assert.equal(sessionTtlSec('web'), DEFAULT_TOKEN_TTL_SEC);
    assert.equal(sessionTtlSec(undefined), DEFAULT_TOKEN_TTL_SEC);
  });

  test('issueSession：写的每个 claim 都在登记表里；按端签不同期限；watch 带 wv、widget 沿用给定 sid', () => {
    const store = fakeStore();
    const user = store.createUser({ email: 'a@b.co', token_version: 2, watch_token_version: 5 });
    const { issueSession, normClient } = helpers(store);
    for (const client of [undefined, 'web', 'mobile', 'desktop', 'watch', 'widget', 'tv']) {
      const { payload } = verifyJwt(issueSession(user, { client, sid: 'S1' }), SECRET);
      assert.ok(isSessionPayload(payload), `client=${client} 签出来的得是会话 token`);
      assert.deepEqual(Object.keys(payload).filter((k) => !SESSION_CLAIMS.includes(k)), [], `client=${client}`);
      assert.equal(payload.sub, user.id);
      assert.equal(payload.v, 2);
      assert.equal(payload.sid, 'S1');
      const isDevice = DEVICE_CLIENTS.has(client);
      assert.equal(payload.exp - payload.iat, isDevice ? DEVICE_TOKEN_TTL_SEC : DEFAULT_TOKEN_TTL_SEC, `client=${client}`);
      assert.equal(payload.c, isDevice ? client : undefined, `client=${client}：非设备端不写 c`);
      assert.equal(payload.wv, client === 'watch' ? 5 : undefined);
    }
    const bare = verifyJwt(issueSession({ id: 'x' }), SECRET).payload;
    assert.equal(bare.v, 0);
    assert.equal('sid' in bare, false);
    assert.equal(normClient('mobile'), 'mobile');
    assert.equal(normClient('tv'), undefined);
    assert.equal(normClient('web'), undefined, 'web 不是设备端类别');
  });

  test('startSession：widget 沿用父 sid 不建行；设备端建 kind:device 行（30 天、无续期令牌）；不认识的端按 web', () => {
    const store = fakeStore();
    const user = store.createUser({ email: 'a@b.co' });
    const { startSession } = helpers(store);
    const widget = startSession({ headers: {} }, user, { client: 'widget', parentSid: 's-parent' });
    assert.deepEqual(widget.headers, {});
    assert.equal(widget.sid, 's-parent');
    assert.equal(verifyJwt(widget.token, SECRET).payload.sid, 's-parent');
    assert.deepEqual(store.calls.createAuthSession, []);

    const mobile = startSession({ headers: { 'user-agent': 'okhttp/4', 'cf-ipcountry': 'SG', 'x-forwarded-for': '203.0.113.9' } }, user, { client: 'mobile', platform: 'ios' });
    assert.equal(store.calls.createAuthSession.length, 1);
    assert.deepEqual(store.calls.createAuthSession[0], {
      user_id: user.id, token_hash: null, v: 0, browser: 'Gedo', os: 'iOS', ttlMs: DEVICE_TOKEN_TTL_SEC * 1000, kind: 'device', client: 'mobile',
      country: 'SG', ip: '203.0.113.9', auth_at: null,
    });
    assert.equal(mobile.sid, 's1');
    assert.deepEqual(mobile.headers, {});
    const p = verifyJwt(mobile.token, SECRET).payload;
    assert.equal(p.c, 'mobile');
    assert.equal(p.sid, 's1');

    const tv = startSession({ headers: { 'user-agent': UA_MAC_CHROME } }, user, { client: 'tv' });
    assert.equal(store.calls.createAuthSession.at(-1).kind, 'web', '不认识的端按 web');
    assert.ok(tv.headers['Set-Cookie']);
  });

  test('web 开会话：续期 Cookie + authSessions 行（浏览器 + 系统 + 国家 + IP）；同一台浏览器重登续用原行；换账号撤旧行', async () => {
    await withEnv({ NODE_ENV: undefined }, () => {
      const store = fakeStore();
      const alice = store.createUser({ email: 'alice@b.co' });
      const bob = store.createUser({ email: 'bob@b.co' });
      const { startSession } = helpers(store);
      const req = (cookie) => ({ headers: { 'user-agent': UA_MAC_CHROME, 'cf-ipcountry': 'SG', 'x-forwarded-for': '203.0.113.9, 10.0.0.1', ...(cookie ? { cookie } : {}) } });
      const authAt = '2026-11-03T08:00:00.000Z';

      const first = startSession(req(), alice, { authAt });
      const row = store.calls.createAuthSession[0];
      assert.equal(row.kind, 'web');
      assert.equal(row.client, 'web');
      assert.equal(row.browser, 'Chrome');
      assert.equal(row.os, 'macOS');
      assert.equal(row.country, 'SG');
      assert.equal(row.ip, '203.0.113.9');
      assert.equal(row.auth_at, authAt);
      assert.equal(row.ttlMs, 180 * 24 * 3600 * 1000);
      const setCookie = first.headers['Set-Cookie'];
      assert.equal(setCookie.length, 2);
      const cookieToken = readRefreshCookie({ headers: { cookie: setCookie[0].split(';')[0] } });
      assert.ok(cookieToken);
      assert.equal(row.token_hash, refreshTokenHash(cookieToken), '库里只有哈希，原文只在 Cookie 里');
      assert.equal(first.sid, 's1');
      assert.equal(verifyJwt(first.token, SECRET).payload.sid, 's1');
      assert.equal(verifyJwt(first.token, SECRET).payload.c, undefined);

      // 同一台浏览器、同一个账号再登录：换令牌、续用原行、登录时刻跟着更新；不多出一台
      const again = startSession(req(`gedo_rt=${encodeURIComponent(cookieToken)}`), alice, { authAt });
      assert.equal(again.sid, 's1');
      assert.equal(store.calls.createAuthSession.length, 1);
      assert.equal(store.calls.rotateAuthSession.length, 1);
      assert.equal(store.calls.rotateAuthSession[0][0], 's1');
      assert.equal(store.calls.rotateAuthSession[0][1].presentedHash, refreshTokenHash(cookieToken));
      assert.deepEqual(store.calls.markAuthSessionLogin, ['s1']);
      const rotated = readRefreshCookie({ headers: { cookie: again.headers['Set-Cookie'][0].split(';')[0] } });
      assert.notEqual(rotated, cookieToken);
      // 续期补建（没有 authAt）不更新登录时刻，令牌照样换
      const renewed = startSession(req(`gedo_rt=${encodeURIComponent(rotated)}`), alice, {});
      assert.deepEqual(store.calls.markAuthSessionLogin, ['s1']);
      assert.equal(store.calls.rotateAuthSession.length, 2);
      const current = readRefreshCookie({ headers: { cookie: renewed.headers['Set-Cookie'][0].split(';')[0] } });
      assert.notEqual(current, rotated);

      // 换了账号：旧行撤掉、建新行
      const bobs = startSession(req(`gedo_rt=${encodeURIComponent(current)}`), bob, { authAt });
      assert.deepEqual(store.calls.revokeAuthSession, [[alice.id, 's1']]);
      assert.equal(bobs.sid, 's2');
      assert.equal(store.calls.createAuthSession.at(-1).user_id, bob.id);
    });
  });

  test('sanitizeUser：只回本人字段；birth_year 只认整数', () => {
    const { sanitizeUser } = helpers(fakeStore());
    assert.deepEqual(sanitizeUser({ id: 'u1', email: 'a@b.co', created_at: 't', password_hash: 'secret', token_version: 3, birth_year: 1990 }), {
      id: 'u1', email: 'a@b.co', created_at: 't', display_name: null, avatar_url: null, birth_year: 1990,
    });
    assert.equal(sanitizeUser({ id: 'u1', birth_year: '1990' }).birth_year, null);
    assert.equal(sanitizeUser({ id: 'u1', display_name: 'A', avatar_url: 'http://x' }).display_name, 'A');
  });

  test('linkIdentity：被别的账号占着 409；首次链接记事件、重复链接不记；有密码的补 password 行；回完整列表', () => {
    const store = fakeStore();
    const me = store.createUser({ email: 'me@b.co', password_hash: hashPassword('x'.repeat(12)) });
    const other = store.createUser({ email: 'other@b.co' });
    store.upsertAuthIdentity({ user_id: other.id, provider: 'google', provider_subject: 'g-other', email: 'other@b.co' });
    store.calls.upsertAuthIdentity.length = 0;
    const { linkIdentity } = helpers(store);

    let res = fakeRes();
    linkIdentity(res, me, { provider: 'google', subject: 'g-other', email: 'me@gmail.com' });
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'identity_linked_elsewhere' });
    res = fakeRes();
    linkIdentity(res, me, { provider: 'google', subject: '' });
    assert.equal(res.status, 401);

    res = fakeRes();
    linkIdentity(res, me, { provider: 'apple', subject: 'a-me', email: 'me@privaterelay.appleid.com' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.identities.map((i) => [i.provider, i.email]), [['apple', 'me@privaterelay.appleid.com']]);
    assert.deepEqual(Object.keys(res.body.identities[0]).sort(), ['created_at', 'email', 'id', 'provider'], '不带 provider_subject / user_id');
    assert.equal(store.calls.addSecurityEvent.length, 1);
    assert.equal(store.calls.addSecurityEvent[0].type, 'identity_linked');
    assert.deepEqual(store.calls.addSecurityEvent[0].detail, { provider: 'apple' });
    assert.deepEqual(store.calls.ensurePasswordIdentity, [[me.id, 'me@b.co']]);

    res = fakeRes();
    linkIdentity(res, me, { provider: 'apple', subject: 'a-me', email: 'me@privaterelay.appleid.com' });
    assert.equal(res.status, 200);
    assert.equal(store.calls.addSecurityEvent.length, 1, '重复链接不再记事件');
  });

  test('sendSocialSession：回头客直接发会话（token / user / expires_in / is_new，设备端 30 天）并记登录；新账号过邀请闸、回调 onAccountCreated', () => {
    const store = fakeStore();
    const alice = store.createUser({ email: 'alice@b.co' });
    store.upsertAuthIdentity({ user_id: alice.id, provider: 'google', provider_subject: 'g-alice', email: 'alice@b.co' });
    const created = [];
    const { sendSocialSession } = helpers(store, { inviteRequired: (email) => email !== 'reserved@b.co', INVITE_CODES: ['EVERGREEN'], onAccountCreated: (u) => created.push(u.id) });
    const req = { headers: { 'user-agent': 'okhttp/4', 'x-forwarded-for': '203.0.113.9' } };

    let res = fakeRes();
    sendSocialSession(res, { provider: 'google', subject: 'g-alice', email: 'alice@b.co', email_verified: true }, { client: 'mobile', platform: 'android' }, req);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['expires_in', 'is_new', 'token', 'user']);
    assert.equal(res.body.is_new, false);
    assert.equal(res.body.expires_in, DEVICE_TOKEN_TTL_SEC);
    assert.deepEqual(res.body.user, { id: alice.id, email: 'alice@b.co', created_at: alice.created_at, display_name: null, avatar_url: null, birth_year: null });
    const p = verifyJwt(res.body.token, SECRET).payload;
    assert.equal(p.sub, alice.id);
    assert.equal(p.c, 'mobile');
    assert.equal(p.sid, 's1');
    assert.equal(store.sessions[0].os, 'Android');
    const login = store.calls.addSecurityEvent.find((e) => e.type === 'login');
    assert.ok(login);
    assert.equal(login.user_id, alice.id);
    assert.equal(login.ip, '203.0.113.9');
    assert.equal(login.detail.channel, 'google');
    assert.equal(login.detail.client, 'mobile');
    assert.equal(login.detail.sid, 's1');
    assert.equal(login.detail.mfa, false);
    assert.deepEqual(created, []);

    // 新账号：没码 403；常青码放行并回调；预约过名额的邮箱（inviteRequired 回 false）直接进
    res = fakeRes();
    sendSocialSession(res, { provider: 'apple', subject: 'a-new', email: 'new@b.co', email_verified: true }, {}, req);
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { error: 'invite_required' });
    assert.deepEqual(created, []);
    res = fakeRes();
    sendSocialSession(res, { provider: 'apple', subject: 'a-new', email: 'new@b.co', email_verified: true }, { invite_code: 'EVERGREEN' }, req);
    assert.equal(res.status, 200);
    assert.equal(res.body.is_new, true);
    assert.equal(res.body.expires_in, DEFAULT_TOKEN_TTL_SEC, '没给 client 按 web');
    assert.deepEqual(created, [store.getUserByEmail('new@b.co').id]);
    res = fakeRes();
    sendSocialSession(res, { provider: 'apple', subject: 'a-res', email: 'reserved@b.co', email_verified: true }, {}, req);
    assert.equal(res.status, 200);
    assert.equal(res.body.is_new, true);
    // 没验证的邮箱不豁免：inviteRequired 拿不到邮箱
    res = fakeRes();
    sendSocialSession(res, { provider: 'apple', subject: 'a-unv', email: 'reserved2@b.co', email_verified: false }, {}, req);
    assert.equal(res.status, 403);
  });

  test('sendSocialSession：第三方首登建号时，居住国用这次登录的 IP 国家预填（记 ip_signup）；回头客、认不出的国家、已有值的都不动', () => {
    const store = fakeStore();
    const settings = new Map();
    store.getSettingsRow = (id) => settings.get(id) ?? null;
    store.updateSettings = (id, patch) => { settings.set(id, { ...(settings.get(id) ?? {}), ...patch }); return settings.get(id); };
    const { sendSocialSession } = helpers(store);
    const at = (country) => ({ headers: { 'user-agent': 'okhttp/4', 'x-forwarded-for': '203.0.113.9', ...(country ? { 'cf-ipcountry': country } : {}) } });

    sendSocialSession(fakeRes(), { provider: 'google', subject: 'g-sg', email: 'sg@b.co', email_verified: true }, {}, at('SG'));
    const sg = store.getUserByEmail('sg@b.co');
    assert.deepEqual(settings.get(sg.id), { country: 'SG', country_source: 'ip_signup' });
    // 同一个人换个地方再登：已经不是新账号，不改
    sendSocialSession(fakeRes(), { provider: 'google', subject: 'g-sg', email: 'sg@b.co', email_verified: true }, {}, at('JP'));
    assert.equal(settings.get(sg.id).country, 'SG');

    for (const [subject, header] of [['g-tor', 'T1'], ['g-xx', 'XX'], ['g-none', null]]) {
      sendSocialSession(fakeRes(), { provider: 'google', subject, email: `${subject}@b.co`, email_verified: true }, {}, at(header));
      assert.equal(settings.get(store.getUserByEmail(`${subject}@b.co`).id)?.country, undefined, String(header));
    }
  });

  test('sendSocialSession：账号没有语言时收养这次登录的界面语言；已有语言不动；认不出的不收养', () => {
    const store = fakeStore();
    const settings = new Map();
    store.getSettingsRow = (id) => settings.get(id) || null;
    store.updateSettings = (id, patch) => { const row = { ...(settings.get(id) || { user_id: id }), ...patch }; settings.set(id, row); return row; };
    const { sendSocialSession } = helpers(store, { INVITE_CODES: ['EVERGREEN'] });
    const login = (subject, email, locale) => {
      const res = fakeRes();
      sendSocialSession(res, { provider: 'google', subject, email, email_verified: true, locale }, { invite_code: 'EVERGREEN' }, null);
      assert.equal(res.status, 200);
      return store.getUserByEmail(email).id;
    };

    const fresh = login('g-new', 'new@b.co', 'zh-CN');
    assert.equal(settings.get(fresh).language, 'zh', '新账号：zh-CN 收养成 zh');

    // 回头客：行在（时区之类先写进来过），语言是空的 → 补上
    const back = store.createUser({ email: 'back@b.co' });
    store.upsertAuthIdentity({ user_id: back.id, provider: 'google', provider_subject: 'g-back', email: 'back@b.co' });
    settings.set(back.id, { user_id: back.id, timezone: 'Asia/Shanghai' });
    login('g-back', 'back@b.co', 'ja');
    assert.deepEqual(settings.get(back.id), { user_id: back.id, timezone: 'Asia/Shanghai', language: 'ja' });

    // 用户自己选过的语言不被登录覆盖
    login('g-back', 'back@b.co', 'en');
    assert.equal(settings.get(back.id).language, 'ja');

    const odd = login('g-odd', 'odd@b.co', 'fr-FR');
    assert.equal(settings.get(odd), undefined, '三语之外不收养（留空，等客户端回写）');
    const none = login('g-none', 'none@b.co', null);
    assert.equal(settings.get(none), undefined);
  });
}
