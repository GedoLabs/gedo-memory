// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 短信验证码的我们这一层：国家白名单、发送频率、「这个码是为哪件事发的」。
 *
 * 码本身（生成、10 分钟过期、单码 5 次）由 lib/sms/verify.mjs 背后的 Twilio Verify 执行；这里在它前面再挡一层，
 * 挡住的请求不花钱。Twilio 一个号码同一时间只有一条在途验证，所以「为哪件事发的」按（账号, 号码）记一份：
 * 后发的覆盖先发的，校验时用途必须对得上——绑定新号码时发的码，不能拿去过两步验证。
 *
 * 进程内状态，同 login-guard.mjs 的取舍。
 */
import { checkVerification, isSmsAvailable, startVerification } from '../comms/sms/verify.mjs';
import { isSmsCountryAllowed } from './phone.mjs';
import {
  SMS_CODE_MAX_ATTEMPTS, SMS_CODE_TTL_MS, SMS_IP_PER_HOUR, SMS_PHONE_COOLDOWN_MS, SMS_PHONE_PER_DAY,
  SMS_PHONE_PER_HOUR, SMS_USER_PER_DAY,
} from './rules.mjs';

/** 短信验证码的用途。新增用途先加在这里。 */
export const PHONE_CODE_PURPOSES = Object.freeze(['phone_bind', 'mfa_login', 'step_up']);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const pending = new Map();    // `${userId}|${e164}` → { purpose, at, attempts }
const phoneSends = new Map(); // e164 → number[]
const userSends = new Map();  // userId → number[]
const ipSends = new Map();    // ip → number[]

function recent(map, key, windowMs, now) {
  const hits = (map.get(key) || []).filter((t) => now - t < windowMs);
  map.set(key, hits);
  return hits;
}

/**
 * 发码。
 * @param {{ userId: string, e164: string, country: string, purpose: string, ip?: string, lang?: string }} args
 * @returns {Promise<{ ok: true, expires_in: number, resend_after: number }
 *   | { ok: false, status: number, error: string, retry_after?: number }>}
 */
export async function sendPhoneCode({ userId, e164, country, purpose, ip = 'unknown', lang = 'en' }) {
  if (!PHONE_CODE_PURPOSES.includes(purpose)) return { ok: false, status: 400, error: 'invalid_purpose' };
  if (!isSmsAvailable()) return { ok: false, status: 503, error: 'sms_unavailable' };
  if (!isSmsCountryAllowed(country)) return { ok: false, status: 400, error: 'country_not_supported' };
  const now = Date.now();

  const byPhoneDay = recent(phoneSends, e164, DAY, now);
  const last = byPhoneDay[byPhoneDay.length - 1];
  if (last && now - last < SMS_PHONE_COOLDOWN_MS) {
    return { ok: false, status: 429, error: 'cooldown', retry_after: Math.ceil((SMS_PHONE_COOLDOWN_MS - (now - last)) / 1000) };
  }
  const byPhoneHour = byPhoneDay.filter((t) => now - t < HOUR);
  if (byPhoneHour.length >= SMS_PHONE_PER_HOUR || byPhoneDay.length >= SMS_PHONE_PER_DAY) {
    return { ok: false, status: 429, error: 'rate_limited' };
  }
  if (recent(userSends, userId, DAY, now).length >= SMS_USER_PER_DAY) return { ok: false, status: 429, error: 'rate_limited' };
  if (recent(ipSends, ip, HOUR, now).length >= SMS_IP_PER_HOUR) return { ok: false, status: 429, error: 'rate_limited' };

  const r = await startVerification({ to: e164, lang });
  if (!r.ok) {
    const status = r.error === 'invalid_phone' || r.error === 'sms_country_blocked' ? 400
      : r.error === 'sms_rate_limited' ? 429
        : r.error === 'sms_unavailable' ? 503 : 502;
    const error = r.error === 'sms_country_blocked' ? 'country_not_supported'
      : r.error === 'sms_rate_limited' ? 'rate_limited' : r.error;
    return { ok: false, status, error };
  }
  ensureSweep();
  phoneSends.get(e164).push(now);
  userSends.get(userId).push(now);
  ipSends.get(ip).push(now);
  pending.set(`${userId}|${e164}`, { purpose, at: now, attempts: 0 });
  return { ok: true, expires_in: Math.floor(SMS_CODE_TTL_MS / 1000), resend_after: Math.floor(SMS_PHONE_COOLDOWN_MS / 1000) };
}

/**
 * 校验。用途必须与最近一次发码对得上。
 * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string }>}
 */
export async function checkPhoneCode({ userId, e164, purpose, code }) {
  const key = `${userId}|${e164}`;
  const p = pending.get(key);
  if (!String(code || '').trim()) return { ok: false, status: 400, error: 'code_required' };
  if (!p || p.purpose !== purpose || Date.now() - p.at > SMS_CODE_TTL_MS) {
    return { ok: false, status: 400, error: 'expired_code' };
  }
  if (p.attempts >= SMS_CODE_MAX_ATTEMPTS) return { ok: false, status: 400, error: 'too_many_attempts' };
  const r = await checkVerification({ to: e164, code });
  if (r.ok) {
    pending.delete(key);
    return { ok: true };
  }
  if (r.error === 'invalid_code') {
    p.attempts += 1;
    return { ok: false, status: 400, error: p.attempts >= SMS_CODE_MAX_ATTEMPTS ? 'too_many_attempts' : 'invalid_code' };
  }
  if (r.error === 'expired_code' || r.error === 'too_many_attempts') pending.delete(key);
  const status = r.error === 'sms_unavailable' ? 503 : r.error === 'sms_check_failed' ? 502 : 400;
  return { ok: false, status, error: r.error };
}

// 绑号码那两个接口按账号限次：它们会回「这个号码已绑别的账号」，不限就能拿一个账号批量探测手机号是不是 Gedo 用户。
// 正常人绑一次号码点不了几下；一小时 20 次只挡脚本。
const PHONE_ATTEMPTS_PER_HOUR = 20;
const phoneAttempts = new Map(); // userId → number[]
export function phoneAttemptAllow(userId) {
  ensureSweep();
  const now = Date.now();
  const hits = recent(phoneAttempts, userId, HOUR, now);
  if (hits.length >= PHONE_ATTEMPTS_PER_HOUR) return false;
  hits.push(now);
  return true;
}

/** 只给测试用（连清扫定时器一起停，下次记账再起） */
export function _resetPhoneOtpForTests() {
  pending.clear(); phoneSends.clear(); userSends.clear(); ipSends.clear(); phoneAttempts.clear();
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
}

// 内核规矩：import 期不起定时器——第一次记账时才起（unref，不拖住进程退出）。
let sweepTimer = null;
function sweep() {
  const now = Date.now();
  for (const [k, p] of pending) if (now - p.at > SMS_CODE_TTL_MS) pending.delete(k);
  for (const m of [phoneSends, userSends]) for (const [k, hits] of m) if (hits.every((t) => now - t >= DAY)) m.delete(k);
  for (const m of [ipSends, phoneAttempts]) for (const [k, hits] of m) if (hits.every((t) => now - t >= HOUR)) m.delete(k);
}
function ensureSweep() {
  if (sweepTimer) return;
  sweepTimer = setInterval(sweep, 10 * 60 * 1000);
  sweepTimer.unref?.();
}
