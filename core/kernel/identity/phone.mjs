// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 账号手机号的归一化与展示。
 *
 * 只认下表里的国家，不引第三方号码库：我们只往白名单国家发短信，表外的号码本来就发不了。
 * 校验只到「区号对、位数对」——号码真不真、是不是手机，由短信验证码说了算。
 *
 * 分身电话那边的 normalizeE164（call/persona-phone.mjs）是来电号码的口径（北美优先、匿名来电回空串），
 * 和这里不是一回事，别合并。
 */
import { SMS_DEFAULT_COUNTRIES } from './rules.mjs';

/**
 * ISO 两位码 → { cc 国家区号, min/max 本国号码位数（不含区号与长途前缀 0）, trunk 本国写法是否带前缀 0 }
 * 位数取宽：宁可放过一个短信收不到的号码，也别拦下一个真号码。
 */
const COUNTRIES = {
  SG: { cc: '65', min: 8, max: 8 },
  MY: { cc: '60', min: 9, max: 10, trunk: true },
  HK: { cc: '852', min: 8, max: 8 },
  MO: { cc: '853', min: 8, max: 8 },
  TW: { cc: '886', min: 9, max: 9, trunk: true },
  JP: { cc: '81', min: 9, max: 10, trunk: true },
  KR: { cc: '82', min: 9, max: 10, trunk: true },
  TH: { cc: '66', min: 8, max: 9, trunk: true },
  ID: { cc: '62', min: 9, max: 12, trunk: true },
  PH: { cc: '63', min: 10, max: 10, trunk: true },
  VN: { cc: '84', min: 9, max: 10, trunk: true },
  KH: { cc: '855', min: 8, max: 9, trunk: true },
  AU: { cc: '61', min: 9, max: 9, trunk: true },
  NZ: { cc: '64', min: 8, max: 10, trunk: true },
  US: { cc: '1', min: 10, max: 10 },
  CA: { cc: '1', min: 10, max: 10 },
  GB: { cc: '44', min: 10, max: 10, trunk: true },
  IE: { cc: '353', min: 9, max: 9, trunk: true },
  DE: { cc: '49', min: 10, max: 11, trunk: true },
  FR: { cc: '33', min: 9, max: 9, trunk: true },
  NL: { cc: '31', min: 9, max: 9, trunk: true },
  CH: { cc: '41', min: 9, max: 9, trunk: true },
  ES: { cc: '34', min: 9, max: 9 },
  IT: { cc: '39', min: 9, max: 10 },
  AE: { cc: '971', min: 9, max: 9, trunk: true },
  IN: { cc: '91', min: 10, max: 10, trunk: true },
  CN: { cc: '86', min: 11, max: 11 },
};

/** 区号 → 国家（+1 归 US；CA 要靠调用方给的国家区分） */
const BY_CC = new Map();
for (const [iso, c] of Object.entries(COUNTRIES)) if (!BY_CC.has(c.cc)) BY_CC.set(c.cc, iso);

/** 这次进程认的短信国家白名单：`SMS_ALLOWED_COUNTRIES`（逗号分隔）覆盖默认。表外的码直接忽略。 */
export function allowedSmsCountries() {
  const raw = String(process.env.SMS_ALLOWED_COUNTRIES || '').trim();
  const list = raw
    ? raw.split(',').map((s) => s.trim().toUpperCase()).filter((c) => COUNTRIES[c])
    : [...SMS_DEFAULT_COUNTRIES];
  return list;
}

export function isSmsCountryAllowed(iso) {
  return allowedSmsCountries().includes(String(iso || '').toUpperCase());
}

/** 给客户端的国家选择器：白名单里的国家与各自区号（顺序同白名单）。 */
export function smsCountryOptions() {
  return allowedSmsCountries().map((iso) => ({ country: iso, dial_code: `+${COUNTRIES[iso].cc}` }));
}

/**
 * 归一化成 E.164。`input` 可以带 + 区号（此时 country 只用来区分 +1 的美加），也可以是本国写法（要给 country）。
 * @param {string} input
 * @param {string} [country] ISO 两位码
 * @returns {{ ok: true, e164: string, country: string } | { ok: false, error: 'invalid_phone' | 'country_not_supported' }}
 */
export function normalizePhone(input, country = '') {
  let raw = String(input ?? '').trim();
  if (!raw) return { ok: false, error: 'invalid_phone' };
  if (/[^\d\s+().\- ]/.test(raw)) return { ok: false, error: 'invalid_phone' };
  const plus = raw.startsWith('+');
  let digits = raw.replace(/\D/g, '');
  if (!plus && digits.startsWith('00')) {
    digits = digits.slice(2);
    raw = `+${digits}`;
  }
  const iso = String(country || '').trim().toUpperCase();

  if (raw.startsWith('+')) {
    const cc = [3, 2, 1].map((n) => digits.slice(0, n)).find((p) => BY_CC.has(p));
    if (!cc) return { ok: false, error: 'country_not_supported' };
    const resolved = cc === '1' && (iso === 'US' || iso === 'CA') ? iso : BY_CC.get(cc);
    return finish(resolved, digits.slice(cc.length));
  }
  if (!COUNTRIES[iso]) return { ok: false, error: iso ? 'country_not_supported' : 'invalid_phone' };
  let nsn = digits;
  // 本国写法前面多写了区号（「6591234567」「62812345678」）：没带长途前缀 0、以区号开头、去掉区号后位数正好
  // → 当成带了区号。本国号码本身以区号数字开头的（新加坡座机 6512 3456）去掉后位数不够，不会被误剥。
  const c = COUNTRIES[iso];
  if (!nsn.startsWith('0') && nsn.startsWith(c.cc)) {
    const rest = nsn.length - c.cc.length;
    if (rest >= c.min && rest <= c.max) nsn = nsn.slice(c.cc.length);
  }
  return finish(iso, nsn);
}

/**
 * +1 是北美编号计划（NANP），不只美加：这些区号是加勒比各国与美国海外领地，Twilio 当成单独的国家计费（加勒比的
 * 短信很贵、是刷量重灾区）。它们不在白名单里，不能因为区号是 +1 就被当成美国放行。
 */
const NANP_NOT_US_CA = new Set([
  '242', '246', '264', '268', '284', '340', '345', '441', '473', '649', '658', '664', '670', '671', '684',
  '721', '758', '767', '784', '787', '809', '829', '849', '868', '869', '876', '939',
]);

function finish(iso, nsnRaw) {
  const c = COUNTRIES[iso];
  if (!c) return { ok: false, error: 'country_not_supported' };
  let nsn = nsnRaw;
  if (c.trunk && nsn.startsWith('0')) nsn = nsn.slice(1);
  if (!/^\d+$/.test(nsn) || nsn.length < c.min || nsn.length > c.max) return { ok: false, error: 'invalid_phone' };
  if (c.cc === '1' && NANP_NOT_US_CA.has(nsn.slice(0, 3))) return { ok: false, error: 'country_not_supported' };
  return { ok: true, e164: `+${c.cc}${nsn}`, country: iso };
}

/** 展示用：「+65 •••• 4567」。认不出区号时只给末四位。 */
export function maskPhone(e164) {
  const s = String(e164 || '');
  if (!/^\+\d{6,15}$/.test(s)) return '';
  const digits = s.slice(1);
  const cc = [3, 2, 1].map((n) => digits.slice(0, n)).find((p) => BY_CC.has(p));
  const last4 = digits.slice(-4);
  return cc ? `+${cc} •••• ${last4}` : `•••• ${last4}`;
}

/** 短信日志里用：只留区号与末两位。 */
export function redactPhone(e164) {
  const s = String(e164 || '');
  return s.length > 6 ? `${s.slice(0, 4)}…${s.slice(-2)}` : '…';
}
