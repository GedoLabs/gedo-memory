// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/oauth.mjs：社交登录的 ID token 校验（本地 JWKS 代替 Google / Apple；iss / aud / 签名 / nonce）、
 * 身份 → 账号的解析（纯函数 + 假 store）、解绑守卫、注销凭据守卫、aud 名单解析。
 * 改写自旧树 test/social-auth.test.mjs（那边用真 Store()，这里用假的——引擎还在提纯）。
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import {
  appleAudiences, canUnlinkIdentity, googleAudiences, resolveAccountDeletion, resolveSocialLogin, verifyAppleIdToken, verifyGoogleIdToken,
} from '../../identity/oauth.mjs';
import { hashPassword } from '../../identity/crypto.mjs';
import { withEnv } from './_support.mjs';

const GOOGLE_AUD = 'test-web.apps.googleusercontent.com';
const APPLE_AUD = 'ai.gedo.app';
let privateKey;
let jwks;

async function mintToken(iss, claims) {
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuedAt().setExpirationTime('1h').setIssuer(iss).sign(privateKey);
}

before(async () => {
  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pub = { ...(await exportJWK(kp.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
  // 两家共用同一把本地钥匙：校验的是 iss / aud / nonce 这几道门，不是钥匙本身
  jwks = createLocalJWKSet({ keys: [pub] });
});

/** 够 resolveSocialLogin 用的内存 store：users / authIdentities / 邀请码兑换。 */
function fakeStore() {
  const users = [];
  const identities = [];
  const redeemed = [];
  return {
    users, identities, redeemed,
    getUserByProviderSubject(provider, subject) {
      const i = identities.find((x) => x.provider === provider && x.provider_subject === subject);
      return i ? users.find((u) => u.id === i.user_id) || null : null;
    },
    getUserByEmail(email) { return users.find((u) => u.email === String(email || '').toLowerCase()) || null; },
    upsertAuthIdentity(row) {
      const i = identities.find((x) => x.provider === row.provider && x.provider_subject === row.provider_subject);
      if (i) Object.assign(i, row); else identities.push({ id: `i${identities.length + 1}`, ...row });
    },
    redeemInviteCode(code) { redeemed.push(code); return { ok: code === 'DYN-OK' }; },
    createUser(row) { const u = { id: `u${users.length + 1}`, created_at: new Date().toISOString(), ...row }; users.push(u); return u; },
  };
}

test('verifyGoogleIdToken：规范化身份；email_verified 字符串也认；错 aud / 错 iss / 改签名 / 没配 aud 各自的错误码', async () => {
  const ok = await mintToken('https://accounts.google.com', { sub: 'g-sub-1', aud: GOOGLE_AUD, email: 'Alice@Gmail.com', email_verified: true, name: 'Alice', picture: 'https://x/y.png' });
  assert.deepEqual(await verifyGoogleIdToken(ok, { jwks, audiences: [GOOGLE_AUD] }), {
    provider: 'google', subject: 'g-sub-1', email: 'alice@gmail.com', email_verified: true, name: 'Alice', picture: 'https://x/y.png',
  });
  const str = await mintToken('https://accounts.google.com', { sub: 'g-sub-str', aud: GOOGLE_AUD, email: 'b@gmail.com', email_verified: 'true' });
  assert.equal((await verifyGoogleIdToken(str, { jwks, audiences: [GOOGLE_AUD] })).email_verified, true);
  const legacyIss = await mintToken('accounts.google.com', { sub: 'g-sub-2', aud: GOOGLE_AUD, email: 'c@gmail.com', email_verified: true });
  assert.equal((await verifyGoogleIdToken(legacyIss, { jwks, audiences: [GOOGLE_AUD] })).subject, 'g-sub-2', '不带 https 的老 iss 也认');

  const wrongAud = await mintToken('https://accounts.google.com', { sub: 'x', aud: 'someone-else', email: 'c@gmail.com', email_verified: true });
  await assert.rejects(verifyGoogleIdToken(wrongAud, { jwks, audiences: [GOOGLE_AUD] }), { code: 'invalid_token' });
  const appleOnGoogle = await mintToken('https://appleid.apple.com', { sub: 'x', aud: GOOGLE_AUD, email: 'c@gmail.com', email_verified: true });
  await assert.rejects(verifyGoogleIdToken(appleOnGoogle, { jwks, audiences: [GOOGLE_AUD] }), { code: 'invalid_token' });
  const tampered = ok.slice(0, -3) + (ok.endsWith('AAA') ? 'BBB' : 'AAA');
  await assert.rejects(verifyGoogleIdToken(tampered, { jwks, audiences: [GOOGLE_AUD] }), { code: 'invalid_token' });
  await assert.rejects(verifyGoogleIdToken(ok, { jwks, audiences: [] }), { code: 'provider_not_configured' });
  const err = await verifyGoogleIdToken(wrongAud, { jwks, audiences: [GOOGLE_AUD] }).catch((e) => e);
  assert.ok(err.cause, '原始错误挂在 cause 上，便于排障');
});

test('nonce：只在调用方给了期望值时才校验；对得上放行、对不上 nonce_mismatch', async () => {
  const withNonce = await mintToken('https://accounts.google.com', { sub: 'n', aud: GOOGLE_AUD, email: 'n@gmail.com', email_verified: true, nonce: 'n1' });
  assert.equal((await verifyGoogleIdToken(withNonce, { jwks, audiences: [GOOGLE_AUD], nonce: 'n1' })).subject, 'n');
  assert.equal((await verifyGoogleIdToken(withNonce, { jwks, audiences: [GOOGLE_AUD] })).subject, 'n', '不给期望值＝不校验');
  assert.equal((await verifyGoogleIdToken(withNonce, { jwks, audiences: [GOOGLE_AUD], nonce: '' })).subject, 'n', '空串＝不校验');
  await assert.rejects(verifyGoogleIdToken(withNonce, { jwks, audiences: [GOOGLE_AUD], nonce: 'n2' }), { code: 'nonce_mismatch' });
  const noNonce = await mintToken('https://accounts.google.com', { sub: 'n', aud: GOOGLE_AUD, email: 'n@gmail.com', email_verified: true });
  await assert.rejects(verifyGoogleIdToken(noNonce, { jwks, audiences: [GOOGLE_AUD], nonce: 'n1' }), { code: 'nonce_mismatch' });
});

test('verifyAppleIdToken：name 永远是 null（Apple 不在 token 里给名字）', async () => {
  const token = await mintToken('https://appleid.apple.com', { sub: 'a-sub-1', aud: APPLE_AUD, email: 'user@privaterelay.appleid.com', email_verified: 'true' });
  assert.deepEqual(await verifyAppleIdToken(token, { jwks, audiences: [APPLE_AUD] }), {
    provider: 'apple', subject: 'a-sub-1', email: 'user@privaterelay.appleid.com', email_verified: true, name: null, picture: null,
  });
  const google = await mintToken('https://accounts.google.com', { sub: 'x', aud: APPLE_AUD, email: 'x@gmail.com', email_verified: true });
  await assert.rejects(verifyAppleIdToken(google, { jwks, audiences: [APPLE_AUD] }), { code: 'invalid_token' });
});

test('aud 名单来自 env：逗号分隔、去空白、*_IDS 优先于 *_ID', async () => {
  await withEnv({ GOOGLE_CLIENT_IDS: ' web.apps , ios.apps ,, ', GOOGLE_CLIENT_ID: 'ignored', APPLE_CLIENT_IDS: undefined, APPLE_CLIENT_ID: 'ai.gedo.app' }, () => {
    assert.deepEqual(googleAudiences(), ['web.apps', 'ios.apps']);
    assert.deepEqual(appleAudiences(), ['ai.gedo.app']);
  });
  await withEnv({ GOOGLE_CLIENT_IDS: undefined, GOOGLE_CLIENT_ID: undefined }, () => assert.deepEqual(googleAudiences(), []));
});

test('resolveSocialLogin：回头客直接进；验证过的邮箱挂到已有账号；没验证的拒绝接管；新账号过邀请闸', () => {
  const store = fakeStore();
  const cfg = { store, requireInvite: true, staticCodes: ['EVERGREEN'] };

  // 新账号 + 常青码
  const r1 = resolveSocialLogin({ ...cfg, verified: { provider: 'google', subject: 'new-1', email: 'NewUser1@example.com', email_verified: true, name: 'New One', picture: 'p' }, inviteCode: 'EVERGREEN' });
  assert.equal(r1.isNew, true);
  assert.equal(r1.user.email, 'NewUser1@example.com');
  assert.equal(r1.user.password_hash, null);
  assert.equal(r1.user.email_verified, true);
  assert.equal(r1.user.display_name, 'New One');
  assert.equal(store.getUserByProviderSubject('google', 'new-1')?.id, r1.user.id);
  assert.deepEqual(store.redeemed, [], '常青码不去兑换动态码');

  // 没码 → 403，不建号、不兑换
  assert.deepEqual(resolveSocialLogin({ ...cfg, verified: { provider: 'google', subject: 'new-2', email: 'newuser2@example.com', email_verified: true }, inviteCode: '' }), { error: 'invite_required', status: 403 });
  assert.equal(store.getUserByEmail('newuser2@example.com'), null);
  assert.deepEqual(store.redeemed, []);
  // 动态码经 store 兑换
  assert.deepEqual(resolveSocialLogin({ ...cfg, verified: { provider: 'google', subject: 'new-3', email: 'newuser3@example.com', email_verified: true }, inviteCode: 'DYN-NO' }), { error: 'invite_required', status: 403 });
  assert.equal(resolveSocialLogin({ ...cfg, verified: { provider: 'google', subject: 'new-3', email: 'newuser3@example.com', email_verified: true }, inviteCode: ' DYN-OK ' }).isNew, true);
  assert.deepEqual(store.redeemed, ['DYN-NO', 'DYN-OK']);

  // 回头客：不要码
  const back = resolveSocialLogin({ ...cfg, verified: { provider: 'google', subject: 'new-1', email: 'newuser1@example.com', email_verified: true }, inviteCode: '' });
  assert.equal(back.isNew, false);
  assert.equal(back.user.id, r1.user.id);

  // 已有密码账号 + 验证过的同邮箱 → 挂上去
  const pw = store.createUser({ email: 'existing@example.com', password_hash: hashPassword('x'.repeat(12)) });
  const linked = resolveSocialLogin({ ...cfg, verified: { provider: 'apple', subject: 'apple-link-1', email: 'existing@example.com', email_verified: true }, inviteCode: '' });
  assert.equal(linked.isNew, false);
  assert.equal(linked.user.id, pw.id);
  assert.equal(store.getUserByProviderSubject('apple', 'apple-link-1')?.id, pw.id);

  // 没验证的邮箱撞上已有账号 → 409，不留身份
  const victim = store.createUser({ email: 'victim@example.com', password_hash: hashPassword('x'.repeat(12)) });
  assert.deepEqual(resolveSocialLogin({ ...cfg, verified: { provider: 'google', subject: 'attacker-sub', email: 'victim@example.com', email_verified: false }, inviteCode: 'EVERGREEN' }), { error: 'email_exists', status: 409 });
  assert.equal(store.getUserByProviderSubject('google', 'attacker-sub'), null);
  assert.equal(store.getUserByEmail('victim@example.com').id, victim.id);

  // requireInvite=false 全放；没邮箱 400 且不烧码；没 subject 401
  assert.equal(resolveSocialLogin({ store, requireInvite: false, staticCodes: [], verified: { provider: 'google', subject: 'noinvite-1', email: 'noinvite1@example.com', email_verified: true }, inviteCode: '' }).isNew, true);
  const before = store.redeemed.length;
  assert.deepEqual(resolveSocialLogin({ ...cfg, verified: { provider: 'apple', subject: 'no-email-1', email: null, email_verified: false }, inviteCode: 'DYN-OK' }), { error: 'email_required', status: 400 });
  assert.equal(store.redeemed.length, before);
  assert.deepEqual(resolveSocialLogin({ ...cfg, verified: { provider: 'apple', subject: '', email: 'x@y.co', email_verified: true } }), { error: 'invalid_token', status: 401 });
});

test('canUnlinkIdentity：不认识的、密码那行、最后一种能登录的方式', () => {
  const identities = [
    { id: 'p', provider: 'password' },
    { id: 'g', provider: 'google' },
    { id: 'a', provider: 'apple' },
  ];
  assert.deepEqual(canUnlinkIdentity({ identities, targetId: 'nope', hasPassword: true }), { ok: false, error: 'not_found' });
  assert.deepEqual(canUnlinkIdentity({ identities, targetId: 'p', hasPassword: true }), { ok: false, error: 'cannot_unlink_password' });
  assert.deepEqual(canUnlinkIdentity({ identities, targetId: 'g', hasPassword: true }), { ok: true });
  assert.deepEqual(canUnlinkIdentity({ identities, targetId: 'g', hasPassword: false }), { ok: true }, '还剩 apple');
  assert.deepEqual(canUnlinkIdentity({ identities: identities.slice(0, 2), targetId: 'g', hasPassword: false }), { ok: false, error: 'last_login_method' }, 'password 行没有真密码不算');
  assert.deepEqual(canUnlinkIdentity({ identities: identities.slice(0, 2), targetId: 'g', hasPassword: true }), { ok: true });
  assert.deepEqual(canUnlinkIdentity({ targetId: 'g' }), { ok: false, error: 'not_found' });
});

test('resolveAccountDeletion：有密码就要密码；社交账号要 confirm:true', () => {
  const hash = hashPassword('a strong password');
  assert.deepEqual(resolveAccountDeletion({ passwordHash: hash, password: 'a strong password' }), { ok: true });
  assert.deepEqual(resolveAccountDeletion({ passwordHash: hash, password: 'wrong', confirm: true }), { ok: false, error: 'bad_credentials', status: 401 });
  assert.deepEqual(resolveAccountDeletion({ passwordHash: hash }), { ok: false, error: 'bad_credentials', status: 401 });
  assert.deepEqual(resolveAccountDeletion({ passwordHash: null, confirm: true }), { ok: true });
  assert.deepEqual(resolveAccountDeletion({ passwordHash: null, confirm: 'true' }), { ok: false, error: 'confirmation_required', status: 400 });
  assert.deepEqual(resolveAccountDeletion({ passwordHash: null, password: 'whatever' }), { ok: false, error: 'confirmation_required', status: 400 });
});
