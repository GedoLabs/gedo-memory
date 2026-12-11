// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/refresh-cookie.mjs：续期 Cookie 的解析与下发（HttpOnly / SameSite=Lax / Path=/ / 180 天 / https 才 Secure）、
 * 页面可读的标记、清 Cookie、令牌与哈希、设备名。纯逻辑部分改写自旧树 test/auth-refresh.test.mjs。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REFRESH_COOKIE, REFRESH_HINT_COOKIE, REFRESH_TTL_MS, clearRefreshCookieHeader, deviceLabel, isSecureRequest,
  newRefreshToken, readRefreshCookie, refreshCookieHeader, refreshTokenHash,
} from '../../identity/refresh-cookie.mjs';
import { hashToken } from '../../identity/crypto.mjs';
import { withEnv } from './_support.mjs';

const MAX_AGE = Math.floor(REFRESH_TTL_MS / 1000);

test('readRefreshCookie：从 Cookie 头里挑出 gedo_rt，解码；没有 / 空值 / 解码失败各有归宿', () => {
  assert.equal(readRefreshCookie({ headers: {} }), null);
  assert.equal(readRefreshCookie(null), null);
  assert.equal(readRefreshCookie({ headers: { cookie: 'a=1; gedo_rt=tok%20en; b=2' } }), 'tok en');
  assert.equal(readRefreshCookie({ headers: { cookie: 'gedo_rt=abc' } }), 'abc');
  assert.equal(readRefreshCookie({ headers: { cookie: '  gedo_rt = spaced ' } }), 'spaced');
  assert.equal(readRefreshCookie({ headers: { cookie: 'gedo_rt=' } }), null);
  assert.equal(readRefreshCookie({ headers: { cookie: 'gedo_rt_hint=1; other=x' } }), null, '标记不是令牌');
  assert.equal(readRefreshCookie({ headers: { cookie: 'gedo_rt=%E0%A4%A' } }), '%E0%A4%A', '解码失败回原文');
});

test('refreshCookieHeader：两条 Set-Cookie——令牌 HttpOnly，标记给页面看；属性与期限', async () => {
  assert.equal(REFRESH_TTL_MS, 180 * 24 * 3600 * 1000);
  await withEnv({ NODE_ENV: undefined }, () => {
    const [rt, hint] = refreshCookieHeader('t/k=n', { headers: {} });
    assert.equal(rt, `${REFRESH_COOKIE}=t%2Fk%3Dn; Path=/; Max-Age=${MAX_AGE}; HttpOnly; SameSite=Lax`);
    assert.equal(hint, `${REFRESH_HINT_COOKIE}=1; Path=/; Max-Age=${MAX_AGE}; SameSite=Lax`);
    assert.ok(!hint.includes('HttpOnly'));
    // https（经 nginx 带 x-forwarded-proto）才加 Secure；本机 http 不加，否则浏览器不存
    assert.ok(refreshCookieHeader('t', { headers: { 'x-forwarded-proto': 'https' } }).every((x) => x.endsWith('; Secure')));
    assert.ok(refreshCookieHeader('t', { headers: { 'x-forwarded-proto': 'https, http' } }).every((x) => x.endsWith('; Secure')), '取首段');
    assert.ok(refreshCookieHeader('t', { headers: {} }).every((x) => !x.includes('Secure')));
    assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'HTTPS' } }), true);
  });
  await withEnv({ NODE_ENV: 'production' }, () => {
    assert.ok(refreshCookieHeader('t', { headers: {} }).every((x) => x.endsWith('; Secure')), '生产一律 Secure');
  });
});

test('clearRefreshCookieHeader：两条都 Max-Age=0、值为空', async () => {
  await withEnv({ NODE_ENV: undefined }, () => {
    const out = clearRefreshCookieHeader({ headers: {} });
    assert.equal(out.length, 2);
    assert.equal(out[0], `${REFRESH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
    assert.equal(out[1], `${REFRESH_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`);
  });
});

test('newRefreshToken / refreshTokenHash：原文进 Cookie、库里只有 sha256', () => {
  const { token, hash } = newRefreshToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(hash, refreshTokenHash(token));
  assert.equal(hash, hashToken(token));
  assert.notEqual(newRefreshToken().token, token);
  assert.equal(refreshTokenHash(null), hashToken(''));
});

test('deviceLabel：浏览器 + 系统，粗粒度、不做指纹', () => {
  assert.deepEqual(deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36'), { browser: 'Chrome', os: 'macOS' });
  assert.deepEqual(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'), { browser: 'Safari', os: 'iPhone' });
  assert.deepEqual(deviceLabel('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/604.1'), { browser: 'Safari', os: 'iPad' });
  assert.deepEqual(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36 Edg/128.0'), { browser: 'Edge', os: 'Windows' });
  assert.deepEqual(deviceLabel('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Mobile Safari/537.36 MicroMessenger/8.0'), { browser: 'WeChat', os: 'Android' });
  assert.deepEqual(deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0'), { browser: 'Firefox', os: 'Linux' });
  assert.deepEqual(deviceLabel('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36 OPR/114.0'), { browser: 'Opera', os: 'Windows' });
  assert.deepEqual(deviceLabel(''), { browser: 'Browser', os: '' });
  assert.deepEqual(deviceLabel(undefined), { browser: 'Browser', os: '' });
});
