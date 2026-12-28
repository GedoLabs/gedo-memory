// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/kernel/identity 的公开面：按 core/kernel/contract/public.json 原名导出（实测别的模块今天拿走的符号）。
 * 子模块内部文件可以互相 import；别的模块只许从这里拿。要加导出先加进 public.json 的口径。
 */
export { BILLING_WEBHOOK_TOKEN_ENV, billingWebhookHealth, createAuthGuards, requireBillingWebhook, requireCallAgent, requireCallCaller, requireInternalCaller, requireTalkCaller, requireTalkInbound } from './auth.mjs';
export { REFRESH_TTL_MS, clearRefreshCookieHeader, deviceLabel, newRefreshToken, readRefreshCookie, refreshCookieHeader, refreshTokenHash } from './refresh-cookie.mjs';
export { INVITE_CODES, OPEN_REG_MAX_USERS, REQUIRE_INVITE, createInviteRequired, requireInviteNow, openRegMaxUsersNow } from './registration-gate.mjs';   // *Now：12-17 运营台开关页能改，每次现读
export { DEVICE_TOKEN_TTL_SEC, createSessionHelpers, sessionTtlSec } from './session.mjs';
export { decryptSecret, deriveTokenSecret, encryptSecret, generatePatToken, hashPassword, hashPatToken, hashToken, maskSecret, nowIso, opaqueUserRef, randomId, randomToken, signJwt, verifyJwt, verifyPassword } from './crypto.mjs';
export { CODE_MAX_ATTEMPTS, CODE_RESEND_COOLDOWN_MS, CODE_TTL_MS, checkEmailCode, emailCodeRequired, isValidEmail, issueEmailCode, normalizePurpose } from './email-code.mjs';
export { canUnlinkIdentity, resolveAccountDeletion, resolveSocialLogin, verifyAppleIdToken, verifyGoogleIdToken } from './oauth.mjs';
export { currentUserId, runAsUser, runWithRequestContext, currentRequestCountry, setRequestCountry } from './request-user.mjs';
export { maskIp } from './devices.mjs';
export { AccountBannedError, BAN_APPEAL_COOLDOWN_DAYS, BAN_DURATION_DAYS, BAN_NOTE_MAX, BAN_REASONS, assertNotBanned, banPublicView, banRecord, bannedBody, canonicalEmail, findBannedByEmail, isAccountBannedError, isBanned } from './ban.mjs';
export { loginIpAllow, passwordLoginLock, recordMfaFailure, recordPasswordFailure, recordPasswordSuccess } from './login-guard.mjs';
export { issueRecoveryCodes, mfaMethods, mfaState, openTotpSecret, sealTotpSecret, totpAvailable } from './mfa.mjs';
export { checkNewPassword } from './password-policy.mjs';
export { checkPhoneCode, phoneAttemptAllow, sendPhoneCode } from './phone-otp.mjs';
export { isSmsCountryAllowed, maskPhone, normalizePhone, smsCountryOptions } from './phone.mjs';
export { PASSWORD_MIN_LENGTH, TOTP_SETUP_TTL_MS, USER_EVENTS_MAX, USER_EVENTS_VISIBLE_MS } from './rules.mjs';
export { generateTotpSecret, otpauthUrl, verifyTotp } from './totp.mjs';
