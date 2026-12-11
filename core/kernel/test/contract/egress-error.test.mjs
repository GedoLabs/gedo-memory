// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * contract/egress-error.mjs：出站失败 → 回给客户端的枚举码（SSRF 文档 A8）。
 * 要守的只有一件事：不管 SDK / undici / socket 报什么，出来的只有这十个码，原文一个字不带。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EGRESS_ERROR_CODES, classifyEgressError } from '../../contract/egress-error.mjs';

const withCode = (code, msg = 'x') => Object.assign(new Error(msg), { code });
/** undici：`TypeError: fetch failed`，真因在 cause 上。 */
const fetchFailed = (cause) => Object.assign(new TypeError('fetch failed'), { cause });
const named = (name, msg = 'x', extra = {}) => Object.assign(new Error(msg), { name }, extra);

test('十个码', () => {
  assert.deepEqual([...EGRESS_ERROR_CODES], [
    'blocked_address', 'dns_failed', 'connect_refused', 'connect_timeout', 'tls_error',
    'http_status_4xx', 'http_status_5xx', 'not_mcp', 'auth_required', 'unknown',
  ]);
});

test('DNS', () => {
  assert.equal(classifyEgressError(fetchFailed(withCode('ENOTFOUND', 'getaddrinfo ENOTFOUND thisshouldnotresolve-zzz12345.invalid'))), 'dns_failed');
  assert.equal(classifyEgressError(fetchFailed(withCode('EAI_AGAIN'))), 'dns_failed');
  assert.equal(classifyEgressError(withCode('ENOTFOUND')), 'dns_failed');
});

test('连不上', () => {
  assert.equal(classifyEgressError(fetchFailed(withCode('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:9999'))), 'connect_refused');
  assert.equal(classifyEgressError(fetchFailed(withCode('ECONNRESET'))), 'connect_refused');
  assert.equal(classifyEgressError(fetchFailed(withCode('EHOSTUNREACH'))), 'connect_refused');
  assert.equal(classifyEgressError(fetchFailed(withCode('UND_ERR_SOCKET', 'other side closed'))), 'connect_refused');
  // 双栈各试一次：AggregateError 自己没有码，码在 errors 里
  const agg = Object.assign(new AggregateError([withCode('ECONNREFUSED'), withCode('ECONNREFUSED')], ''), {});
  assert.equal(classifyEgressError(fetchFailed(agg)), 'connect_refused');
});

test('超时：socket、undici、AbortSignal、我们自己的时限、SDK 的请求时限', () => {
  assert.equal(classifyEgressError(fetchFailed(withCode('ETIMEDOUT'))), 'connect_timeout');
  assert.equal(classifyEgressError(fetchFailed(withCode('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error'))), 'connect_timeout');
  assert.equal(classifyEgressError(fetchFailed(withCode('UND_ERR_HEADERS_TIMEOUT'))), 'connect_timeout');
  assert.equal(classifyEgressError(named('TimeoutError', 'The operation was aborted due to timeout')), 'connect_timeout');
  assert.equal(classifyEgressError(named('AbortError', 'This operation was aborted')), 'connect_timeout');
  assert.equal(classifyEgressError(new Error('connect_timeout_8000ms')), 'connect_timeout');
  assert.equal(classifyEgressError(new Error('list_tools_timeout_8000ms')), 'connect_timeout');
  assert.equal(classifyEgressError(named('McpError', 'MCP error -32001: Request timed out', { code: -32001 })), 'connect_timeout');
  assert.equal(classifyEgressError(named('McpError', 'MCP error -32000: Connection closed', { code: -32000 })), 'connect_refused');
  assert.equal(classifyEgressError('timeout'), 'connect_timeout');
});

test('TLS', () => {
  for (const code of ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER', 'EPROTO']) {
    assert.equal(classifyEgressError(fetchFailed(withCode(code))), 'tls_error', code);
  }
});

test('地址不许连：登记时的拒绝与拨号层的拒绝', () => {
  assert.equal(classifyEgressError(new Error('x', { cause: withCode('blocked_address') })), 'blocked_address');
  assert.equal(classifyEgressError(withCode('private_address_blocked')), 'blocked_address');
  assert.equal(classifyEgressError(fetchFailed(withCode('EGRESS_BLOCKED'))), 'blocked_address');
  assert.equal(classifyEgressError({ reason: 'private_address_blocked' }), 'blocked_address');
  assert.equal(classifyEgressError('private_address_blocked'), 'blocked_address');
});

test('HTTP 状态：SDK 放在数字 code 上，别处放 status / httpStatus，或者只在文字里', () => {
  // MCP SDK 1.29：StreamableHTTPError(status, `Error POSTing to endpoint: ${正文}`)
  const sdk500 = Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint: {"secret":"INTERNAL-BODY"}'), { code: 500 });
  assert.equal(classifyEgressError(sdk500), 'http_status_5xx');
  assert.equal(classifyEgressError(Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint: <html>'), { code: 404 })), 'http_status_4xx');
  assert.equal(classifyEgressError(Object.assign(new Error('SSE error: Non-200 status code (403)'), { code: 403 })), 'http_status_4xx');
  assert.equal(classifyEgressError(new Error('Error POSTing to endpoint (HTTP 502): bad gateway body')), 'http_status_5xx');
  assert.equal(classifyEgressError(new Error('HTTP 500 trying to load well-known OAuth metadata')), 'http_status_5xx');
  assert.equal(classifyEgressError(new Error('HTTP 404 trying to load well-known OAuth protected resource metadata.')), 'http_status_4xx');
  assert.equal(classifyEgressError(Object.assign(new Error('a2a http 503'), { httpStatus: 503 })), 'http_status_5xx');
  assert.equal(classifyEgressError({ status: 418 }), 'http_status_4xx');
});

test('未授权', () => {
  assert.equal(classifyEgressError(named('UnauthorizedError', 'Unauthorized')), 'auth_required');
  assert.equal(classifyEgressError(Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint: {"error":"x"}'), { code: 401 })), 'auth_required');
  assert.equal(classifyEgressError(new Error('invalid_token: expired')), 'auth_required');
  assert.equal(classifyEgressError('EAUTH'), 'auth_required');
  assert.equal(classifyEgressError('auth_required'), 'auth_required');
});

test('连上了但不是这个协议', () => {
  assert.equal(classifyEgressError(Object.assign(new Error('Streamable HTTP error: Unexpected content type: text/html'), { code: -1 })), 'not_mcp');
  assert.equal(classifyEgressError(named('SyntaxError', 'Unexpected token < in JSON at position 0')), 'not_mcp');
  assert.equal(classifyEgressError(named('ZodError', '[ { "code": "invalid_type" } ]')), 'not_mcp');
  assert.equal(classifyEgressError(named('McpError', 'MCP error -32601: Method not found', { code: -32601 })), 'not_mcp');
  assert.equal(classifyEgressError(new Error('a2a: response is not JSON')), 'not_mcp');
});

test('认不出的一律 unknown，原文不出去', () => {
  const raw = 'upstream said: internal body';
  const cases = [
    new Error(`something odd happened: ${raw}`),
    new TypeError('fetch failed'),
    fetchFailed(new Error(raw)),
    new Error('Incompatible auth server: does not support dynamic client registration'),
    { message: raw }, raw, '', null, undefined, 42, {},
  ];
  for (const c of cases) assert.equal(classifyEgressError(c), 'unknown', String(c?.message ?? c));
});

test('不管喂什么，出来的都在十个码里，且不含输入里的任何文字', () => {
  const marker = 'LEAK-ME-PLEASE';
  const inputs = [
    Object.assign(new Error(`Streamable HTTP error: Error POSTing to endpoint: ${marker}`), { code: 500 }),
    Object.assign(new Error(`SSE error: ${marker}`), { code: undefined }),
    fetchFailed(withCode('ECONNREFUSED', `connect ECONNREFUSED 10.0.0.5:6379 ${marker}`)),
    withCode(marker, marker),
    { code: marker, reason: marker, status: marker, message: marker, name: marker },
    marker,
  ];
  for (const i of inputs) {
    const out = classifyEgressError(i);
    assert.ok(EGRESS_ERROR_CODES.includes(out), out);
    assert.ok(!out.includes(marker));
  }
});

test('报错链成环也不死循环', () => {
  const a = new Error('a'); const b = new Error('b');
  a.cause = b; b.cause = a;
  assert.equal(classifyEgressError(a), 'unknown');
});

test('fetch 自己不肯连的端口（坏端口表）归到不许连', () => {
  // 实测 Node 22：fetch('http://127.0.0.1:9/…') → TypeError('fetch failed') ← Error('bad port')，链上没有任何码
  assert.equal(classifyEgressError(fetchFailed(new Error('bad port'))), 'blocked_address');
});
