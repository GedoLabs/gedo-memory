// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 验证器 App 的一次性密码（RFC 6238 TOTP：SHA-1、6 位、30 秒）与恢复码。
 *
 * 没引 otplib：算法就是一个 HMAC，三十行，引一个包反而要多盯一份供应链。
 * Google Authenticator / 1Password / Authy / 微软验证器都只认 SHA-1 + 6 位 + 30 秒这一组，别改。
 */
import crypto from 'node:crypto';
import { RECOVERY_CODE_COUNT } from './rules.mjs';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SEC = 30;
const DIGITS = 6;

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 新密钥：160 位（RFC 4226 推荐长度），base32 */
export function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function hotp(secretBuf, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const offset = mac[mac.length - 1] & 0xf;
  const bin = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

export function totpCounter(nowMs = Date.now()) {
  return Math.floor(nowMs / 1000 / STEP_SEC);
}

/** 某个时刻的码（测试与走查用） */
export function totpCode(secretB32, nowMs = Date.now()) {
  return hotp(base32Decode(secretB32), totpCounter(nowMs));
}

/**
 * 校验：前后各容一个时间片（手机时钟差 30 秒以内都认）。
 * `lastCounter` 是这个密钥上一次用掉的时间片——同一个码（或更早的码）不能再用第二次。
 * @returns {{ ok: true, counter: number } | { ok: false }}
 */
export function verifyTotp(secretB32, code, { lastCounter = -1, nowMs = Date.now(), window = 1 } = {}) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return { ok: false };
  let secret;
  try { secret = base32Decode(secretB32); } catch { return { ok: false }; }
  const now = totpCounter(nowMs);
  for (let d = -window; d <= window; d++) {
    const counter = now + d;
    if (counter <= lastCounter) continue;
    const want = Buffer.from(hotp(secret, counter));
    if (crypto.timingSafeEqual(want, Buffer.from(c))) return { ok: true, counter };
  }
  return { ok: false };
}

/** 给验证器 App 的那条链接（二维码就是它）。账号名用邮箱，发行方写 Gedo。 */
export function otpauthUrl({ secret, account, issuer = 'Gedo' }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(String(account || ''))}`;
  const q = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_SEC) });
  return `otpauth://totp/${label}?${q.toString()}`;
}

// ── 恢复码：10 个、每个 10 位（xxxxx-xxxxx），一次性，只存哈希 ───────────────
// 字母表去掉了容易看错的 0 o 1 l i
const RC_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function normalizeRecoveryCode(code) {
  return String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function hashRecoveryCode(code) {
  return crypto.createHash('sha256').update(`gedo-rc:${normalizeRecoveryCode(code)}`).digest('hex');
}

/** @returns {{ codes: string[], hashes: string[] }} codes 只回给用户这一次 */
export function generateRecoveryCodes(n = RECOVERY_CODE_COUNT) {
  const codes = [];
  for (let i = 0; i < n; i++) {
    let s = '';
    for (let j = 0; j < 10; j++) s += RC_ALPHABET[crypto.randomInt(0, RC_ALPHABET.length)];
    codes.push(`${s.slice(0, 5)}-${s.slice(5)}`);
  }
  return { codes, hashes: codes.map(hashRecoveryCode) };
}

/** 看起来像恢复码（而不是 6 位数字码）：给登录第二步的「一个输入框认两种码」用。 */
export function looksLikeRecoveryCode(code) {
  return normalizeRecoveryCode(code).length === 10 && !/^\d+$/.test(normalizeRecoveryCode(code));
}
