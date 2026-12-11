// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 短信验证码通道：Twilio Verify + 本机开发用的 dev 驱动。
 *
 * 形状是「发起验证 / 校验验证」，不是「发一条短信」：Twilio Verify 自己生成、保管、过期、限次验证码，
 * 我们不存明码。换服务商（Prelude / Plivo …）只换这里的驱动。我们自己这层的频率、国家白名单、
 * 「这个码是给哪个用途发的」在 security/phone-otp.mjs。
 *
 * Env:
 *   SMS_PROVIDER              twilio | dev（不设＝没有短信通道，接口回 503 sms_unavailable）
 *   TWILIO_VERIFY_SERVICE_SID VA…（Verify 服务）
 *   TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET   推荐；或 TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN
 *   TWILIO_PROXY_URL          可选，只认显式设置（同 RESEND_PROXY_URL：不继承 HTTPS_PROXY，
 *                             免得本机的系统代理把生产请求带歪）
 *
 * dev 驱动把验证码打在 backend 日志里（`[sms:dev]`），**生产环境拒用**：NODE_ENV=production 时
 * SMS_PROVIDER=dev 等于没配。申请与配置步骤。
 */
import crypto from 'node:crypto';
import { fetch as undiciFetch } from 'undici';
import { makeProxyAgent } from '../../llm/proxy.mjs';
import { SMS_CODE_MAX_ATTEMPTS, SMS_CODE_TTL_MS } from '../../identity/rules.mjs';
import { redactPhone } from '../../identity/phone.mjs';

const TWILIO_VERIFY_BASE = 'https://verify.twilio.com/v2';
const TIMEOUT_MS = 10_000;

let testDriver = null;

/** 这次进程用哪个驱动；null＝没有短信通道。 */
export function smsProviderName() {
  if (testDriver) return 'test';
  const p = String(process.env.SMS_PROVIDER || '').trim().toLowerCase();
  if (p === 'twilio') return twilioConfigured() ? 'twilio' : null;
  if (p === 'dev') return process.env.NODE_ENV === 'production' ? null : 'dev';
  return null;
}

export function isSmsAvailable() {
  return smsProviderName() !== null;
}

function twilioConfigured() {
  return Boolean(process.env.TWILIO_VERIFY_SERVICE_SID && twilioAuth());
}

function twilioAuth() {
  const keySid = process.env.TWILIO_API_KEY_SID;
  const keySecret = process.env.TWILIO_API_KEY_SECRET;
  if (keySid && keySecret) return `${keySid}:${keySecret}`;
  const acct = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (acct && token) return `${acct}:${token}`;
  return null;
}

let _dispatcher;
let _dispatcherInit = false;
function dispatcher() {
  if (_dispatcherInit) return _dispatcher;
  _dispatcherInit = true;
  const proxy = String(process.env.TWILIO_PROXY_URL || '').trim();
  _dispatcher = proxy ? makeProxyAgent(proxy) : undefined;
  return _dispatcher;
}

/** Twilio Verify 的语言：我们的账号语言 → 它的 locale。 */
function twilioLocale(lang) {
  const l = String(lang || '').toLowerCase();
  if (l.startsWith('zh')) return 'zh-CN';
  if (l.startsWith('ja')) return 'ja';
  return 'en';
}

async function twilioPost(path, form) {
  const auth = Buffer.from(twilioAuth() || '').toString('base64');
  const res = await undiciFetch(`${TWILIO_VERIFY_BASE}${path}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    dispatcher: dispatcher(),
  });
  let json = null;
  try { json = await res.json(); } catch { /* 非 JSON 回包按失败处理 */ }
  return { status: res.status, json };
}

const twilioDriver = {
  async start({ to, lang }) {
    const sid = process.env.TWILIO_VERIFY_SERVICE_SID;
    const r = await twilioPost(`/Services/${encodeURIComponent(sid)}/Verifications`, {
      To: to, Channel: 'sms', Locale: twilioLocale(lang),
    });
    if (r.status >= 200 && r.status < 300) return { ok: true };
    const code = Number(r.json?.code) || 0;
    // https://www.twilio.com/
    if (code === 60200 || code === 60205 || code === 21211 || code === 21614) return { ok: false, error: 'invalid_phone', provider_code: code };
    if (code === 60410 || code === 60605 || code === 60220) return { ok: false, error: 'sms_country_blocked', provider_code: code };
    if (code === 60203 || r.status === 429) return { ok: false, error: 'sms_rate_limited', provider_code: code };
    return { ok: false, error: 'sms_send_failed', provider_code: code || r.status };
  },
  async check({ to, code }) {
    const sid = process.env.TWILIO_VERIFY_SERVICE_SID;
    const r = await twilioPost(`/Services/${encodeURIComponent(sid)}/VerificationCheck`, { To: to, Code: code });
    if (r.status === 200) {
      return r.json?.status === 'approved' ? { ok: true } : { ok: false, error: 'invalid_code' };
    }
    const pc = Number(r.json?.code) || 0;
    // 20404：这条验证不存在了（过期 / 已用过 / 错满次数被作废）
    if (r.status === 404 || pc === 20404) return { ok: false, error: 'expired_code' };
    if (pc === 60202 || r.status === 429) return { ok: false, error: 'too_many_attempts' };
    return { ok: false, error: 'sms_check_failed', provider_code: pc || r.status };
  },
};

// ── dev：本机开发与测试。码只在进程内存里（存哈希），日志里打明码。────────────────
const devCodes = new Map(); // e164 → { hash, expiresAt, attempts }
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
let devLast = new Map();    // e164 → 明码（只给测试读）

const devDriver = {
  async start({ to }) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    devCodes.set(to, { hash: hash(code), expiresAt: Date.now() + SMS_CODE_TTL_MS, attempts: 0 });
    devLast.set(to, code);
    console.log(`[sms:dev] verification code for ${redactPhone(to)}: ${code}`);
    return { ok: true };
  },
  async check({ to, code }) {
    const row = devCodes.get(to);
    if (!row || row.expiresAt < Date.now()) return { ok: false, error: 'expired_code' };
    if (row.attempts >= SMS_CODE_MAX_ATTEMPTS) return { ok: false, error: 'too_many_attempts' };
    if (row.hash !== hash(String(code || '').trim())) {
      row.attempts += 1;
      if (row.attempts >= SMS_CODE_MAX_ATTEMPTS) { devCodes.delete(to); return { ok: false, error: 'too_many_attempts' }; }
      return { ok: false, error: 'invalid_code' };
    }
    devCodes.delete(to);
    return { ok: true };
  },
};

function driver() {
  if (testDriver) return testDriver;
  const name = smsProviderName();
  if (name === 'twilio') return twilioDriver;
  if (name === 'dev') return devDriver;
  return null;
}

/**
 * 给这个号码发一个验证码。
 * @param {{ to: string, lang?: string }} args  to 是 E.164
 * @returns {Promise<{ ok: true } | { ok: false, error: string, provider_code?: number }>}
 */
export async function startVerification({ to, lang = 'en' }) {
  const d = driver();
  if (!d) return { ok: false, error: 'sms_unavailable' };
  try {
    const r = await d.start({ to, lang });
    if (!r.ok) console.warn(`[sms] start failed for ${redactPhone(to)}: ${r.error}${r.provider_code ? ` (${r.provider_code})` : ''}`);
    return r;
  } catch (e) {
    console.warn(`[sms] start threw for ${redactPhone(to)}:`, e?.message || e);
    return { ok: false, error: 'sms_send_failed' };
  }
}

/**
 * 校验用户输入的码。
 * @returns {Promise<{ ok: true } | { ok: false, error: 'invalid_code'|'expired_code'|'too_many_attempts'|'sms_unavailable'|'sms_check_failed' }>}
 */
export async function checkVerification({ to, code }) {
  const d = driver();
  if (!d) return { ok: false, error: 'sms_unavailable' };
  const c = String(code || '').trim();
  if (!/^\d{4,10}$/.test(c)) return { ok: false, error: 'invalid_code' };
  try {
    return await d.check({ to, code: c });
  } catch (e) {
    console.warn(`[sms] check threw for ${redactPhone(to)}:`, e?.message || e);
    return { ok: false, error: 'sms_check_failed' };
  }
}

/** 只给测试用：换一个驱动（null 还原）。 */
export function _setSmsDriverForTests(d) {
  testDriver = d;
}

/** 只给测试 / 本机走查用：dev 驱动最近一次发给这个号码的明码。 */
export function _devLastCode(to) {
  return devLast.get(to) || null;
}

/** 只给测试用：清空 dev 驱动的内存。 */
export function _resetDevSmsForTests() {
  devCodes.clear();
  devLast = new Map();
}
