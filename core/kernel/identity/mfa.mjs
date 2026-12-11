// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 两步验证因子的读写与校验。登录第二步、二次验证、安全页都从这里取状态。
 *
 * 三种因子：验证器 App（TOTP，密钥经 vault 门面的 secrets 组密封——机制在 sovereignty，旧树 lib/secret-box.mjs）、
 * 短信（users[].mfa_sms + 已绑的手机号）、恢复码（只存哈希）。
 * 「开了两步验证」＝有一个已确认的验证器，或开了短信；恢复码是兜底，不单独算开启。
 *
 * 密封只在**调用时**取 vaultPort()（import 期没有登记）：secrets.isConfigured / seal / open 与旧 secret-box 的
 * isSecretBoxConfigured / seal / open 同签名；没登记真实现（VAULT_MODE=off 的缺省）时 seal / open 抛 secrets_unavailable，
 * 与旧树没配 SECRETS_MASTER_KEY 时一样——TOTP 开不了，绝不降级成明文。
 */
import { vaultPort } from '../contract/vault-port.mjs';
import { checkPhoneCode } from './phone-otp.mjs';
import { RECOVERY_CODE_LOW } from './rules.mjs';
import { generateRecoveryCodes, hashRecoveryCode, verifyTotp } from './totp.mjs';

/** TOTP 能不能开：要密封机制配好（旧树＝SECRETS_MASTER_KEY；密钥落库前密封，缺主密钥就不开，不降级成明文）。 */
export function totpAvailable() {
  return vaultPort().secrets.isConfigured();
}

export function sealTotpSecret(secretB32) {
  return vaultPort().secrets.seal({ type: 'totp', secret: secretB32 });
}

export function openTotpSecret(row) {
  try {
    const box = vaultPort().secrets.open(row?.secret);
    return typeof box?.secret === 'string' ? box.secret : null;
  } catch (e) {
    console.warn('[mfa] totp secret unreadable:', e?.message || e);
    return null;
  }
}

/**
 * @returns {{ enabled: boolean, totp: boolean, sms: boolean, recovery_left: number, recovery_total: number, recovery_low: boolean }}
 */
export function mfaState(store, user) {
  if (!user) return { enabled: false, totp: false, sms: false, recovery_left: 0, recovery_total: 0, recovery_low: false };
  const totp = !!store.getTotpFactor(user.id, { confirmed: true });
  const sms = !!(user.mfa_sms && user.phone_e164);
  const rec = store.listAuthFactors(user.id, 'recovery')[0];
  const total = rec?.codes?.length || 0;
  const left = rec?.codes?.filter((c) => !c.used_at).length || 0;
  const enabled = totp || sms;
  return { enabled, totp, sms, recovery_left: left, recovery_total: total, recovery_low: enabled && left <= RECOVERY_CODE_LOW };
}

/** 登录第二步可以选哪些方式（顺序＝客户端默认选第一个）。 */
export function mfaMethods(store, user) {
  const s = mfaState(store, user);
  const out = [];
  if (s.totp) out.push('totp');
  if (s.sms) out.push('sms');
  if (s.enabled && s.recovery_left > 0) out.push('recovery');
  return out;
}

/** 第一次开启两步验证（或重新生成）时发一套新恢复码。返回明码，只给用户看这一次。 */
export function issueRecoveryCodes(store, userId) {
  const { codes, hashes } = generateRecoveryCodes();
  store.setRecoveryCodes(userId, hashes);
  return codes;
}

/**
 * 校验一个两步验证码。method：totp | sms | recovery。
 * smsPurpose：短信码是为哪件事发的（登录第二步＝mfa_login，二次验证＝step_up）。
 * @returns {Promise<{ ok: true, method: string } | { ok: false, status: number, error: string }>}
 */
export async function verifySecondFactor(store, user, { method, code, smsPurpose = 'mfa_login' }) {
  const c = String(code || '').trim();
  if (!c) return { ok: false, status: 400, error: 'code_required' };
  if (method === 'totp') {
    const row = store.getTotpFactor(user.id, { confirmed: true });
    if (!row) return { ok: false, status: 400, error: 'method_unavailable' };
    const secret = openTotpSecret(row);
    if (!secret) return { ok: false, status: 503, error: 'mfa_unavailable' };
    const r = verifyTotp(secret, c, { lastCounter: row.last_counter ?? -1 });
    if (!r.ok) return { ok: false, status: 400, error: 'invalid_code' };
    store.touchTotpFactor(row.id, r.counter);
    return { ok: true, method: 'totp' };
  }
  if (method === 'sms') {
    if (!user.phone_e164 || !user.mfa_sms) {
      // 二次验证的短信码只要绑了手机就行，不要求开短信两步验证
      if (!(smsPurpose === 'step_up' && user.phone_e164)) return { ok: false, status: 400, error: 'method_unavailable' };
    }
    const r = await checkPhoneCode({ userId: user.id, e164: user.phone_e164, purpose: smsPurpose, code: c });
    return r.ok ? { ok: true, method: 'sms' } : r;
  }
  if (method === 'recovery') {
    if (!mfaState(store, user).enabled) return { ok: false, status: 400, error: 'method_unavailable' };
    const ok = store.consumeRecoveryCode(user.id, hashRecoveryCode(c));
    return ok ? { ok: true, method: 'recovery' } : { ok: false, status: 400, error: 'invalid_code' };
  }
  return { ok: false, status: 400, error: 'invalid_method' };
}
