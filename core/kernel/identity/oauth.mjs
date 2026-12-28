// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// Social login (Google / Apple "Sign in with X") — ID-token verification.
//
// Both providers hand the CLIENT a signed OIDC ID token (JWT). The client POSTs
// it here; we verify the signature against the provider's published JWKS and the
// standard claims (iss / aud / exp), then map it to a GEDO user. No provider
// secrets live in this file — verification is public-key only. The `aud` allow-
// lists come from env (every client ID that may mint a token we accept).
//
// `resolveSocialLogin` is intentionally a PURE function (store + config injected)
// so it unit-tests without spinning the HTTP server. The endpoints in server.mjs
// are thin wrappers that supply the module-level store / invite config.

import { createRemoteJWKSet, jwtVerify } from 'jose';
import { verifyPassword } from './crypto.mjs';
import { findBlockedByEmail } from './ban.mjs';

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';

// Small skew tolerance so a token minted a moment ago isn't rejected on `iat`/`nbf`.
const CLOCK_TOLERANCE = '30s';

function parseIds(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Accepted `aud` values for Google — web + iOS + Android client IDs (comma-separated env). */
export function googleAudiences() {
  return parseIds(process.env.GOOGLE_CLIENT_IDS || process.env.GOOGLE_CLIENT_ID);
}

/** Accepted `aud` values for Apple — the app bundle ID (native) + Services ID (web). */
export function appleAudiences() {
  return parseIds(process.env.APPLE_CLIENT_IDS || process.env.APPLE_CLIENT_ID);
}

// Lazily-built remote key sets. `jose` caches the fetched keys internally and
// refreshes on rotation, so one instance per provider process-wide is correct.
let _googleJwks = null;
let _appleJwks = null;
function googleJwks() {
  return (_googleJwks ||= createRemoteJWKSet(new URL(GOOGLE_JWKS_URL)));
}
function appleJwks() {
  return (_appleJwks ||= createRemoteJWKSet(new URL(APPLE_JWKS_URL)));
}

function oauthError(code, cause) {
  const err = new Error(code);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

// Core OIDC verify. `jwks` is a key-resolver (remote in prod, local in tests).
async function verifyOidc(idToken, { jwks, issuer, audience, nonce }) {
  if (!Array.isArray(audience) || audience.length === 0) {
    throw oauthError('provider_not_configured');
  }
  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, jwks, {
      issuer,
      audience,
      clockTolerance: CLOCK_TOLERANCE,
    }));
  } catch (e) {
    throw oauthError('invalid_token', e);
  }
  // Optional replay defense: enforce the nonce claim only when the caller supplies
  // an expected value (client-driven; off by default in v1).
  if (nonce !== undefined && nonce !== null && nonce !== '') {
    if (payload.nonce !== nonce) throw oauthError('nonce_mismatch');
  }
  return payload;
}

function normEmailVerified(v) {
  return v === true || v === 'true';
}

/**
 * Verify a Google ID token (from Google Identity Services on web, or the native
 * google-signin SDK on mobile). Returns a normalized identity or throws
 * {code:'provider_not_configured'|'invalid_token'|'nonce_mismatch'}.
 */
export async function verifyGoogleIdToken(idToken, opts = {}) {
  const audience = opts.audiences || googleAudiences();
  const jwks = opts.jwks || googleJwks();
  const p = await verifyOidc(idToken, { jwks, issuer: GOOGLE_ISSUERS, audience, nonce: opts.nonce });
  return {
    provider: 'google',
    subject: String(p.sub),
    email: p.email ? String(p.email).trim().toLowerCase() : null,
    email_verified: normEmailVerified(p.email_verified),
    name: p.name ? String(p.name).slice(0, 120) : null,
    picture: p.picture ? String(p.picture).slice(0, 500) : null,
  };
}

/**
 * Verify an Apple ID token (from Sign in with Apple JS on web, or
 * expo-apple-authentication on iOS). Apple only sends the user's name to the
 * CLIENT on the first authorization — never in the token — so `name` here is
 * always null; the endpoint grafts a client-supplied name at create time.
 */
export async function verifyAppleIdToken(idToken, opts = {}) {
  const audience = opts.audiences || appleAudiences();
  const jwks = opts.jwks || appleJwks();
  const p = await verifyOidc(idToken, { jwks, issuer: APPLE_ISSUER, audience, nonce: opts.nonce });
  return {
    provider: 'apple',
    subject: String(p.sub),
    email: p.email ? String(p.email).trim().toLowerCase() : null,
    email_verified: normEmailVerified(p.email_verified),
    name: null,
    picture: null,
  };
}

/**
 * Map a verified provider identity to a GEDO user, creating or linking as needed.
 * Pure — all deps injected — so it unit-tests against a real Store() without HTTP.
 *
 * Resolution order:
 *   1. Identity already linked (returning social user)        → login, no invite
 *   2. Verified email matches an existing account             → link, no invite
 *   3. Brand-new account                                      → invite-gated create
 *
 * Anti-takeover: an existing account is only auto-linked when the provider marks
 * the email verified. (Google/Apple effectively always do.) Otherwise → 409.
 *
 * @returns {{user, isNew:boolean} | {error:string, status:number}}
 */
export function resolveSocialLogin({ store, verified, inviteCode = '', requireInvite = true, staticCodes = [] }) {
  const { provider, subject, email, email_verified } = verified;
  if (!provider || !subject) return { error: 'invalid_token', status: 401 };

  // 1) Returning social user.
  const linked = store.getUserByProviderSubject(provider, subject);
  if (linked) return { user: linked, isNew: false };

  // 2) Link onto an existing account by email — only when the provider vouches it.
  const existing = email ? store.getUserByEmail(email) : null;
  if (existing) {
    if (email_verified) {
      store.upsertAuthIdentity({ user_id: existing.id, provider, provider_subject: subject, email });
      return { user: existing, isNew: false };
    }
    // Account exists at this email but the provider didn't verify it → refuse
    // silent account takeover.
    return { error: 'email_exists', status: 409 };
  }

  // 3) Brand-new account. Check email presence BEFORE redeeming so a token that
  // genuinely lacks an email doesn't burn a single-use invite code.
  if (!email) return { error: 'email_required', status: 400 };

  // 换个写法（gmail 加点、+后缀）的邮箱是一个被封的号：不建号（ACCOUNT_BAN_AND_APPEAL_2026-12 §5）。
  // 已经存在的被封账号走上面 1) / 2) 回去，在 finishFirstFactor 里拦。
  // 因违规被封后注销的邮箱留了墓碑（D5，store.emailTombstoneFor）：同样不建号，回同一个 403
  const banned = findBlockedByEmail(store, email);
  if (banned) return { error: 'account_banned', status: 403, banned };

  if (requireInvite) {
    const code = String(inviteCode || '').trim();
    const ok = (!!code && staticCodes.includes(code)) || (!!code && store.redeemInviteCode(code).ok);
    if (!ok) return { error: 'invite_required', status: 403 };
  }

  const created = store.createUser({
    email,
    password_hash: null,
    locale: verified.locale || null,
    display_name: verified.name || null,
    avatar_url: verified.picture || null,
    email_verified: !!email_verified,
  });
  store.upsertAuthIdentity({ user_id: created.id, provider, provider_subject: subject, email });
  return { user: created, isNew: true };
}

/**
 * Guard for unlinking a sign-in method: never leave an account with no usable way
 * back in. Pure so it unit-tests without HTTP.
 *
 * `identities` is the user's full list (may include the always-present 'password'
 * row). `hasPassword` is whether a REAL password hash is set — a 'password' row can
 * linger for a social-only account with a null hash, which is not a usable login,
 * so presence of the row alone must not be trusted.
 *
 * @returns {{ok:true}|{ok:false, error:'not_found'|'cannot_unlink_password'|'last_login_method'}}
 */
export function canUnlinkIdentity({ identities = [], targetId, hasPassword = false }) {
  const target = identities.find((i) => i.id === targetId);
  if (!target) return { ok: false, error: 'not_found' };
  // The password method is managed via change-password, not this endpoint.
  if (target.provider === 'password') return { ok: false, error: 'cannot_unlink_password' };
  const otherUsableSocial = identities.filter(
    (i) => i.id !== targetId && i.provider !== 'password',
  ).length;
  if (!hasPassword && otherUsableSocial === 0) return { ok: false, error: 'last_login_method' };
  return { ok: true };
}

/**
 * Credential guard for hard-deleting an account (DELETE /v1/me/account).
 *
 * One coherent rule keyed off the SOURCE OF TRUTH (`passwordHash`), not the
 * client's guess — a user proves deliberate intent with whatever they actually
 * have:
 *   - password account (real hash present) → a valid password (unchanged).
 *   - social-only account (Google/Apple, no hash) → an explicit `confirm:true`.
 *     There's no password to check, so the authenticated JWT is the identity
 *     proof and `confirm` is the "I mean it" gesture. Without this branch a
 *     social-only user could never delete in-app — an App Store 5.1.1(v) blocker
 *     (in-app account deletion must work for EVERY account).
 *
 * Pure + status-carrying so the endpoint stays a thin wrapper, mirroring
 * resolveSocialLogin / canUnlinkIdentity.
 *
 * @returns {{ok:true}|{ok:false, error:'bad_credentials'|'confirmation_required', status:number}}
 */
export function resolveAccountDeletion({ passwordHash, password = '', confirm = false }) {
  if (passwordHash) {
    if (!verifyPassword(password, passwordHash)) {
      return { ok: false, error: 'bad_credentials', status: 401 };
    }
    return { ok: true };
  }
  if (confirm !== true) {
    return { ok: false, error: 'confirmation_required', status: 400 };
  }
  return { ok: true };
}

// Exposed for tests (verify with a local JWKS instead of hitting Google/Apple).
export { verifyOidc };
