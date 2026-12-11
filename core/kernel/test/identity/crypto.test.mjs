// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/crypto.mjs 的纯逻辑：JWT 签验（常量时间比对后结果一字不变——改写自旧树 test/auth-token-kinds.test.mjs）、
 * 派生密钥、密码哈希、AES-GCM 凭据加密（专用钥匙 + 老钥匙回退）、PAT / 不透明令牌 / 数字码、不透明用户引用。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import {
  decryptSecret, deriveTokenSecret, encryptSecret, generatePatToken, hashPassword, hashPatToken, hashToken,
  isPasswordHash, maskSecret, nowIso, opaqueUserRef, passwordHashEquals, randomId, randomNumericCode, randomToken,
  signJwt, verifyJwt, verifyPassword,
} from '../../identity/crypto.mjs';
import { withEnv } from './_support.mjs';

const SECRET = 'identity-crypto-test-secret';

test('signJwt / verifyJwt：往返、默认 7 天、自定义有效期', () => {
  const before = Math.floor(Date.now() / 1000);
  const token = signJwt({ sub: 'u1', v: 0 }, SECRET);
  const r = verifyJwt(token, SECRET);
  assert.equal(r.ok, true);
  assert.equal(r.payload.sub, 'u1');
  assert.equal(r.payload.v, 0);
  assert.ok(r.payload.iat >= before);
  assert.equal(r.payload.exp - r.payload.iat, 7 * 24 * 3600);
  const short = verifyJwt(signJwt({ sub: 'u1' }, SECRET, { expiresInSec: 60 }), SECRET);
  assert.equal(short.payload.exp - short.payload.iat, 60);
});

test('verifyJwt：签名或载荷动过任何一位都是 bad_signature；长度不对、带怪字符也不抛', () => {
  const token = signJwt({ sub: 'u1', v: 0 }, SECRET);
  const [h, p, s] = token.split('.');
  const flipped = s.slice(0, -1) + (s.endsWith('A') ? 'B' : 'A');
  const otherPayload = signJwt({ sub: 'u2', v: 0 }, SECRET).split('.')[1];
  for (const forged of [
    `${h}.${p}.${flipped}`,
    `${h}.${p}.${s.slice(0, -1)}`,
    `${h}.${p}.${s}A`,
    `${h}.${p}.`,
    `${h}.${p}.签名`,
    `${h}.${otherPayload}.${s}`,
  ]) assert.deepEqual(verifyJwt(forged, SECRET), { ok: false, error: 'bad_signature' }, forged.slice(-12));
  assert.deepEqual(verifyJwt(token, `${SECRET}x`), { ok: false, error: 'bad_signature' });
  assert.deepEqual(verifyJwt(`${h}.${p}`, SECRET), { ok: false, error: 'bad_token' });
  assert.deepEqual(verifyJwt('not-a-jwt', SECRET), { ok: false, error: 'bad_token' });
});

test('verifyJwt：过期与坏载荷（签名对、载荷不是 JSON）', () => {
  assert.deepEqual(verifyJwt(signJwt({ sub: 'u1' }, SECRET, { expiresInSec: -10 }), SECRET), { ok: false, error: 'expired' });
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from('not json').toString('base64url');
  const s = nodeCrypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url');
  assert.deepEqual(verifyJwt(`${h}.${p}.${s}`, SECRET), { ok: false, error: 'bad_payload' });
});

test('deriveTokenSecret：32 字节；同根同标签稳定，换标签或换根就是另一把；派生密钥签的 JWT 根密钥验不过', () => {
  const hex = (k) => Buffer.from(k).toString('hex');
  const a = deriveTokenSecret(SECRET, 'gedo-email-unsubscribe-token-v1');
  assert.equal(Buffer.from(a).length, 32);
  assert.equal(hex(deriveTokenSecret(SECRET, 'gedo-email-unsubscribe-token-v1')), hex(a));
  assert.notEqual(hex(deriveTokenSecret(SECRET, 'gedo-email-unsubscribe-token-v2')), hex(a));
  assert.notEqual(hex(deriveTokenSecret(`${SECRET}x`, 'gedo-email-unsubscribe-token-v1')), hex(a));
  const derivedSigned = signJwt({ sub: 'u1', scope: 'email_unsub' }, a);
  assert.equal(verifyJwt(derivedSigned, a).ok, true);
  assert.deepEqual(verifyJwt(derivedSigned, SECRET), { ok: false, error: 'bad_signature' });
});

test('hashPassword / verifyPassword：scrypt 对象形状、比对、拒绝别的 algo；形状谓词与按值比较', () => {
  const stored = hashPassword('correct horse battery');
  assert.equal(stored.algo, 'scrypt');
  assert.ok(isPasswordHash(stored));
  assert.equal(verifyPassword('correct horse battery', stored), true);
  assert.equal(verifyPassword('wrong', stored), false);
  assert.equal(verifyPassword('correct horse battery', null), false);
  assert.equal(verifyPassword('correct horse battery', { ...stored, algo: 'bcrypt' }), false);
  // 同一个盐 → 同一个哈希（可复算）；不同盐 → 不同
  assert.equal(hashPassword('x', Buffer.from(stored.salt, 'base64')).hash, hashPassword('x', Buffer.from(stored.salt, 'base64')).hash);
  assert.notEqual(hashPassword('x').hash, hashPassword('x').hash);
  assert.equal(isPasswordHash('scrypt$...'), false);
  assert.equal(isPasswordHash({ algo: 'scrypt', salt: '', hash: 'h' }), false);
  assert.equal(passwordHashEquals(stored, JSON.parse(JSON.stringify(stored))), true);
  assert.equal(passwordHashEquals(stored, hashPassword('correct horse battery')), false);
  assert.equal(passwordHashEquals(stored, null), false);
});

test('encryptSecret / decryptSecret：往返、空值、篡改；配上 EXTERNAL_CHAT_ENC_KEY 后老密文仍读得出（Q19）', async () => {
  await withEnv({ JWT_SECRET: 'enc-test-root', EXTERNAL_CHAT_ENC_KEY: undefined, NODE_ENV: undefined }, async () => {
    assert.equal(encryptSecret(null), null);
    assert.equal(encryptSecret(''), '');
    assert.equal(decryptSecret(null), null);
    assert.equal(decryptSecret(''), '');
    const legacy = encryptSecret('app-password-1');
    assert.notEqual(legacy, 'app-password-1');
    assert.equal(decryptSecret(legacy), 'app-password-1');
    assert.notEqual(encryptSecret('app-password-1'), legacy, '随机 iv：同明文两次密文不同');
    const buf = Buffer.from(legacy, 'base64');
    buf[buf.length - 1] ^= 0x01;
    assert.throws(() => decryptSecret(buf.toString('base64')), /invalid or tampered/);
    assert.throws(() => decryptSecret('AAAA'), /invalid or tampered/);

    const dedicated = nodeCrypto.randomBytes(32).toString('base64');
    await withEnv({ EXTERNAL_CHAT_ENC_KEY: dedicated }, () => {
      assert.equal(decryptSecret(legacy), 'app-password-1', '老钥匙回退');
      const fresh = encryptSecret('app-password-2');
      assert.equal(decryptSecret(fresh), 'app-password-2');
      // 专用钥匙封的，拿掉专用钥匙就读不出（只剩老钥匙）
      return withEnv({ EXTERNAL_CHAT_ENC_KEY: undefined }, () => assert.throws(() => decryptSecret(fresh), /invalid or tampered/));
    });
  });
});

test('maskSecret / PAT / 不透明令牌 / 数字码 / id', () => {
  assert.equal(maskSecret(null), null);
  assert.equal(maskSecret('short'), '****');
  assert.equal(maskSecret('abcdefghijklmnop'), 'ab****mnop');

  const pat = generatePatToken();
  assert.match(pat, /^gedo_pat_[A-Za-z0-9_-]{43}$/);
  assert.match(hashPatToken(pat), /^[0-9a-f]{64}$/);
  assert.equal(hashPatToken(pat), hashPatToken(pat));
  assert.equal(hashPatToken(pat), nodeCrypto.createHash('sha256').update(pat).digest('hex'));

  const tok = randomToken();
  assert.match(tok, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(randomToken(16).length, 22);
  assert.equal(hashToken(tok), nodeCrypto.createHash('sha256').update(tok).digest('hex'));
  assert.equal(hashToken(undefined), hashToken(''));

  assert.match(randomNumericCode(), /^\d{6}$/);
  assert.match(randomNumericCode(4), /^\d{4}$/);
  assert.match(randomNumericCode(12), /^\d{10}$/, '上限 10 位');
  assert.match(randomNumericCode(2), /^\d{4}$/, '下限 4 位');
  assert.match(randomNumericCode('nope'), /^\d{6}$/);

  assert.match(randomId(), /^[0-9a-f-]{36}$/);
  const iso = nowIso();
  assert.equal(new Date(iso).toISOString(), iso, 'ISO 往返');
});

test('opaqueUserRef：同人同用途稳定、22 位；换用途 / 换人 / 换 JWT_SECRET 都是另一串', async () => {
  await withEnv({ JWT_SECRET: 'root-a' }, async () => {
    const a = opaqueUserRef('user-1', 'exec:openclaw');
    assert.equal(a.length, 22);
    assert.equal(opaqueUserRef('user-1', 'exec:openclaw'), a);
    assert.notEqual(opaqueUserRef('user-1', 'exec:other'), a);
    assert.notEqual(opaqueUserRef('user-2', 'exec:openclaw'), a);
    await withEnv({ JWT_SECRET: 'root-b' }, () => assert.notEqual(opaqueUserRef('user-1', 'exec:openclaw'), a));
  });
});
