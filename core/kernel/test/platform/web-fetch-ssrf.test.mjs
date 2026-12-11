// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * platform/web-fetch 的 SSRF 判据：v4 映射地址的十六进制写法（WHATWG URL 规范化后的样子）也要认成内网。
 * 11-03 记忆车道在引擎的拷贝里发现：http://[::ffff:127.0.0.1]/ 经 new URL 变成 [::ffff:7f00:1]，旧判据只认点分写法。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIp, assertPublicHost } from '../../platform/web-fetch.mjs';

test('v4 映射：点分与十六进制两种写法都按 v4 判', () => {
  assert.equal(new URL('http://[::ffff:127.0.0.1]/').hostname, '[::ffff:7f00:1]');
  for (const ip of ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:a00:1', '::ffff:c0a8:101', '::FFFF:7F00:0001']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['::ffff:808:808', '::ffff:8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPrivateIp(ip), false, ip);
});

test('assertPublicHost 拦 URL 规范化后的字面地址', async () => {
  await assert.rejects(assertPublicHost(new URL('http://[::ffff:127.0.0.1]/').hostname), (e) => e.code === 'SSRF_BLOCKED');
  await assert.rejects(assertPublicHost(new URL('http://[::ffff:169.254.169.254]/').hostname), (e) => e.code === 'SSRF_BLOCKED');
});
