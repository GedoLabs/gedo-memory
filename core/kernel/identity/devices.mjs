// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「这是哪台设备、在哪」——设备列表、安全记录、新设备提醒共用的那一点点识别。
 *
 * 粗粒度、不做指纹：客户端类别 + 浏览器 + 系统，地区只取 Cloudflare 给的国家头。
 * 够让人认出「这是我的 iPhone」，不够拿去跨站追踪——那正是想要的分寸。
 */
import { deviceLabel } from './refresh-cookie.mjs';

/**
 * @param {object} req
 * @param {string} [client] web | mobile | desktop | watch | widget（undefined＝web）
 * @param {{ platform?: string }} [hint] 新版 App 会带 platform（ios / android），老版本靠 UA 猜
 * @returns {{ client: string, browser: string, os: string }}
 */
export function describeDevice(req, client, hint = {}) {
  const ua = String(req?.headers?.['user-agent'] || '');
  const c = client || 'web';
  if (c === 'web') {
    const { browser, os } = deviceLabel(ua);
    return { client: 'web', browser, os };
  }
  if (c === 'desktop') return { client: 'desktop', browser: 'Gedo', os: /Windows/.test(ua) ? 'Windows' : 'macOS' };
  if (c === 'watch') return { client: 'watch', browser: 'Gedo', os: 'watchOS' };
  const platform = String(hint.platform || '').toLowerCase();
  // App 的请求：iOS 是 CFNetwork / Darwin，安卓是 okhttp
  const os = platform === 'ios' ? 'iOS'
    : platform === 'android' ? 'Android'
      : /CFNetwork|Darwin|iPhone|iPad/.test(ua) ? 'iOS'
        : /okhttp|Android/i.test(ua) ? 'Android' : '';
  return { client: c, browser: 'Gedo', os };
}

/** 新设备判定用的键：同一个键 180 天内登录过就不算新设备。 */
export function deviceKey({ client, browser, os }) {
  return `${client || 'web'}|${browser || ''}|${os || ''}`;
}

/** 给人看的设备名：「Chrome · macOS」「Gedo · iOS」。 */
export function deviceText({ client, browser, os }) {
  const parts = [browser, os].filter(Boolean);
  if (!parts.length) return client || 'web';
  return parts.join(' · ');
}

/** Cloudflare 的国家头（XX＝未知、T1＝Tor 都当没有）。 */
export function requestCountry(req) {
  const raw = String(req?.headers?.['cf-ipcountry'] || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(raw) && raw !== 'XX' && raw !== 'T1' ? raw : null;
}

/** 给本人看的 IP：v4 留前三段，v6 留前三组。 */
export function maskIp(ip) {
  const s = String(ip || '').trim();
  if (!s) return null;
  const v4 = s.replace(/^::ffff:/, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return `${v4.split('.').slice(0, 3).join('.')}.*`;
  if (s.includes(':')) return `${s.split(':').slice(0, 3).join(':')}:*`;
  return null;
}
