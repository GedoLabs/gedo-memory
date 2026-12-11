// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/devices.mjs：「这是哪台设备、在哪」——粗粒度识别（客户端类别 + 浏览器 + 系统）、新设备键、展示名、
 * Cloudflare 国家头、给本人看的 IP 脱敏。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeDevice, deviceKey, deviceText, maskIp, requestCountry } from '../../identity/devices.mjs';

const UA_MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';
const req = (ua, extra = {}) => ({ headers: { 'user-agent': ua, ...extra } });

test('describeDevice：web 看 UA；App 优先看 platform、再猜 UA；桌面 / 手表写死', () => {
  assert.deepEqual(describeDevice(req(UA_MAC_CHROME), undefined), { client: 'web', browser: 'Chrome', os: 'macOS' });
  assert.deepEqual(describeDevice(req(UA_MAC_CHROME), 'web'), { client: 'web', browser: 'Chrome', os: 'macOS' });
  assert.deepEqual(describeDevice(req('okhttp/4.12'), 'mobile', { platform: 'ios' }), { client: 'mobile', browser: 'Gedo', os: 'iOS' });
  assert.deepEqual(describeDevice(req('CFNetwork/1.0 Darwin/23.0'), 'mobile', { platform: 'Android' }), { client: 'mobile', browser: 'Gedo', os: 'Android' });
  assert.deepEqual(describeDevice(req('CFNetwork/1.0 Darwin/23.0'), 'mobile'), { client: 'mobile', browser: 'Gedo', os: 'iOS' });
  assert.deepEqual(describeDevice(req('okhttp/4.12'), 'mobile'), { client: 'mobile', browser: 'Gedo', os: 'Android' });
  assert.deepEqual(describeDevice(req('curl/8'), 'mobile'), { client: 'mobile', browser: 'Gedo', os: '' });
  assert.deepEqual(describeDevice(req('Gedo/1.0 (Windows NT 10.0)'), 'desktop'), { client: 'desktop', browser: 'Gedo', os: 'Windows' });
  assert.deepEqual(describeDevice(req('Gedo/1.0 Electron'), 'desktop'), { client: 'desktop', browser: 'Gedo', os: 'macOS' });
  assert.deepEqual(describeDevice(req(''), 'watch'), { client: 'watch', browser: 'Gedo', os: 'watchOS' });
  assert.deepEqual(describeDevice(null, 'widget'), { client: 'widget', browser: 'Gedo', os: '' });
});

test('deviceKey / deviceText', () => {
  assert.equal(deviceKey({ client: 'mobile', browser: 'Gedo', os: 'iOS' }), 'mobile|Gedo|iOS');
  assert.equal(deviceKey({}), 'web||');
  assert.equal(deviceText({ client: 'web', browser: 'Chrome', os: 'macOS' }), 'Chrome · macOS');
  assert.equal(deviceText({ client: 'mobile', browser: 'Gedo', os: '' }), 'Gedo');
  assert.equal(deviceText({ client: 'watch' }), 'watch');
  assert.equal(deviceText({}), 'web');
});

test('requestCountry：两位大写；XX / T1 / 空都当没有', () => {
  assert.equal(requestCountry({ headers: { 'cf-ipcountry': 'sg' } }), 'SG');
  assert.equal(requestCountry({ headers: { 'cf-ipcountry': 'XX' } }), null);
  assert.equal(requestCountry({ headers: { 'cf-ipcountry': 'T1' } }), null);
  assert.equal(requestCountry({ headers: { 'cf-ipcountry': 'SGP' } }), null);
  assert.equal(requestCountry({ headers: {} }), null);
  assert.equal(requestCountry(null), null);
});

test('maskIp：v4 留前三段、v6 留前三组、去掉 ::ffff: 前缀；认不出回 null', () => {
  assert.equal(maskIp('203.0.113.42'), '203.0.113.*');
  assert.equal(maskIp('::ffff:10.0.0.1'), '10.0.0.*');
  assert.equal(maskIp('2001:db8:abcd:1::1'), '2001:db8:abcd:*');
  assert.equal(maskIp(' 203.0.113.42 '), '203.0.113.*');
  assert.equal(maskIp(''), null);
  assert.equal(maskIp(null), null);
  assert.equal(maskIp('unknown'), null);
});
