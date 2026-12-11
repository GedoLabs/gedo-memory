// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/totp.mjs：RFC 6238 TOTP（SHA-1 / 6 位 / 30 秒）与恢复码。向量用 RFC 6238 附录 B（SHA-1 列取后 6 位）
 * 与 RFC 4226 附录 D。改写自旧树 test/account-security.test.mjs「TOTP 与恢复码」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  base32Decode, base32Encode, generateRecoveryCodes, generateTotpSecret, hashRecoveryCode, looksLikeRecoveryCode,
  normalizeRecoveryCode, otpauthUrl, totpCode, totpCounter, verifyTotp,
} from '../../identity/totp.mjs';
import { RECOVERY_CODE_COUNT } from '../../identity/rules.mjs';

const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));

test('base32：RFC 4648 往返，解码忽略空格 / 连字符 / 填充与大小写，坏字符抛', () => {
  assert.equal(RFC_SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');   // gitleaks:allow —— RFC 6238 公开测试向量，不是密钥
  assert.equal(base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI');
  assert.equal(base32Decode('MZXW6YTBOI======').toString(), 'foobar');
  assert.equal(base32Decode('mzxw 6ytb-oi').toString(), 'foobar');
  assert.throws(() => base32Decode('MZXW6YTB0I'), /invalid base32/);
  const secret = generateTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/, '160 位 → 32 个 base32 字符');
  assert.equal(base32Decode(secret).length, 20);
});

test('RFC 6238 / RFC 4226 向量', () => {
  assert.equal(totpCode(RFC_SECRET, 59 * 1000), '287082');
  assert.equal(totpCode(RFC_SECRET, 1111111109 * 1000), '081804');
  assert.equal(totpCode(RFC_SECRET, 1234567890 * 1000), '005924');
  assert.equal(totpCode(RFC_SECRET, 0), '755224', 'HOTP counter 0');
  assert.equal(totpCode(RFC_SECRET, 60 * 1000), '359152', 'HOTP counter 2');
  assert.equal(totpCounter(59 * 1000), 1);
  assert.equal(totpCounter(60 * 1000), 2);
});

test('verifyTotp：前后各容一个时间片；用过的时间片不能再用；格式 / 密钥不对不认', () => {
  const now = 1_700_000_000_000;
  const code = totpCode(RFC_SECRET, now);
  const r = verifyTotp(RFC_SECRET, code, { nowMs: now });
  assert.deepEqual(r, { ok: true, counter: totpCounter(now) });
  assert.equal(verifyTotp(RFC_SECRET, code, { nowMs: now, lastCounter: r.counter }).ok, false, '重放');
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, now - 30_000), { nowMs: now }).ok, true, '上一片');
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, now + 30_000), { nowMs: now }).ok, true, '下一片');
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, now - 90_000), { nowMs: now }).ok, false, '三片前');
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, now - 30_000), { nowMs: now, window: 0 }).ok, false, 'window=0 只认当片');
  assert.equal(verifyTotp(RFC_SECRET, `${code.slice(0, 3)} ${code.slice(3)}`, { nowMs: now }).ok, true, '中间的空格忽略');
  assert.equal(verifyTotp(RFC_SECRET, '12345', { nowMs: now }).ok, false);
  assert.equal(verifyTotp(RFC_SECRET, '', { nowMs: now }).ok, false);
  assert.equal(verifyTotp('not base32 0189', code, { nowMs: now }).ok, false);
  assert.equal(verifyTotp(base32Encode(Buffer.from('another secret here!')), code, { nowMs: now }).ok, false);
});

test('otpauth 链接：发行方 Gedo、账号是邮箱、SHA1 / 6 位 / 30 秒', () => {
  assert.equal(
    otpauthUrl({ secret: 'JBSWY3DPEHPK3PXP', account: 'a@b.co' }),
    'otpauth://totp/Gedo:a%40b.co?secret=JBSWY3DPEHPK3PXP&issuer=Gedo&algorithm=SHA1&digits=6&period=30',
  );
  assert.ok(otpauthUrl({ secret: 'X', account: 'a@b.co', issuer: 'Gedo Dev' }).startsWith('otpauth://totp/Gedo%20Dev:a%40b.co?'));
});

test('恢复码：10 个、xxxxx-xxxxx、去掉易混字符；哈希不认大小写与连字符；像不像恢复码', () => {
  const { codes, hashes } = generateRecoveryCodes();
  assert.equal(codes.length, RECOVERY_CODE_COUNT);
  assert.equal(hashes.length, RECOVERY_CODE_COUNT);
  for (const c of codes) assert.match(c, /^[a-hj-km-np-z2-9]{5}-[a-hj-km-np-z2-9]{5}$/);
  assert.equal(new Set(codes).size, RECOVERY_CODE_COUNT);
  assert.equal(hashRecoveryCode(codes[0].toUpperCase().replace('-', ' ')), hashes[0]);
  assert.equal(normalizeRecoveryCode(' AB-cd 23 '), 'abcd23');
  assert.match(hashes[0], /^[0-9a-f]{64}$/);
  assert.equal(looksLikeRecoveryCode(codes[0]), true);
  assert.equal(looksLikeRecoveryCode('123456'), false);
  assert.equal(looksLikeRecoveryCode('2345678923'), false, '10 位纯数字不算');
  assert.equal(looksLikeRecoveryCode('abcde-fgh'), false, '位数不够');
  assert.equal(generateRecoveryCodes(3).codes.length, 3);
});
