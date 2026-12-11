// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * web 保持登录：HttpOnly 续期 Cookie，滑动 180 天。
 *
 * 为什么要它：web 的登录凭证（JWT）7 天到期、不能续，而且放在 localStorage 里——iOS Safari 7 天没访问
 * 就会清掉脚本可写的存储。隔几周来一次的长辈每次都得重新登录。服务端下发的 HttpOnly Cookie 不在那条
 * 7 天清理线上，页面没有有效凭证时拿它换一枚新的 JWT；每换一次，Cookie 里的令牌也换一次、期限顺延。
 *
 * 设备绑定就落在这里：记住的是「这台浏览器上的这个账号」（authSessions 的一行），不是另一套访客身份。
 * 账号设置里的「登录设备」逐台列出、逐台移除；改密 / 全端登出（token_version 变了）让所有续期失效。
 *
 * 只给 web：桌面 / 手机 / 手表是常驻设备端，走 30 天 token + /v1/auth/renew（http/session.mjs）。
 */
import { randomToken, hashToken } from './crypto.mjs';

export const REFRESH_COOKIE = 'gedo_rt';
export const REFRESH_TTL_MS = 180 * 24 * 3600 * 1000;

/** 从 Cookie 头里取续期令牌。 */
export function readRefreshCookie(req) {
  const raw = req?.headers?.cookie;
  if (!raw) return null;
  for (const part of String(raw).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === REFRESH_COOKIE) {
      const v = part.slice(i + 1).trim();
      try { return decodeURIComponent(v) || null; } catch { return v || null; }
    }
  }
  return null;
}

/** https 才加 Secure（本机开发走 http，加了浏览器就不存）。 */
export function isSecureRequest(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || process.env.NODE_ENV === 'production';
}

/**
 * 页面脚本读得到的「这台浏览器有续期 Cookie」标记：值恒为 1，不含任何凭证。
 * 页面据此决定要不要去 /v1/auth/refresh——否则每个没登录的访客每打开一页都要白打一次 401。
 * 它和续期 Cookie 一样由服务端响应头下发：Safari 只给脚本写的 Cookie / 存储封 7 天，响应头下发的不在此列。
 */
export const REFRESH_HINT_COOKIE = 'gedo_rt_hint';

function cookieAttrs(req, maxAgeSec, { httpOnly }) {
  const parts = ['Path=/', `Max-Age=${maxAgeSec}`];
  if (httpOnly) parts.push('HttpOnly');
  parts.push('SameSite=Lax');
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

/**
 * 下发续期 Cookie（连同标记），返回 Set-Cookie 头的值（两条）。
 * Path=/：web 经同源 /api 反代到后端，后端看到的路径没有 /api 前缀，写死路径两边对不上。
 * SameSite=Lax：跨站的 POST 不带它，换不到令牌（CSRF 无从下手）；HttpOnly：页面脚本读不到。
 * @returns {string[]}
 */
export function refreshCookieHeader(token, req) {
  const maxAge = Math.floor(REFRESH_TTL_MS / 1000);
  return [
    `${REFRESH_COOKIE}=${encodeURIComponent(token)}; ${cookieAttrs(req, maxAge, { httpOnly: true })}`,
    `${REFRESH_HINT_COOKIE}=1; ${cookieAttrs(req, maxAge, { httpOnly: false })}`,
  ];
}

/** @returns {string[]} */
export function clearRefreshCookieHeader(req) {
  return [
    `${REFRESH_COOKIE}=; ${cookieAttrs(req, 0, { httpOnly: true })}`,
    `${REFRESH_HINT_COOKIE}=; ${cookieAttrs(req, 0, { httpOnly: false })}`,
  ];
}

/** 新令牌：原文进 Cookie，库里只存哈希。 */
export function newRefreshToken() {
  const token = randomToken(32);
  return { token, hash: hashToken(token) };
}

export function refreshTokenHash(token) {
  return hashToken(String(token || ''));
}

/**
 * 「登录设备」列表上那一行叫什么：浏览器 + 系统，粗粒度就够（不做指纹）。
 * @returns {{ browser: string, os: string }}
 */
export function deviceLabel(userAgent) {
  const ua = String(userAgent || '');
  const browser = /MicroMessenger/i.test(ua) ? 'WeChat'
    : /Edg\//.test(ua) ? 'Edge'
      : /OPR\/|Opera/.test(ua) ? 'Opera'
        : /Firefox\//.test(ua) ? 'Firefox'
          : /Chrome\/|CriOS\//.test(ua) ? 'Chrome'
            : /Safari\//.test(ua) ? 'Safari'
              : 'Browser';
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
      : /Android/.test(ua) ? 'Android'
        : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
          : /Windows/.test(ua) ? 'Windows'
            : /Linux/.test(ua) ? 'Linux'
              : '';
  return { browser, os };
}
