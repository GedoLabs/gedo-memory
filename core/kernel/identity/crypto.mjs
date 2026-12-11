// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import crypto from 'node:crypto';

export function nowIso() {
  return new Date().toISOString();
}

export function randomId() {
  return crypto.randomUUID();
}

export function hashPassword(password, salt = crypto.randomBytes(16)) {
  const derivedKey = crypto.scryptSync(password, salt, 32);
  return {
    algo: 'scrypt',
    salt: salt.toString('base64'),
    hash: derivedKey.toString('base64'),
  };
}

export function verifyPassword(password, stored) {
  if (!stored || stored.algo !== 'scrypt') return false;
  const salt = Buffer.from(stored.salt, 'base64');
  const derivedKey = crypto.scryptSync(password, salt, 32);
  const a = Buffer.from(stored.hash, 'base64');
  const b = Buffer.from(derivedKey.toString('base64'), 'base64');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// hashPassword() 的返回是**对象** { algo, salt, hash }，不是字符串——这两个谓词
// 把这条形状知识收口在产出方本地。旁路副本（Redis 凭证缓存、补偿队列、回填脚本）
// 一律经此判形/比对：写侧曾误用 `typeof === 'string'` 校验，导致缓存永远写不进去；
// 比对侧曾用 `===` 直接比两个对象，引用比较恒不相等。两处都是静默失效。

/** 是否为 hashPassword() 的合法产出形状（不锁定具体 algo，留算法迁移余地）。 */
export function isPasswordHash(value) {
  if (!value || typeof value !== 'object') return false;
  return ['algo', 'salt', 'hash'].every((k) => typeof value[k] === 'string' && value[k].length > 0);
}

/**
 * 按值比较两个密码哈希（JSON 往返后仍成立）。
 * 用途是一致性对账（库 vs 缓存），不是认证比对，故无需常数时间。
 */
export function passwordHashEquals(a, b) {
  if (!a || !b) return false;
  if (!isPasswordHash(a) || !isPasswordHash(b)) return false;
  return a.algo === b.algo && a.salt === b.salt && a.hash === b.hash;
}

// ── PAT（个人访问令牌，能力开放 E2）────────────────────────────────────────
// 高熵随机串仅存 sha256（无需加盐慢哈希）；明文只在创建响应回显一次。

export function generatePatToken() {
  return `gedo_pat_${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashPatToken(token) {
  return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
}

// ── Opaque single-use tokens (password reset)─────────────────────────────────
// High-entropy random string; only the sha256 is stored, plaintext lives solely
// in the emailed link. Reuse hashToken for lookup.

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
}

// ── Numeric verification codes (signup / email change / password change)──────
// Short by design (typed by hand), so the safety comes from the surrounding
// policy: short TTL, attempt cap, per-email/IP rate limit. Only sha256 stored.

export function randomNumericCode(digits = 6) {
  const n = Math.max(4, Math.min(10, Number(digits) || 6));
  const max = 10 ** n;
  return String(crypto.randomInt(0, max)).padStart(n, '0');
}

function base64url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64urlJson(obj) {
  return base64url(Buffer.from(JSON.stringify(obj)));
}

export function signJwt(payload, secret, { expiresInSec = 60 * 60 * 24 * 7 } = {}) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = { ...payload, iat: now, exp: now + expiresInSec };
  const h = base64urlJson(header);
  const p = base64urlJson(fullPayload);
  const input = `${h}.${p}`;
  const sig = crypto.createHmac('sha256', secret).update(input).digest();
  return `${input}.${base64url(sig)}`;
}

export function verifyJwt(token, secret) {
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, error: 'bad_token' };
  const [h, p, s] = parts;
  const input = `${h}.${p}`;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(input)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  // 常量时间比对：签名对不对，不该能从「比到第几位才不一样」里量出来。
  const want = Buffer.from(expected);
  const got = Buffer.from(s);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return { ok: false, error: 'bad_signature' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return { ok: false, error: 'bad_payload' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && now > payload.exp) return { ok: false, error: 'expired' };
  return { ok: true, payload };
}

/**
 * 给某一类令牌从根密钥派生它自己的签名密钥（HKDF-SHA256，32 字节）。
 *
 * 同根的 HS256 JWT 彼此验得过签名，区分它们就只剩「谁记得去看 claim」——退订 token 被会话守卫
 * 当成完整会话放行（2026-09-30）正是这么来的。派生密钥把签名空间分开：**默认失败的方向是拒绝**。
 * 新增一种 JWT 一律先派生再签，`label` 写清用途并带版本号；会话 token 是唯一直接用根密钥的。
 * （mcp/oauth-server.mjs 的 mcpTokenSecret 是同一做法，先于本函数存在，参数一致。）
 */
export function deriveTokenSecret(rootSecret, label) {
  return crypto.hkdfSync('sha256', Buffer.from(String(rootSecret)), Buffer.alloc(0), Buffer.from(String(label)), 32);
}

/**
 * 对外的不透明用户引用：给外部执行方的会话键这类「要认得出是同一个人、
 * 但不该知道是谁」的地方用它，**不用 users[].id**（那是我们自己的主键，出了进程就收不回来）。
 * 同一个人、同一个用途永远同一串；不同用途互不相关；没有密钥反推不回去。换了 JWT_SECRET 会整体换一批——
 * 对方那边只是「换了一个新会话」，不影响任何我们自己的数据。
 * @param {string} userId
 * @param {string} purpose 用途，如 `exec:openclaw`（会话键）
 */
export function opaqueUserRef(userId, purpose) {
  const root = process.env.JWT_SECRET || 'gedo-dev-insecure-jwt-secret';
  const key = deriveTokenSecret(root, 'opaque-user-ref/v1');
  return crypto.createHmac('sha256', key).update(`${purpose}:${userId}`).digest('base64url').slice(0, 22);
}

// ── 对称加密（AES-256-GCM）用于外部对话服务凭据存储 ──────────────────────────
// 密文自包含格式：base64(iv[12] || tag[16] || ciphertext)
// 密钥优先取 EXTERNAL_CHAT_ENC_KEY（base64 编码 32 字节），缺省派生自 sha256(JWT_SECRET).slice(0,32)

/** 没配 EXTERNAL_CHAT_ENC_KEY 时的老钥匙：配上专用钥匙之后，之前写下的密文靠它读（下次写就换新钥匙封）。 */
function _legacyEncKey() {
  const jwtSecret = process.env.JWT_SECRET || 'gedo-dev-insecure-jwt-secret';
  return crypto.createHash('sha256').update(jwtSecret).digest().subarray(0, 32);
}

function _resolveEncKey() {
  const envKey = process.env.EXTERNAL_CHAT_ENC_KEY;
  if (envKey) {
    const buf = Buffer.from(envKey, 'base64');
    if (buf.length === 32) return buf;
  }
  const jwtSecret = process.env.JWT_SECRET || 'gedo-dev-insecure-jwt-secret';
  const derived = crypto.createHash('sha256').update(jwtSecret).digest();
  if (process.env.NODE_ENV === 'production' && !envKey) {
    console.warn('[crypto] EXTERNAL_CHAT_ENC_KEY 未配置，生产环境应独立配置加密密钥');
  }
  return derived.subarray(0, 32);
}

export function encryptSecret(plaintext) {
  if (plaintext == null) return null;
  const str = String(plaintext);
  if (str === '') return '';
  const key = _resolveEncKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decryptSecret(ciphertext) {
  if (ciphertext == null) return null;
  if (ciphertext === '') return '';
  try {
    const buf = Buffer.from(ciphertext, 'base64');
    if (buf.length < 28) throw new Error('ciphertext too short');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const primary = _resolveEncKey();
    const legacy = _legacyEncKey();
    // 专用钥匙优先；对不上再试老钥匙（Q19：配上 EXTERNAL_CHAT_ENC_KEY 那天，库里已有的密文不该当场读不出来）
    for (const key of primary.equals(legacy) ? [primary] : [primary, legacy]) {
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
      } catch { /* 下一把 */ }
    }
    throw new Error('no key matched');
  } catch (err) {
    throw new Error('decryptSecret: ciphertext invalid or tampered');
  }
}

export function maskSecret(plaintext) {
  if (plaintext == null) return null;
  const str = String(plaintext);
  if (str.length < 8) return '****';
  return `${str.slice(0, 2)}****${str.slice(-4)}`;
}























