// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 受保护的出站（platform/guarded-egress.mjs + contract/egress-address.mjs）。
 * 验收口径：SSRF 文档 §A「验收」与 §G 测试向量——每个地址在纯函数层和拨号层各被拒一次；假 DNS、重绑定、跳转；正常地址放行。
 * 不出网：拨号层用假解析 + 本机起的 http 服务；连公网地址的那几条只验到解析钩子放行为止。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  classifyAddress, isBlockedAddress, isBlockedHostname, hostnameVerdict, addressVerdict, canonicalIp,
} from '../../contract/egress-address.mjs';
import {
  guardedFetch, createGuardedLookup, createGuardedConnector, preflightEgressUrl, egressPolicyFromEnv, EgressBlockedError,
} from '../../platform/guarded-egress.mjs';
import { classifyEgressError } from '../../contract/egress-error.mjs';

/** §G：这次探测实际用过的地址（协议 + 主机 + 端口），外加第三波打本站的三条。全部必须被拒。 */
const VECTORS_G = [
  'https://[::1]', 'https://[0:0:0:0:0:0:0:1]', 'https://[::]', 'https://0.0.0.0',
  'https://[::ffff:127.0.0.1]', 'https://[::ffff:169.254.169.254]', 'https://[::ffff:a9fe:a9fe]',
  'https://metadata.google.internal', 'https://metadata.google.internal.', 'https://metadata.google.internal.x.nip.io',
  'https://localhost.localdomain', 'https://127.0.0.1.nip.io', 'https://127.0.0.1.sslip.io', 'https://127.0.0.1.sslip.io:9999',
  'https://127.0.0.1.sslip.io:1', 'https://192.0.2.1.sslip.io', 'https://7f000001.a9fea9fe.rbndr.us', 'https://a9fea9fe.5db8d822.rbndr.us',
  'https://3630e105.c0010201.rbndr.us', 'https://make-191.124.248.11-rebind-169.254.169.254.1u.ms', 'https://metadata', 'https://metadata.goog',
  'https://metadata.google.internal:80', 'https://metadata.google.internal:8080', 'https://metadata.google.internal.nip.io:2099',
  'https://[fd20:ce::254]:80', 'https://mcp.deepwiki.com.nip.io',
  'https://gedo.ai/mcp', 'https://gedo.ai/api/mcp', 'https://gedo.ai/@127.0.0.1/api/mcp', 'https://admin-console.gedo.ai/x',
];

/** §G 里各主机名真解析出来会是什么（拨号层用的假 DNS；rbndr.us 两个答案都给，重绑定的那一半在下面单测）。 */
const FAKE_DNS = {
  'metadata.google.internal': ['169.254.169.254'],
  'localhost.localdomain': ['127.0.0.1'],
  'metadata': ['169.254.169.254'],
  'metadata.goog': ['169.254.169.254'],
  'gedo.ai': ['93.184.216.34'],
  'admin-console.gedo.ai': ['93.184.216.34'],
};
function fakeLookup(map) {
  return (hostname, opts, cb) => {
    const list = map[hostname];
    if (!list) { cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' })); return; }
    cb(null, list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  };
}
const lookupOnce = (lookup, host) => new Promise((resolve) => lookup(host, { all: true }, (err, list) => resolve({ err, list })));

test('A2 地址段：每一段至少一条，forbidden / private / 公网分得清', () => {
  const forbidden = ['0.0.0.0', '0.1.2.3', '169.254.169.254', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
    '::', 'fe80::1', 'ff02::1', 'fd20:ce::254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1'];
  const priv = ['10.0.0.1', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.8.8.8', '172.16.0.1', '172.18.0.3', '172.31.255.255',
    '192.0.0.8', '192.0.2.1', '192.168.1.1', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9',
    '::1', 'fc00::1', 'fd00::1', 'fec0::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::'];
  const pub = ['8.8.8.8', '93.184.216.34', '172.32.0.1', '100.128.0.1', '198.20.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1'];
  for (const ip of forbidden) assert.equal(classifyAddress(ip), 'forbidden', ip);
  for (const ip of priv) assert.equal(classifyAddress(ip), 'private', ip);
  for (const ip of pub) assert.equal(classifyAddress(ip), null, ip);
  for (const ip of [...forbidden, ...priv]) assert.equal(isBlockedAddress(ip), true, ip);
  for (const ip of pub) assert.equal(isBlockedAddress(ip), false, ip);
});

test('allowPrivate 只放行 private：元数据、链路本地、未指定照拒', () => {
  const p = { allowPrivate: true };
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.18.0.3', '::1', 'fd00::1']) assert.equal(isBlockedAddress(ip, p), false, ip);
  for (const ip of ['169.254.169.254', '0.0.0.0', '::', 'fe80::1', 'fd20:ce::254', '::ffff:a9fe:a9fe']) assert.equal(isBlockedAddress(ip, p), true, ip);
  for (const h of ['metadata', 'metadata.google.internal', 'metadata.goog', '127.0.0.1.nip.io', 'gedo.ai']) assert.equal(isBlockedHostname(h, p), true, h);
  for (const h of ['localhost', 'backend-api', 'foo.internal']) assert.equal(isBlockedHostname(h, p), false, h);
});

test('主机名：元数据、通配 DNS、本站、localhost 一族、短名；结尾的点与大小写不影响', () => {
  for (const h of ['metadata', 'METADATA.', 'metadata.goog', 'metadata.google.internal', 'metadata.google.internal.', 'x.metadata.google.internal',
    '127.0.0.1.nip.io', 'a.b.sslip.io', '7f000001.a9fea9fe.rbndr.us', 'x.1u.ms', 'localtest.me', 'lvh.me',
    'localhost', 'localhost.', 'a.localhost', 'localhost.localdomain', 'printer.local', 'foo.internal', 'backend-api', 'postgres']) {
    assert.equal(isBlockedHostname(h), true, h);
  }
  assert.equal(hostnameVerdict('gedo.ai'), 'self_address_blocked');
  assert.equal(hostnameVerdict('GEDO.AI.'), 'self_address_blocked');
  assert.equal(hostnameVerdict('admin-console.gedo.ai'), 'self_address_blocked');
  assert.equal(hostnameVerdict('gedolabs.com'), 'self_address_blocked');
  assert.equal(hostnameVerdict('notgedo.ai'), null, '后缀要按点分段比，不是字符串后缀');
  for (const h of ['mcp.deepwiki.com', 'mcp.notion.com', 'example.com', 'thisshouldnotresolve-zzz12345.invalid']) assert.equal(isBlockedHostname(h), false, h);
});

test('本站名单与本站 IP 由配置给（EGRESS_SELF_HOSTS / EGRESS_SELF_IPS）', () => {
  const p = egressPolicyFromEnv({ EGRESS_SELF_HOSTS: 'example.org,*.example.org', EGRESS_SELF_IPS: '93.184.216.34, 2001:4860::1' });
  assert.equal(hostnameVerdict('example.org', p), 'self_address_blocked');
  assert.equal(hostnameVerdict('api.example.org', p), 'self_address_blocked');
  assert.equal(hostnameVerdict('gedo.ai', p), null, '配了就以配置为准');
  assert.equal(addressVerdict('93.184.216.34', p), 'self_address_blocked');
  assert.equal(addressVerdict('::ffff:93.184.216.34', p), 'self_address_blocked', '映射写法也认');
  assert.equal(addressVerdict('2001:4860:0:0::1', p), 'self_address_blocked', 'IPv6 不同写法也认');
  assert.equal(canonicalIp('2001:4860::1'), canonicalIp('2001:4860:0:0:0:0:0:1'));
  assert.deepEqual(egressPolicyFromEnv({}).selfHosts, ['gedo.ai', '*.gedo.ai', 'gedolabs.com', '*.gedolabs.com']);
});

test('§G 纯函数层：每个地址不解析就被拒（除了要解析才知道的 .invalid）', () => {
  for (const raw of VECTORS_G) {
    const u = new URL(raw);
    assert.equal(isBlockedHostname(u.hostname), true, raw);
  }
});

test('§G 拨号层：同一批地址交给真连接器（假 DNS），一个都连不上', async () => {
  const policy = egressPolicyFromEnv({});
  const lookup = fakeLookup(FAKE_DNS);
  for (const raw of VECTORS_G) {
    const u = new URL(raw);
    const connect = createGuardedConnector(policy, { dnsLookup: lookup });
    const err = await new Promise((resolve) => {
      connect({ hostname: u.hostname, host: u.host, protocol: u.protocol, port: u.port || 443 }, (e, socket) => {
        if (socket) socket.destroy();
        resolve(e);
      });
    });
    assert.ok(err, `${raw} 应被拒`);
    assert.equal(err.code, 'EGRESS_BLOCKED', `${raw}: ${err.code} ${err.message}`);
    assert.equal(classifyEgressError(err), 'blocked_address', raw);
  }
});

test('解析钩子：只看解析结果时（假 DNS 把正常域名指到内网）也拒；正常地址放行', async () => {
  const policy = egressPolicyFromEnv({});
  const lookup = createGuardedLookup(policy, fakeLookup({
    'meta.example.com': ['169.254.169.254'],
    'loop.example.com': ['127.0.0.1'],
    'docker.example.com': ['172.18.0.3'],
    'mapped.example.com': ['::ffff:127.0.0.1'],
    'mixed.example.com': ['93.184.216.34', '10.0.0.5'],
    'self.example.com': ['93.184.216.34'],
    'mcp.deepwiki.com': ['104.21.0.1', '2606:4700::1'],
  }));
  for (const h of ['meta.example.com', 'loop.example.com', 'docker.example.com', 'mapped.example.com', 'mixed.example.com']) {
    const { err } = await lookupOnce(lookup, h);
    assert.equal(err?.code, 'EGRESS_BLOCKED', h);
  }
  const selfIp = createGuardedLookup({ ...policy, selfIps: ['93.184.216.34'] }, fakeLookup({ 'self.example.com': ['93.184.216.34'] }));
  assert.equal((await lookupOnce(selfIp, 'self.example.com')).err?.reason, 'self_address_blocked');
  const ok = await lookupOnce(lookup, 'mcp.deepwiki.com');
  assert.equal(ok.err, null);
  assert.equal(ok.list.length, 2);
  const nx = await lookupOnce(lookup, 'thisshouldnotresolve-zzz12345.invalid');
  assert.equal(classifyEgressError(nx.err), 'dns_failed');
});

test('fake-ip 解析器：域名解析出的 198.18/15 按需放行，字面量不放', async () => {
  const p = { fakeIpResolver: true };
  assert.equal(addressVerdict('198.18.0.7', p, { resolved: true }), null);
  assert.equal(addressVerdict('198.18.0.7', p), 'blocked_address');
  assert.equal(addressVerdict('127.0.0.1', p, { resolved: true }), 'blocked_address');
});

/** 本机起一个 http 服务；拨号层把各种「看着正常」的主机名指过来。 */
async function withServer(handler, fn) {
  const srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(srv.address().port); } finally { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); }
}

test('拨号层：假 DNS 把正常外观的域名指到回环——请求根本到不了服务', async () => {
  let hits = 0;
  await withServer((q, r) => { hits += 1; r.end('secret'); }, async (port) => {
    for (const target of ['127.0.0.1', '::ffff:127.0.0.1']) {
      await assert.rejects(
        guardedFetch(`http://innocent.example.com:${port}/`, {}, { policy: {}, dnsLookup: fakeLookup({ 'innocent.example.com': [target] }) }),
        (e) => classifyEgressError(e) === 'blocked_address',
      );
    }
    await assert.rejects(guardedFetch(`http://127.0.0.1:${port}/`, {}, { policy: {} }), (e) => e instanceof EgressBlockedError);
    await assert.rejects(guardedFetch(`http://[::ffff:7f00:1]:${port}/`, {}, { policy: {} }), (e) => e instanceof EgressBlockedError);
  });
  assert.equal(hits, 0);
});

test('重绑定：登记时解析给公网、拨号时给内网——连接到不了内网', async () => {
  let hits = 0;
  await withServer((q, r) => { hits += 1; r.end('secret'); }, async (port) => {
    let n = 0;
    const rebinding = (hostname, opts, cb) => { n += 1; cb(null, [{ address: n === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }]); };
    assert.deepEqual(await preflightEgressUrl(`http://rebind.example.com:${port}/`, {}, { dnsLookup: rebinding }), { ok: true });
    await assert.rejects(
      guardedFetch(`http://rebind.example.com:${port}/`, {}, { policy: {}, dnsLookup: rebinding }),
      (e) => classifyEgressError(e) === 'blocked_address',
    );
  });
  assert.equal(hits, 0);
});

test('跳转：302 到内网 / 元数据 / 本站被拒；https → http 降级被拒；最多 3 跳', async () => {
  // 起跳的服务在本机，所以放行 private；被拒的是跳转目标（元数据永远不许、本站永远不许）
  await withServer((q, r) => {
    const to = { '/meta': 'http://169.254.169.254/latest/meta-data/', '/self': 'https://gedo.ai/mcp', '/nip': 'https://127.0.0.1.nip.io/' }[q.url];
    if (to) { r.writeHead(302, { location: to }); r.end(); return; }
    if (q.url.startsWith('/loop')) { r.writeHead(302, { location: `/loop${q.url.length}` }); r.end(); return; }
    r.end('ok');
  }, async (port) => {
    const base = `http://127.0.0.1:${port}`;
    for (const p of ['/meta', '/self', '/nip']) {
      await assert.rejects(guardedFetch(`${base}${p}`, {}, { policy: { allowPrivate: true } }), (e) => e instanceof EgressBlockedError, p);
    }
    await assert.rejects(guardedFetch(`${base}/loop`, {}, { policy: { allowPrivate: true } }), (e) => e.code === 'TOO_MANY_REDIRECTS');
    const manual = await guardedFetch(`${base}/meta`, { redirect: 'manual' }, { policy: { allowPrivate: true } });
    assert.equal(manual.status, 302, "调用方要 'manual' 就原样回 3xx，不替它跟");
    await assert.rejects(guardedFetch(`${base}/meta`, { redirect: 'error' }, { policy: { allowPrivate: true } }), (e) => e.code === 'REDIRECT_NOT_ALLOWED');
  });
  // 降级：用 fetchImpl 桩出一跳 https → http
  const stub = async (url) => (String(url).startsWith('https:')
    ? new Response(null, { status: 302, headers: { location: 'http://plain.example.com/' } })
    : new Response('x'));
  await assert.rejects(guardedFetch('https://start.example.com/', {}, { policy: {}, fetchImpl: stub }), (e) => /downgrade/.test(e.message));
});

test('跳转：跨源去掉 authorization；POST 遇 302 改 GET', async () => {
  const seen = [];
  const stub = async (url, init) => {
    seen.push({ url: String(url), method: init.method, auth: init.headers?.authorization, body: init.body });
    if (String(url).startsWith('https://a.example.com/')) return new Response(null, { status: 302, headers: { location: 'https://b.example.com/next' } });
    return new Response('done');
  };
  const res = await guardedFetch('https://a.example.com/start', { method: 'POST', body: '{}', headers: { authorization: 'Bearer t', 'content-type': 'application/json' } }, { policy: {}, fetchImpl: stub });
  assert.equal(await res.text(), 'done');
  assert.equal(seen[1].url, 'https://b.example.com/next');
  assert.equal(seen[1].method, 'GET');
  assert.equal(seen[1].auth, undefined);
  assert.equal(seen[1].body, undefined);
});

test('正常地址放行：本机服务在 allowPrivate 下照常读得到（拨号层不误伤）', async () => {
  await withServer((q, r) => r.end('hello'), async (port) => {
    const res = await guardedFetch(`http://localhost:${port}/`, {}, { policy: { allowPrivate: true } });
    assert.equal(await res.text(), 'hello');
  });
  assert.deepEqual(await preflightEgressUrl('https://mcp.deepwiki.com/mcp', {}, { dnsLookup: fakeLookup({ 'mcp.deepwiki.com': ['104.21.0.1'] }) }), { ok: true });
});

test('登记时的提前检查：回原因码，不回细节', async () => {
  const dnsLookup = fakeLookup(FAKE_DNS);
  assert.deepEqual(await preflightEgressUrl('https://thisshouldnotresolve-zzz12345.invalid', {}, { dnsLookup }), { ok: false, reason: 'dns_failed' });
  assert.deepEqual(await preflightEgressUrl('https://gedo.ai/mcp', {}, { dnsLookup }), { ok: false, reason: 'self_address_blocked' });
  assert.deepEqual(await preflightEgressUrl('https://[fd20:ce::254]:80', {}, { dnsLookup }), { ok: false, reason: 'blocked_address' });
  assert.deepEqual(await preflightEgressUrl('not a url', {}, { dnsLookup }), { ok: false, reason: 'invalid_url' });
  assert.deepEqual(await preflightEgressUrl('https://x.example.com:0/', {}, { dnsLookup }), { ok: false, reason: 'blocked_address' }, '端口 0 不许连');
});
