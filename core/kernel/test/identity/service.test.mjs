// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/service.mjs：账号安全的流程层——二次验证令牌的判定（改写自旧树 test/account-security.test.mjs「二次验证令牌」）、
 * 可用方式、刚登录豁免、敏感接口的门、登录第一步之后的分流（直接发会话 / 挑战 / 记住的设备）、第二步换会话。
 * store 用假的、startSession 用桩；service.mjs 经 http/respond.mjs / comms/email.service.mjs——没解完时整份 skip。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { useOffVaultPort } from '../../contract/vault-port.mjs';
import { hashToken } from '../../identity/crypto.mjs';
import { _resetLoginGuardForTests } from '../../identity/login-guard.mjs';
import { MFA_CHALLENGE_TTL_SEC, MFA_REMEMBER_TTL_MS, RECENT_AUTH_MS, STEP_UP_TTL_SEC } from '../../identity/rules.mjs';
import { hashRecoveryCode } from '../../identity/totp.mjs';
import { fakeRes, importIdentity } from './_support.mjs';

const loaded = await importIdentity('service.mjs');

if (loaded.blocked) {
  test('identity/service.mjs（被兄弟车道挡住，整份 skip）', (t) => { t.skip(`blocked: ${loaded.blocked}`); });
} else {
  const { SECOND_FACTOR_METHODS, STEP_UP_HEADER, createSecurityService } = loaded.mod;
  await useOffVaultPort();   // verifySecondFactor 的验证器分支会碰门面（这里只走恢复码，但装上更稳）

  /** 够 service.mjs 用的内存 store。 */
  function fakeStore({ totp = null, recoveryCodes = [], sessions = [], trusted = [] } = {}) {
    const calls = { addSecurityEvent: [], addTrustedDevice: [], consumeRecoveryCode: [] };
    const recovery = recoveryCodes.map((c) => ({ hash: hashRecoveryCode(c), used_at: null }));
    return {
      calls,
      getUserById: (id) => (id === 'u1' ? user : null),
      getTotpFactor: (_u, { confirmed } = {}) => (totp && (!confirmed || totp.confirmed_at) ? totp : null),
      listAuthFactors: (_u, kind) => (kind === 'recovery' && recovery.length ? [{ codes: recovery }] : []),
      consumeRecoveryCode(_u, hash) { calls.consumeRecoveryCode.push(hash); const c = recovery.find((x) => x.hash === hash && !x.used_at); if (!c) return false; c.used_at = 'now'; return true; },
      listSecurityEvents: () => ({ items: [] }),
      addSecurityEvent: (ev) => { calls.addSecurityEvent.push(ev); },
      getAuthSession: (sid) => sessions.find((s) => s.id === sid) || null,
      findTrustedDevice: (_u, hash) => trusted.find((t) => hashToken(t) === hash) || null,
      addTrustedDevice: (_u, row) => { calls.addTrustedDevice.push(row); },
    };
  }
  const user = { id: 'u1', email: 'u1@b.co', token_version: 0, password_hash: { algo: 'scrypt', salt: 's', hash: 'h' }, phone_e164: '+6591234567', mfa_sms: false };
  const svc = (store, over = {}) => createSecurityService({
    store, jwtSecret: 'unit-secret',
    startSession: (req, u, opts) => ({ token: `T:${u.id}:${opts.client || 'web'}`, headers: {}, sid: 'S' }),
    sanitizeUser: (u) => ({ id: u.id }),
    sessionTtlSec: (c) => (c ? 30 * 86400 : 7 * 86400),
    ...over,
  });
  const reqWith = (headers = {}) => ({ headers: { 'user-agent': 'okhttp/4', 'x-forwarded-for': '203.0.113.9', ...headers }, authClaim: {} });

  test('二次验证令牌：第二因子标记、会话绑定、token_version、别人的、挑战令牌混不进来（10-13 审查 #2）', () => {
    const s = svc({});
    const u = { id: 'u1', token_version: 0 };
    const req = (t, sid = null) => ({ headers: { [STEP_UP_HEADER]: t }, authClaim: sid ? { sid } : {} });
    assert.equal(STEP_UP_HEADER, 'x-gedo-step-up');
    assert.deepEqual([...SECOND_FACTOR_METHODS], ['totp', 'sms', 'recovery']);
    // 只绑了号码时的短信二次验证：普通敏感操作够用，关两步验证不够
    const smsBound = s.tokens.signStepUp({ user: u, method: 'sms' });
    assert.equal(s.checkStepUp(req(smsBound), u).ok, true);
    assert.equal(s.checkStepUp(req(smsBound), u, { secondFactorOnly: true }).ok, false);
    const smsMfa = s.tokens.signStepUp({ user: u, method: 'sms', secondFactor: true });
    assert.equal(s.checkStepUp(req(smsMfa), u, { secondFactorOnly: true }).ok, true);
    const pw = s.tokens.signStepUp({ user: u, method: 'password' });
    assert.equal(s.checkStepUp(req(pw), u, { secondFactorOnly: true }).ok, false);
    const ok = s.checkStepUp(req(pw), u);
    assert.equal(ok.method, 'password');
    assert.match(ok.jti, /^[0-9a-f-]{36}$/, 'jti 给保险箱记账');
    // 签给 A 会话的令牌在 B 会话上无效；改密 / 下线他处之后作废；别人的令牌无效
    const boundA = s.tokens.signStepUp({ user: u, method: 'password', sid: 'A' });
    assert.equal(s.checkStepUp(req(boundA, 'A'), u).ok, true);
    assert.equal(s.checkStepUp(req(boundA, 'B'), u).ok, false);
    assert.equal(s.checkStepUp(req(boundA), u).ok, false);
    assert.equal(s.checkStepUp(req(pw), { ...u, token_version: 1 }).ok, false);
    assert.equal(s.checkStepUp(req(pw), { id: 'u2', token_version: 0 }).ok, false);
    // 登录挑战令牌不能当二次验证令牌；头是数组取第一个；没头 / 乱写
    const challenge = s.tokens.signMfaChallenge({ user: u, channel: 'password' });
    assert.equal(s.checkStepUp(req(challenge), u).ok, false);
    assert.equal(s.checkStepUp({ headers: { [STEP_UP_HEADER]: [pw, 'x'] }, authClaim: {} }, u).ok, true);
    assert.equal(s.checkStepUp({ headers: {} }, u).ok, false);
    assert.equal(s.checkStepUp(req('garbage'), u).ok, false);
  });

  test('stepUpMethods：按账号能用的方式；secondFactorOnly 只认两步验证那一类，短信要开着短信两步验证', () => {
    const totpUser = svc(fakeStore({ totp: { id: 'f1', confirmed_at: 'then', secret: 'sb1:x' }, recoveryCodes: ['abcde-fghjk', 'bcdef-ghjkm'] }));
    assert.deepEqual(totpUser.stepUpMethods(user), ['totp', 'sms', 'recovery', 'password', 'email']);
    assert.deepEqual(totpUser.stepUpMethods(user, { secondFactorOnly: true }), ['totp', 'recovery']);
    assert.deepEqual(totpUser.stepUpMethods({ ...user, mfa_sms: true }, { secondFactorOnly: true }), ['totp', 'sms', 'recovery']);
    const plain = svc(fakeStore());
    assert.deepEqual(plain.stepUpMethods(user), ['sms', 'password', 'email']);
    assert.deepEqual(plain.stepUpMethods({ id: 'u1', email: 'a@b.co' }), ['email']);
    assert.deepEqual(plain.stepUpMethods({ id: 'u1' }, { secondFactorOnly: true }), []);
  });

  test('recentAuth / requireStepUp：只认真登录记下的 auth_at（10 分钟内）；续期补建的行不算；secondFactorOnly 不认豁免；403 带 methods', () => {
    const now = Date.now();
    const sessions = [
      { id: 'just', user_id: 'u1', revoked_at: null, auth_at: new Date(now - 60_000).toISOString() },
      { id: 'old', user_id: 'u1', revoked_at: null, auth_at: new Date(now - RECENT_AUTH_MS - 1000).toISOString() },
      { id: 'renewed', user_id: 'u1', revoked_at: null, created_at: new Date(now).toISOString() },
      { id: 'revoked', user_id: 'u1', revoked_at: 'x', auth_at: new Date(now).toISOString() },
      { id: 'theirs', user_id: 'u2', revoked_at: null, auth_at: new Date(now).toISOString() },
    ];
    const s = svc(fakeStore({ sessions }));
    const withSid = (sid) => ({ headers: {}, authClaim: sid ? { sid } : {} });
    assert.equal(s.recentAuth(withSid('just'), user), true);
    for (const sid of ['old', 'renewed', 'revoked', 'theirs', 'missing', null]) assert.equal(s.recentAuth(withSid(sid), user), false, String(sid));

    assert.equal(s.requireStepUp(withSid('just'), fakeRes(), user), true, '刚登录豁免');
    let res = fakeRes();
    assert.equal(s.requireStepUp(withSid('just'), res, user, { allowRecent: false }), false);
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { error: 'step_up_required', methods: ['sms', 'password', 'email'] });
    res = fakeRes();
    assert.equal(s.requireStepUp(withSid('just'), res, user, { secondFactorOnly: true }), false, '关两步验证这类不认豁免');
    assert.deepEqual(res.body, { error: 'step_up_required', methods: [] });
    res = fakeRes();
    assert.equal(s.requireStepUp(withSid('old'), res, user), false);
    assert.equal(res.status, 403);
    const token = s.tokens.signStepUp({ user, method: 'password', sid: 'old' });
    assert.equal(s.requireStepUp({ headers: { [STEP_UP_HEADER]: token }, authClaim: { sid: 'old' } }, fakeRes(), user), true);
    assert.equal(s.requireStepUp({ headers: { [STEP_UP_HEADER]: token }, authClaim: { sid: 'just' } }, fakeRes(), user), true, '令牌对不上会话、但刚登录');
    assert.equal(s.requireStepUp({ headers: { [STEP_UP_HEADER]: token }, authClaim: { sid: 'old' } }, fakeRes(), user, { secondFactorOnly: true }), false, '密码验的不算第二因子');
  });

  test('finishFirstFactor：没开两步验证直接发会话并记登录；开了 → 老客户端 403、新客户端拿挑战；记住的设备 / 新账号跳过第二步', () => {
    const plain = fakeStore();
    let res = fakeRes();
    svc(plain).finishFirstFactor(reqWith(), res, user, { client: 'mobile', channel: 'password', body: { platform: 'ios' }, extra: { hello: 1 } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { token: 'T:u1:mobile', user: { id: 'u1' }, expires_in: 30 * 86400, hello: 1 });
    const login = plain.calls.addSecurityEvent.find((e) => e.type === 'login');
    assert.equal(login.detail.channel, 'password');
    assert.equal(login.detail.client, 'mobile');
    assert.equal(login.detail.os, 'iOS');
    assert.equal(login.detail.sid, 'S');
    assert.equal(login.detail.mfa, false);

    const mfa = fakeStore({ totp: { id: 'f1', confirmed_at: 'then', secret: 'sb1:x' }, trusted: ['gedo_td_known'] });
    const s = svc(mfa);
    res = fakeRes();
    s.finishFirstFactor(reqWith(), res, user, { client: undefined, channel: 'password', body: {} });
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { error: 'mfa_update_required' });
    res = fakeRes();
    s.finishFirstFactor(reqWith(), res, user, { client: 'mobile', channel: 'password', body: { mfa_capable: true } });
    assert.equal(res.status, 200);
    assert.equal(res.body.mfa_required, true);
    assert.deepEqual(res.body.methods, ['totp']);
    assert.equal(res.body.phone_hint, null, '没开短信两步验证就不给号码提示');
    assert.equal(res.body.expires_in, MFA_CHALLENGE_TTL_SEC);
    const ch = s.tokens.verifyMfaChallenge(res.body.mfa_token);
    assert.equal(ch.sub, 'u1');
    assert.equal(ch.ch, 'password');
    assert.equal(ch.c, 'mobile');
    assert.equal(mfa.calls.addSecurityEvent.length, 0, '挑战阶段不记登录');
    // 记住的设备（任何一枚对得上）→ 直接发会话；新账号 → 直接发会话
    res = fakeRes();
    s.finishFirstFactor(reqWith(), res, user, { client: 'mobile', channel: 'password', body: { mfa_capable: true, mfa_remember_tokens: ['gedo_td_nope', 'gedo_td_known'] } });
    assert.equal(res.status, 200);
    assert.equal(res.body.token, 'T:u1:mobile');
    res = fakeRes();
    s.finishFirstFactor(reqWith(), res, user, { client: undefined, channel: 'google', isNew: true, body: {}, extra: { is_new: true } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { token: 'T:u1:web', user: { id: 'u1' }, expires_in: 7 * 86400, is_new: true });
  });

  test('verifyMfa：挑战换会话——过期 / 乱写 401；没开的方式 400；错码计数记事件；恢复码成功发会话、记事件、可记住设备；挑战只能换一次', async () => {
    _resetLoginGuardForTests();
    const store = fakeStore({ totp: { id: 'f1', confirmed_at: 'then', secret: 'sb1:x' }, recoveryCodes: ['abcde-fghjk', 'bcdef-ghjkm'] });
    const s = svc(store);
    let res = fakeRes();
    s.finishFirstFactor(reqWith(), res, user, { client: 'desktop', channel: 'password', body: { mfa_capable: true } });
    assert.deepEqual(res.body.methods, ['totp', 'recovery']);
    const mfaToken = res.body.mfa_token;

    res = fakeRes();
    await s.verifyMfa(reqWith(), res, { mfa_token: 'garbage', code: '123456' });
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: 'mfa_expired' });
    res = fakeRes();
    await s.verifyMfa(reqWith(), res, { mfa_token: mfaToken, method: 'sms', code: '123456' });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: 'method_unavailable' });

    res = fakeRes();
    await s.verifyMfa(reqWith(), res, { mfa_token: mfaToken, method: 'recovery', code: 'zzzzz-zzzzz' });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: 'invalid_code' });
    const failed = store.calls.addSecurityEvent.find((e) => e.type === 'mfa_failed');
    assert.deepEqual(failed.detail, { method: 'recovery', stage: 'login' });
    assert.equal(failed.ip, '203.0.113.9');

    res = fakeRes();
    await s.verifyMfa(reqWith(), res, { mfa_token: mfaToken, code: 'ABCDE-FGHJK', remember_device: true, platform: 'ios' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.token, 'T:u1:desktop', '挑战里记的端');
    assert.equal(res.body.expires_in, 30 * 86400);
    assert.match(res.body.mfa_remember_token, /^gedo_td_[A-Za-z0-9_-]{43}$/);
    assert.equal(res.body.mfa_remember_expires_in, Math.floor(MFA_REMEMBER_TTL_MS / 1000));
    assert.equal('is_new' in res.body, false, '密码登录不回 is_new');
    assert.equal(store.calls.addTrustedDevice.length, 1);
    assert.equal(store.calls.addTrustedDevice[0].token_hash, hashToken(res.body.mfa_remember_token));
    assert.equal(store.calls.addTrustedDevice[0].label, 'Gedo · macOS', '挑战里记的是 desktop，UA 不是 Windows');
    const used = store.calls.addSecurityEvent.find((e) => e.type === 'recovery_code_used');
    assert.deepEqual(used.detail, { stage: 'login', left: 1 });
    const login = store.calls.addSecurityEvent.find((e) => e.type === 'login');
    assert.equal(login.detail.mfa, true);
    assert.equal(login.detail.channel, 'password');

    // 一枚挑战只能换一次会话
    res = fakeRes();
    await s.verifyMfa(reqWith(), res, { mfa_token: mfaToken, method: 'recovery', code: 'bcdef-ghjkm' });
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: 'mfa_expired' });
    assert.equal(store.calls.consumeRecoveryCode.length, 2, '用过的挑战不再去碰恢复码');
  });

  test('performStepUp：密码 / 恢复码换一枚 10 分钟的二次验证令牌，绑当前会话；错了记事件', async () => {
    _resetLoginGuardForTests();
    const store = fakeStore({ totp: { id: 'f1', confirmed_at: 'then', secret: 'sb1:x' }, recoveryCodes: ['abcde-fghjk'] });
    const s = svc(store);
    const req = reqWith();
    req.authClaim = { sid: 'S-cur' };
    let res = fakeRes();
    await s.performStepUp(req, res, user, { method: 'email_x' });
    assert.deepEqual(res.body, { error: 'method_unavailable' });
    res = fakeRes();
    await s.performStepUp(req, res, user, { method: 'password', password: 'wrong' });
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: 'bad_credentials' });
    assert.deepEqual(store.calls.addSecurityEvent.at(-1).detail, { method: 'password', stage: 'step_up' });
    res = fakeRes();
    await s.performStepUp(req, res, user, { method: 'recovery', code: 'abcde-fghjk' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.method, 'recovery');
    assert.equal(res.body.expires_in, STEP_UP_TTL_SEC);
    const p = s.tokens.verifyStepUp(res.body.step_up_token);
    assert.equal(p.sid, 'S-cur');
    assert.equal(p.m, 'recovery');
    assert.equal(p.sf, 1, '恢复码算第二因子');
    assert.equal(s.checkStepUp({ headers: { [STEP_UP_HEADER]: res.body.step_up_token }, authClaim: { sid: 'S-cur' } }, user, { secondFactorOnly: true }).ok, true);
    assert.deepEqual(store.calls.addSecurityEvent.at(-1).detail, { stage: 'step_up', left: 0 });
  });
}
