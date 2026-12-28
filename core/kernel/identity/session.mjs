// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 会话签发与身份绑定（v2 B2 从 server.mjs 沉淀到 src/http/）：sanitizeUser / normClient / issueSession /
 * sendSocialSession / sendAuthIdentities / linkIdentity。需要 store、JWT 密钥与注册闸门，所以是工厂；
 * 函数体逐字，只把 JWT_SECRET_FINAL 改为注入的 jwtSecret。
 */
import { signJwt } from './crypto.mjs';
import { assertNotBanned, bannedBody } from './ban.mjs';
import { resolveSocialLogin } from './oauth.mjs';
import { describeDevice, requestCountry } from './devices.mjs';
import { createSecurityService } from './service.mjs';
import { clientIp } from '../http/request.mjs';
import { sendJson, corsHeaders } from '../http/respond.mjs';
import {
  REFRESH_TTL_MS, newRefreshToken, readRefreshCookie, refreshCookieHeader, refreshTokenHash,
} from './refresh-cookie.mjs';

const ACCOUNT_LANGS = ['zh', 'en', 'ja'];

/** 客户端报来的界面语言（`zh` / `zh-CN` / `ja-JP` …）→ 账号语言；认不出的返回 null（不收养）。 */
export function accountLangOf(locale) {
  const l = String(locale || '').trim().slice(0, 2).toLowerCase();
  return ACCOUNT_LANGS.includes(l) ? l : null;
}

/** 常驻设备端 token 的有效期（desktop / watch / mobile 共用）。签发与续期都回传给客户端。 */
export const DEVICE_TOKEN_TTL_SEC = 60 * 60 * 24 * 30;
/** 默认有效期：没有 c claim 的端（web 等）仍是 7 天。与 signJwt 的默认值保持一致。 */
export const DEFAULT_TOKEN_TTL_SEC = 60 * 60 * 24 * 7;
/**
 * 能自助续期、且签 30 天的客户端类别。
 *
 * **手机端 2026-09-18 起加入**（此前刻意排除，理由是「七天一验」这条口径）。改的原因是
 * 那条口径在手机上从来没有兑现成「一周重登一次」，兑现成的是「某天打开 App 发现自己在
 * 登录页」——手机端没有 renew，token 一到 7 天就只能靠 401 收场，而 401 会清掉本机会话。
 * 撤销侧一根没松：改密 / 全端登出照旧 bump token_version，requireUser 每个请求都校验。
 *
 * **widget 2026-09-25 起加入**：iOS 桌面小组件的扩展进程
 * 自己取数、自己打勾，用的是 App 经 `POST /v1/auth/widget-token` 另签的一枚 —— 手机自己那枚
 * 永不离开 expo-secure-store。它与手机同属一台设备，所以不另设 wv 那样的单撤版本号：
 * 登出时 App 先删共享钥匙串里这枚，远端撤销（改密 / 全端登出）照旧走 token_version。
 */
export const DEVICE_CLIENTS = new Set(['desktop', 'watch', 'mobile', 'widget']);

/** 这一类客户端签出来的 token 活多久。客户端据此决定何时续期，不必自己解 JWT。 */
export function sessionTtlSec(client) {
  return DEVICE_CLIENTS.has(client) ? DEVICE_TOKEN_TTL_SEC : DEFAULT_TOKEN_TTL_SEC;
}

/**
 * 会话 token 的 claim 全集：issueSession 写的 sub / v / c / wv / sid，加上 signJwt 补的 iat / exp。
 * sid＝ authSessions 的行 id：守卫见到它就查那一行，撤了即 401。
 *
 * **会话守卫据此认人**（http/auth.mjs）：验过签名的 JWT 只要多带一个这里没有的 claim，就不是会话 token。
 * 起因（2026-09-30）：退订链接里那枚 `{ sub, scope: 'email_unsub' }` 与会话同一把密钥签，而守卫只验
 * 签名、查用户、比 v，从不看这枚 token 是拿来干什么的——一枚走在邮件头 URL 里、五年有效的退订
 * token 于是被当成完整会话放行（它没有 v，按 0 对齐，正好等于没改过密码的账号）。
 *
 * 判据是「只认自己写的」而不是「拒掉 scope / typ」：后者要以后每一种新令牌都记得带上那两个名字
 * 之一，前者默认失败的方向是拒绝。**给 issueSession 加 claim 必须同步登记到这里**，否则新签的会话
 * 当场全部 401——test/auth-token-kinds.test.mjs 有一条用例专门守这件事。
 */
export const SESSION_CLAIMS = Object.freeze(['sub', 'v', 'c', 'wv', 'sid', 'iat', 'exp']);
const SESSION_CLAIM_SET = new Set(SESSION_CLAIMS);

/** 验过签名的载荷里，不属于会话 token 的 claim 名（空数组＝claim 上是一枚会话 token）。 */
export function nonSessionClaims(payload) {
  return Object.keys(payload || {}).filter((k) => !SESSION_CLAIM_SET.has(k));
}

/** 验过签名的载荷是不是一枚会话 token。只看形状：v / wv 对不对得上、用户在不在，是守卫的事。 */
export function isSessionPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (typeof payload.sub !== 'string' || !payload.sub) return false;
  return nonSessionClaims(payload).length === 0;
}

// onAccountCreated：社交首登建号之后调（组合根注入，与另外两条建号路径共用同一个；不抛错）。
export function createSessionHelpers({ store, jwtSecret, inviteRequired, INVITE_CODES, onAccountCreated = null }) {
  function sanitizeUser(u) {
    // birth_year：只回给本人（这几处都是本人的会话与 /v1/me）；可空整数，只存年
    return { id: u.id, email: u.email, created_at: u.created_at, display_name: u.display_name || null, avatar_url: u.avatar_url || null, birth_year: Number.isInteger(u.birth_year) ? u.birth_year : null };
  }

  // 会话签发统一入口：token_version 进 claim(v)，bump 即全端失效（requireUser 收口校验）。
  // 常驻设备端（desktop / watch / mobile）签 30 天（撤销由 v 兜底），其余端维持默认 7 天。
  //
  // ── claim（APPLE_WATCH_EXECUTION_2026-09 §2.1）────────────────────────────
  //   c  —— 客户端类别。**它是 /v1/auth/renew 的准入判据**：只有常驻设备端能自助续期。
  //         存量 token 没有这个 claim（desktop 09-02 起、mobile 09-18 起签发的才有）→
  //         那些 token 续不了，等它们自然过期、用户重登一次就都带上了。这是刻意的：
  //         比起给无 claim 的 token 开口子，让它们自然退役更干净。
  //   wv —— **watch 专用**撤销版本号。「断开 Apple Watch」只 bump 它，手机 / 桌面不受影响；
  //         改密 / 全端登出照旧 bump v，手表随之失效（原方案 §7.2-3 的红线不变）。
  function normClient(c) {
    return DEVICE_CLIENTS.has(c) ? c : undefined;
  }
  /**
   * web 登录成功时记一台「登录设备」并下发 HttpOnly 续期 Cookie。
   * 常驻设备端（desktop / mobile / watch）不走这里——它们是 30 天 token + /v1/auth/renew。
   * 同一台浏览器上同一个账号再登录，续用原来那一行（换令牌），不在列表里多出一台；换了账号则把旧的那行撤掉。
   * @returns {Record<string, string>} 要并进响应头的 Set-Cookie；非 web 请求返回 {}
   */
  function webSession(req, user, client, authAt = null) {
    if (client || !req || !user) return { headers: {}, sid: null };
    const { token, hash } = newRefreshToken();
    const existing = readRefreshCookie(req);
    const hit = existing ? store.findAuthSessionByHash(refreshTokenHash(existing)) : null;
    let sid;
    if (hit?.row && !hit.row.revoked_at && hit.row.user_id === user.id && (hit.row.v || 0) === (user.token_version || 0)) {
      store.rotateAuthSession(hit.row.id, { token_hash: hash, ttlMs: REFRESH_TTL_MS, presentedHash: refreshTokenHash(existing) });
      // 同一台浏览器重新登录：这一行的「登录时刻」跟着更新（刚登录豁免看它）
      if (authAt) store.markAuthSessionLogin(hit.row.id);
      sid = hit.row.id;
    } else {
      if (hit?.row && !hit.row.revoked_at) store.revokeAuthSession(hit.row.user_id, hit.row.id);
      const { browser, os } = describeDevice(req, undefined);
      sid = store.createAuthSession({
        user_id: user.id, token_hash: hash, v: user.token_version || 0, browser, os, ttlMs: REFRESH_TTL_MS,
        kind: 'web', client: 'web', country: requestCountry(req), ip: clientIp(req), auth_at: authAt,
      }).id;
    }
    return { headers: { 'Set-Cookie': refreshCookieHeader(token, req) }, sid };
  }
  /** 老入口：只要 Set-Cookie。只剩「没装配 security 的精简 ctx」里的登录用它，所以按真登录记时刻。 */
  function webSessionHeaders(req, user, client) {
    return webSession(req, user, client, new Date().toISOString()).headers;
  }

  /** 被封的账号不发任何会话（ACCOUNT_BAN_AND_APPEAL_2026-12 §5）：按库里那一行判，不信调用方手里那份（可能是投影）。 */
  function refuseBanned(user) {
    const row = (user?.id && typeof store.getUserById === 'function' ? store.getUserById(user.id) : null) || user;
    assertNotBanned(row);
  }

  function issueSession(user, { client, sid } = {}) {
    // 兜底：续期、续签、桌面交接、手表认领、小组件令牌，以及以后新加的签发口，都过这里
    refuseBanned(user);
    const isDevice = DEVICE_CLIENTS.has(client);
    const opts = isDevice ? { expiresInSec: DEVICE_TOKEN_TTL_SEC } : {};
    // 这里写的每一个 claim 都登记在上面的 SESSION_CLAIMS 里——守卫拒收登记表以外的。
    const claims = { sub: user.id, v: user.token_version || 0 };
    if (isDevice) claims.c = client;
    if (client === 'watch') claims.wv = user.watch_token_version || 0;
    if (sid) claims.sid = sid;
    return signJwt(claims, jwtSecret, opts);
  }

  /**
   * 开一个会话：先建 authSessions 那一行，再把行 id 签进 JWT 的 sid。
   *   web          → 续期 Cookie 那一行（同一台浏览器重登续用原行）
   *   mobile / desktop / watch → 一行 kind:'device'（没有续期令牌，只为能列出、能下线），30 天、随 renew 顺延
   *   widget       → 不另建行，沿用签它的那台手机的 sid：手机下线，桌面小组件一起失效
   * authAt：这次是不是**真登录**（是＝当前时刻）。只有登录收尾（security.completeLogin）传；续期补建、桌面交接、
   * 手表认领都不传——否则谁拿着一枚旧 token 去续一次期，就能把自己变成「刚登录」，绕过二次验证（10-13 审查）。
   * @returns {{ token: string, headers: Record<string,string>, sid: string|null }}
   */
  function startSession(req, user, { client, parentSid = null, platform = null, authAt = null } = {}) {
    // 先判再建会话行：封着的账号不该在会话列表里多出一行没人用的设备
    refuseBanned(user);
    const c = normClient(client);
    if (c === 'widget') {
      return { token: issueSession(user, { client: c, sid: parentSid }), headers: {}, sid: parentSid };
    }
    if (c) {
      const dev = describeDevice(req, c, { platform });
      const row = store.createAuthSession({
        user_id: user.id, token_hash: null, v: user.token_version || 0, browser: dev.browser, os: dev.os,
        ttlMs: DEVICE_TOKEN_TTL_SEC * 1000, kind: 'device', client: c,
        country: requestCountry(req), ip: req ? clientIp(req) : null, auth_at: authAt,
      });
      return { token: issueSession(user, { client: c, sid: row.id }), headers: {}, sid: row.id };
    }
    const { headers, sid } = webSession(req, user, undefined, authAt);
    return { token: issueSession(user, { sid }), headers, sid };
  }

  // 账号还没有语言时，收养这次登录带来的界面语言（邮箱注册、验证码建号也在建号时收养）。
  // 已经有语言的不动：那是用户自己选的。没有语言的账号会被当成英文——开场白、通话音色、记忆都跟着变。
  function adoptLoginLanguage(userId, locale) {
    const lang = accountLangOf(locale);
    if (!lang || typeof store.getSettingsRow !== 'function') return;
    if (accountLangOf(store.getSettingsRow(userId)?.language)) return;
    try { store.updateSettings(userId, { language: lang }); }
    catch (e) { console.warn('[social-login] language adopt failed:', e?.message || e); }
  }

  // 第三方首登建号：居住国用这次登录的 IP 国家预填（11-24，与邮箱注册、验证码建号同一条规矩；见
  //）。只在建号这一次、行上还没有时填；
  // 认不出（XX、Tor）就不填。用户在设置里能改，改了来源记 'self'（account 的设置路由）。
  function adoptSignupCountry(userId, req) {
    const country = requestCountry(req);
    if (!country || typeof store.getSettingsRow !== 'function') return;
    if (store.getSettingsRow(userId)?.country) return;
    try { store.updateSettings(userId, { country, country_source: 'ip_signup' }); }
    catch (e) { console.warn('[social-login] country adopt failed:', e?.message || e); }
  }

  // Social login: turn a verified Google/Apple identity into a session, reusing the
  // same {token, user} envelope as password login. Invite gating for BRAND-NEW
  // accounts mirrors /v1/auth/signup (returning + email-linked users pass through).
  // Once the cap is full, an email that holds an open-registration spot still needs no
  // invite — but only if the provider verified it, so nobody claims a reservation with
  // an email they don't control.
  /**
   * 第三方登录：认人 / 关联 / 建号，然后发会话（或转两步验证）。
   * opts.invited：从某个分身页的专属邀请进来的（调用方核过），名额满时照样能建号，和邮箱验证码登录一样（12-26）。
   * opts.onCreated(user)：这次是新建的号时、在 onAccountCreated 之前调一次（account 用它记注册来源）；它抛了不拦登录。
   */
  function sendSocialSession(res, verified, body, req = null, { onCreated = null, invited = false } = {}) {
    const r = resolveSocialLogin({
      store,
      verified,
      inviteCode: body?.invite_code,
      requireInvite: !invited && inviteRequired(verified?.email_verified ? verified.email : undefined),
      staticCodes: INVITE_CODES,
    });
    if (r.error) return sendJson(res, r.status, r.banned ? bannedBody(r.banned) : { error: r.error }, corsHeaders());
    adoptLoginLanguage(r.user.id, verified?.locale);
    if (r.isNew) {
      adoptSignupCountry(r.user.id, req);
      try { onCreated?.(r.user); } catch (e) { console.warn('[auth] social onCreated failed:', e?.message || e); }
      onAccountCreated?.(r.user);
    }
    const client = normClient(body?.client);
    // 开了两步验证的账号在这里转去第二步（security/service.mjs）
    return security.finishFirstFactor(req, res, r.user, {
      client, channel: verified?.provider || 'social', isNew: !!r.isNew, body, extra: { is_new: !!r.isNew },
    });
  }

  // Shape + send the signed-in user's sign-in methods (used by the GET endpoint and
  // after a link/unlink so the client can re-render without a second round-trip).
  function sendAuthIdentities(res, userId) {
    const identities = store.listAuthIdentities(userId);
    return sendJson(res, 200, {
      identities: identities.map((i) => ({
        id: i.id, provider: i.provider, email: i.email, created_at: i.created_at,
      })),
    }, corsHeaders());
  }

  // Attach a verified provider identity to the CURRENT (already-authenticated) user.
  // Unlike sendSocialSession this issues no session — the caller is already signed in;
  // it just links the provider so future logins with it resolve to this account.
  function linkIdentity(res, user, verified) {
    const { provider, subject, email } = verified;
    if (!provider || !subject) return sendJson(res, 401, { error: 'invalid_token' }, corsHeaders());
    // Refuse to steal a provider identity already tied to a different account.
    const owner = store.getUserByProviderSubject(provider, subject);
    if (owner && owner.id !== user.id) {
      return sendJson(res, 409, { error: 'identity_linked_elsewhere' }, corsHeaders());
    }
    const already = store.listAuthIdentities(user.id).some((i) => i.provider === provider && i.provider_subject === subject);
    store.upsertAuthIdentity({ user_id: user.id, provider, provider_subject: subject, email });
    if (!already) store.addSecurityEvent({ user_id: user.id, email: user.email, type: 'identity_linked', detail: { provider } });
    // Keep the returned list complete regardless of call order (matches the GET route).
    if (user.password_hash) store.ensurePasswordIdentity(user.id, user.email);
    return sendAuthIdentities(res, user.id);
  }
  const security = createSecurityService({ store, jwtSecret, startSession, sanitizeUser, sessionTtlSec });
  return {
    sanitizeUser, normClient, issueSession, webSessionHeaders, startSession, sendSocialSession, sendAuthIdentities, linkIdentity,
    security,
  };
}
