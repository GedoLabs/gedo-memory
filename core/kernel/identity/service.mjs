// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 账号安全的流程层：登录收尾（两步验证挑战、建会话、登录事件、新设备提醒）
 * 与敏感操作的二次验证。由 http/session.mjs 的 createSessionHelpers 装配（它手里有 startSession），
 * 经 RouteContext 交给 auth / me / security 三个域。
 *
 * 四个登录入口（密码、邮箱验证码、Google、Apple）第一步验过之后都走 finishFirstFactor：
 *   开了两步验证、这台设备又没被记住 → 回挑战，不发会话；否则 → completeLogin。
 */
import { clientIp } from '../http/request.mjs';
import { corsHeaders, sendJson } from '../http/respond.mjs';
import { checkEmailCode } from './email-code.mjs';
import { isBanned, bannedBody } from './ban.mjs';
import { hashToken, randomToken, verifyPassword } from './crypto.mjs';
import * as EmailService from '../comms/email.service.mjs';
import { deviceKey, deviceText, describeDevice, requestCountry } from './devices.mjs';
import { loginIpAllow, mfaLock, recordMfaFailure, recordMfaSuccess } from './login-guard.mjs';
import { mfaMethods, mfaState, verifySecondFactor } from './mfa.mjs';
import { maskPhone } from './phone.mjs';
import { sendPhoneCode } from './phone-otp.mjs';
import {
  MFA_CHALLENGE_MAX_ATTEMPTS, MFA_CHALLENGE_TTL_SEC, MFA_REMEMBER_MAX, MFA_REMEMBER_TTL_MS,
  NEW_DEVICE_LOOKBACK_MS, RECENT_AUTH_MS, STEP_UP_TTL_SEC,
} from './rules.mjs';
import { createSecurityTokens } from './tokens.mjs';
import { looksLikeRecoveryCode } from './totp.mjs';

/** 二次验证用的请求头 */
export const STEP_UP_HEADER = 'x-gedo-step-up';
/** 两步验证那一类方式：关两步验证、重新生成恢复码只认这几种 */
export const SECOND_FACTOR_METHODS = Object.freeze(['totp', 'sms', 'recovery']);

/**
 * @param {{ store: object, jwtSecret: string, startSession: Function, sanitizeUser: Function, sessionTtlSec: Function }} deps
 */
export function createSecurityService({ store, jwtSecret, startSession, sanitizeUser, sessionTtlSec }) {
  const tokens = createSecurityTokens(jwtSecret);
  // 挑战令牌上错码的次数、用过的挑战（一枚挑战只能换一次会话）。进程内，随令牌 10 分钟过期一起清。
  const challengeAttempts = new Map(); // jti → { n, exp }
  const usedChallenges = new Map();    // jti → exp

  function sweepChallenges() {
    const now = Date.now();
    for (const [k, v] of challengeAttempts) if (v.exp < now) challengeAttempts.delete(k);
    for (const [k, exp] of usedChallenges) if (exp < now) usedChallenges.delete(k);
  }
  const sweepTimer = setInterval(sweepChallenges, 5 * 60 * 1000);
  sweepTimer.unref?.();

  // ── 登录 ────────────────────────────────────────────────────────────────

  /**
   * 记一次登录成功；这种设备 180 天内没登录过、且这个账号以前有过登录记录 → 发新设备提醒。
   * 「以前有过」这条是给上线那天的：存量账号都还没有 login 事件，不能人人收一封「新设备」。
   */
  function recordLogin(req, user, { client, channel, sid = null, isNew = false, mfa = false, platform = null }) {
    try {
      const dev = describeDevice(req, client, { platform });
      const key = deviceKey(dev);
      const country = requestCountry(req);
      if (!isNew) {
        const prior = store.listSecurityEvents({ userId: user.id, type: 'login', limit: 500 }).items || [];
        const since = Date.now() - NEW_DEVICE_LOOKBACK_MS;
        const known = prior.some((e) => e.detail?.device_key === key && Date.parse(e.created_at) >= since);
        if (prior.length > 0 && !known) {
          EmailService.sendSecurityAlert(user, 'new_login', { device: deviceText(dev), country })
            .catch((e) => console.warn('[security] new-login alert failed:', e?.message));
        }
      }
      store.addSecurityEvent({
        user_id: user.id, email: user.email, type: 'login',
        ip: clientIp(req), user_agent: req?.headers?.['user-agent'],
        detail: { channel, client: dev.client, browser: dev.browser, os: dev.os, device_key: key, country, sid, mfa: !!mfa },
      });
    } catch (e) {
      // 埋点失败不拦登录
      console.warn('[security] record login failed:', e?.message || e);
    }
  }

  /** 发会话：建会话行、记登录、回 { token, user, expires_in, ...extra }。 */
  function completeLogin(req, res, user, { client, channel, isNew = false, mfa = false, extra = {}, platform = null }) {
    // 被封（ACCOUNT_BAN_AND_APPEAL_2026-12 §5）：第二步验完之间被封的、注册刚建完号就命中的，都在这里停
    const row = store.getUserById?.(user.id) || user;
    if (isBanned(row)) return sendJson(res, 403, bannedBody(row), corsHeaders());
    const { token, headers, sid } = startSession(req, user, { client, platform, authAt: new Date().toISOString() });
    recordLogin(req, user, { client, channel, sid, isNew, mfa, platform });
    return sendJson(res, 200, {
      token, user: sanitizeUser(user), expires_in: sessionTtlSec(client), ...extra,
    }, { ...corsHeaders(), ...headers });
  }

  /** 这台设备是不是被记住了（带来的任何一枚凭据对得上就算）。 */
  function rememberedDevice(user, body) {
    const raw = [].concat(body?.mfa_remember_tokens || [], body?.mfa_remember_token || []);
    for (const t of raw.slice(0, 10)) {
      if (typeof t === 'string' && t.startsWith('gedo_td_') && store.findTrustedDevice(user.id, hashToken(t))) return true;
    }
    return false;
  }

  /**
   * 第一步验过之后。extra：要并进成功回包的字段（验证码 / 社交登录带 is_new）。
   * body.mfa_capable：新客户端声明自己会走第二步；没声明的老客户端遇到开了两步验证的账号回 403，
   * 不给它一个它不认识的 200。
   */
  function finishFirstFactor(req, res, user, { client, channel, isNew = false, body = {}, extra = {} }) {
    // 被封：第一步（密码 / 验证码 / 第三方）已经证明是本人，在这里告诉他，**排在两步验证之前**——不给被封的号发短信、出挑战
    if (isBanned(user)) return sendJson(res, 403, bannedBody(user), corsHeaders());
    const platform = typeof body?.platform === 'string' ? body.platform : null;
    if (!isNew && mfaState(store, user).enabled && !rememberedDevice(user, body)) {
      if (body?.mfa_capable !== true) {
        return sendJson(res, 403, { error: 'mfa_update_required' }, corsHeaders());
      }
      const methods = mfaMethods(store, user);
      return sendJson(res, 200, {
        mfa_required: true,
        mfa_token: tokens.signMfaChallenge({ user, client, channel, isNew }),
        methods,
        phone_hint: methods.includes('sms') ? maskPhone(user.phone_e164) : null,
        expires_in: MFA_CHALLENGE_TTL_SEC,
      }, corsHeaders());
    }
    return completeLogin(req, res, user, { client, channel, isNew, extra, platform });
  }

  /** 拆挑战令牌：过期、被改密作废、已经换过会话的都不认。 */
  function openChallenge(raw) {
    const p = tokens.verifyMfaChallenge(String(raw || ''));
    if (!p || usedChallenges.has(p.jti)) return null;
    const user = store.getUserById(p.sub);
    if (!user || (p.v || 0) !== (user.token_version || 0)) return null;
    return { p, user, banned: isBanned(user) };
  }

  /** POST /v1/auth/mfa/send：登录第二步要短信码。 */
  async function sendMfaSms(req, res, body) {
    const ch = openChallenge(body?.mfa_token);
    if (!ch) return sendJson(res, 401, { error: 'mfa_expired' }, corsHeaders());
    if (ch.banned) return sendJson(res, 403, bannedBody(ch.user), corsHeaders());
    const { user } = ch;
    if (!mfaState(store, user).sms) return sendJson(res, 400, { error: 'method_unavailable' }, corsHeaders());
    const r = await sendPhoneCode({
      userId: user.id, e164: user.phone_e164, country: user.phone_country, purpose: 'mfa_login',
      ip: clientIp(req), lang: emailLang(user),
    });
    if (!r.ok) return sendJson(res, r.status, { error: r.error, ...(r.retry_after ? { retry_after: r.retry_after } : {}) }, corsHeaders());
    return sendJson(res, 200, { ok: true, expires_in: r.expires_in, resend_after: r.resend_after, phone_hint: maskPhone(user.phone_e164) }, corsHeaders());
  }

  /** POST /v1/auth/mfa/verify：第二步。成功即发会话（与第一步直接成功同一个回包形状）。 */
  async function verifyMfa(req, res, body) {
    if (!loginIpAllow(clientIp(req))) return sendJson(res, 429, { error: 'rate_limited' }, corsHeaders());
    const ch = openChallenge(body?.mfa_token);
    if (!ch) return sendJson(res, 401, { error: 'mfa_expired' }, corsHeaders());
    if (ch.banned) return sendJson(res, 403, bannedBody(ch.user), corsHeaders());
    const { p, user } = ch;
    const lock = mfaLock(user.id);
    if (lock.locked) return sendJson(res, 429, { error: 'too_many_attempts', retry_after: lock.retry_after }, corsHeaders());
    const att = challengeAttempts.get(p.jti) || { n: 0, exp: (p.exp || 0) * 1000 };
    if (att.n >= MFA_CHALLENGE_MAX_ATTEMPTS) return sendJson(res, 429, { error: 'too_many_attempts' }, corsHeaders());

    const code = String(body?.code || '').trim();
    const method = SECOND_FACTOR_METHODS.includes(body?.method) ? body.method : (looksLikeRecoveryCode(code) ? 'recovery' : 'totp');
    if (!mfaMethods(store, user).includes(method)) return sendJson(res, 400, { error: 'method_unavailable' }, corsHeaders());
    const r = await verifySecondFactor(store, user, { method, code, smsPurpose: 'mfa_login' });
    if (!r.ok) {
      if (r.error === 'invalid_code' || r.error === 'too_many_attempts') {
        att.n += 1;
        challengeAttempts.set(p.jti, att);
        noteMfaFailure(req, user);
        store.addSecurityEvent({
          user_id: user.id, email: user.email, type: 'mfa_failed',
          ip: clientIp(req), user_agent: req.headers?.['user-agent'], detail: { method, stage: 'login' },
        });
      }
      return sendJson(res, r.status, { error: r.error }, corsHeaders());
    }
    recordMfaSuccess(user.id);
    usedChallenges.set(p.jti, (p.exp || 0) * 1000);
    challengeAttempts.delete(p.jti);
    if (r.method === 'recovery') {
      store.addSecurityEvent({
        user_id: user.id, email: user.email, type: 'recovery_code_used',
        ip: clientIp(req), user_agent: req.headers?.['user-agent'], detail: { stage: 'login', left: mfaState(store, user).recovery_left },
      });
    }
    const extra = {};
    if (p.ch !== 'password') extra.is_new = !!p.n;
    if (body?.remember_device === true) {
      const t = `gedo_td_${randomToken(32)}`;
      const dev = describeDevice(req, p.c, { platform: body?.platform });
      store.addTrustedDevice(user.id, { token_hash: hashToken(t), label: deviceText(dev), ttlMs: MFA_REMEMBER_TTL_MS, max: MFA_REMEMBER_MAX });
      extra.mfa_remember_token = t;
      extra.mfa_remember_expires_in = Math.floor(MFA_REMEMBER_TTL_MS / 1000);
    }
    return completeLogin(req, res, user, {
      client: p.c, channel: p.ch, isNew: !!p.n, mfa: true, extra,
      platform: typeof body?.platform === 'string' ? body.platform : null,
    });
  }

  /** 记一次第二步 / 二次验证错码；这一次刚好锁上就记事件、给本人发邮件（有人拿着密码在试验证码）。 */
  function noteMfaFailure(req, user) {
    const { lockedNow, lockMs } = recordMfaFailure(user.id);
    if (!lockedNow) return;
    store.addSecurityEvent({
      user_id: user.id, email: user.email, type: 'login_locked',
      ip: clientIp(req), user_agent: req?.headers?.['user-agent'], detail: { scope: 'mfa', minutes: Math.round(lockMs / 60000) },
    });
    EmailService.sendSecurityAlert(user, 'mfa_locked', {})
      .catch((e) => console.warn('[security] mfa-locked alert failed:', e?.message));
  }

  // ── 二次验证 ─────────────────────────────────────────────────────────────

  /**
   * 这个账号能用哪些方式做二次验证（客户端按这个顺序摆）。
   * secondFactorOnly：只列两步验证那一类。短信只有**开着短信两步验证**时才算——只绑了号码不算第二因子：
   * 号码是拿密码就能换的（10-13 审查：密码 → 绑自己的号 → 短信二次验证 → 关掉别人的验证器）。
   */
  function stepUpMethods(user, { secondFactorOnly = false } = {}) {
    const s = mfaState(store, user);
    const out = [];
    if (s.totp) out.push('totp');
    if (user.phone_e164 && (!secondFactorOnly || s.sms)) out.push('sms');
    if (s.enabled && s.recovery_left > 0) out.push('recovery');
    if (!secondFactorOnly) {
      if (user.password_hash) out.push('password');
      if (user.email) out.push('email');
    }
    return out;
  }

  /** 会话是不是刚建的（RECENT_AUTH_MS 之内）。没有 sid 的存量 token 不算。 */
  function recentAuth(req, user) {
    const sid = req?.authClaim?.sid;
    if (!sid) return false;
    const row = store.getAuthSession(sid);
    if (!row || row.user_id !== user.id || row.revoked_at) return false;
    // 只认真登录记下的 auth_at，不拿 created_at 兜底：续期补建的行、交接 / 认领出来的行都没有真登录
    const at = Date.parse(row.auth_at || '');
    return Number.isFinite(at) && Date.now() - at < RECENT_AUTH_MS;
  }

  /**
   * 请求带没带一枚有效的二次验证令牌。
   * @returns {{ ok: true, method: string } | { ok: false }}
   */
  function checkStepUp(req, user, { secondFactorOnly = false } = {}) {
    const raw = req?.headers?.[STEP_UP_HEADER];
    const p = tokens.verifyStepUp(Array.isArray(raw) ? raw[0] : raw);
    if (!p || p.sub !== user.id || (p.v || 0) !== (user.token_version || 0)) return { ok: false };
    // 签给哪个会话就只在哪个会话上有效：令牌被别处拿走也用不了
    if (p.sid && p.sid !== (req.authClaim?.sid || null)) return { ok: false };
    // sf：签发时这次验证算不算第二因子（验证器 / 恢复码；短信只在当时开着短信两步验证才算）
    if (secondFactorOnly && p.sf !== 1) return { ok: false };
    // jti：保险箱把它当「这次看值凭的是哪一次验证」交给 key-broker 记进账本
    return { ok: true, method: p.m, jti: p.jti || null };
  }

  /**
   * 敏感接口的门：有令牌（或刚登录、且这一类操作允许）就放行；否则回 403 step_up_required 并返回 false。
   * secondFactorOnly：只认两步验证那一类（关两步验证、重新生成恢复码），不认刚登录豁免。
   */
  function requireStepUp(req, res, user, { secondFactorOnly = false, allowRecent = true } = {}) {
    if (checkStepUp(req, user, { secondFactorOnly }).ok) return true;
    if (allowRecent && !secondFactorOnly && recentAuth(req, user)) return true;
    sendJson(res, 403, { error: 'step_up_required', methods: stepUpMethods(user, { secondFactorOnly }) }, corsHeaders());
    return false;
  }

  /**
   * POST /v1/me/security/step-up/send：给二次验证发码。method：email | sms。
   * issueAndSendCode 由调用方传（http/email-code-responses.mjs，组合根装配的那一份）。
   */
  async function sendStepUpCode(req, res, user, body, { issueAndSendCode }) {
    const method = body?.method;
    if (method === 'email') {
      if (!user.email) return sendJson(res, 400, { error: 'method_unavailable' }, corsHeaders());
      return issueAndSendCode(res, { purpose: 'step_up', to: String(user.email).toLowerCase(), user });
    }
    if (method === 'sms') {
      if (!user.phone_e164) return sendJson(res, 400, { error: 'method_unavailable' }, corsHeaders());
      const r = await sendPhoneCode({
        userId: user.id, e164: user.phone_e164, country: user.phone_country, purpose: 'step_up',
        ip: clientIp(req), lang: emailLang(user),
      });
      if (!r.ok) return sendJson(res, r.status, { error: r.error, ...(r.retry_after ? { retry_after: r.retry_after } : {}) }, corsHeaders());
      return sendJson(res, 200, { ok: true, expires_in: r.expires_in, resend_after: r.resend_after, phone_hint: maskPhone(user.phone_e164) }, corsHeaders());
    }
    return sendJson(res, 400, { error: 'invalid_method' }, corsHeaders());
  }

  /** POST /v1/me/security/step-up：验一次，换一枚 10 分钟的二次验证令牌。 */
  async function performStepUp(req, res, user, body) {
    const method = String(body?.method || '');
    if (!stepUpMethods(user).includes(method)) return sendJson(res, 400, { error: 'method_unavailable' }, corsHeaders());
    const lock = mfaLock(user.id);
    if (lock.locked) return sendJson(res, 429, { error: 'too_many_attempts', retry_after: lock.retry_after }, corsHeaders());
    if (!loginIpAllow(clientIp(req))) return sendJson(res, 429, { error: 'rate_limited' }, corsHeaders());

    let r;
    if (method === 'password') {
      r = verifyPassword(String(body?.password || ''), user.password_hash)
        ? { ok: true } : { ok: false, status: 401, error: 'bad_credentials' };
    } else if (method === 'email') {
      const c = checkEmailCode(store, { purpose: 'step_up', email: String(user.email || '').toLowerCase(), code: body?.code });
      // 灰度开关关掉强制校验时 checkEmailCode 对空码放行——二次验证不吃这个兜底
      r = c.ok && c.row ? { ok: true } : { ok: false, status: 400, error: c.ok ? 'code_required' : c.error };
    } else {
      r = await verifySecondFactor(store, user, { method, code: body?.code, smsPurpose: 'step_up' });
    }
    if (!r.ok) {
      if (['bad_credentials', 'invalid_code', 'too_many_attempts'].includes(r.error)) {
        noteMfaFailure(req, user);
        store.addSecurityEvent({
          user_id: user.id, email: user.email, type: 'mfa_failed',
          ip: clientIp(req), user_agent: req.headers?.['user-agent'], detail: { method, stage: 'step_up' },
        });
      }
      return sendJson(res, r.status || 400, { error: r.error }, corsHeaders());
    }
    recordMfaSuccess(user.id);
    if (method === 'recovery') {
      store.addSecurityEvent({
        user_id: user.id, email: user.email, type: 'recovery_code_used',
        ip: clientIp(req), user_agent: req.headers?.['user-agent'], detail: { stage: 'step_up', left: mfaState(store, user).recovery_left },
      });
    }
    const secondFactor = method === 'totp' || method === 'recovery' || (method === 'sms' && mfaState(store, user).sms);
    return sendJson(res, 200, {
      step_up_token: tokens.signStepUp({ user, sid: req.authClaim?.sid || null, method, secondFactor }),
      method,
      expires_in: STEP_UP_TTL_SEC,
    }, corsHeaders());
  }

  function emailLang(user) {
    const row = store.getSettingsRow ? store.getSettingsRow(user.id) : null;
    return row?.language || user.locale || 'en';
  }

  return {
    completeLogin, finishFirstFactor, recordLogin, sendMfaSms, verifyMfa,
    stepUpMethods, recentAuth, checkStepUp, requireStepUp, sendStepUpCode, performStepUp,
    tokens,
  };
}
