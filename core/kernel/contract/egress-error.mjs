// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 出站失败 → 回给客户端的枚举码。纯函数，零依赖。
 *
 * 起因：测试连接、发起授权这些入口把 SDK 的报错原文回给了客户端。原文里带着上游的状态与响应正文
 *（`Streamable HTTP error: Error POSTing to endpoint: {…}`）和原始 socket 报错——前者是读内网响应的通道，后者是端口扫描的信号。
 * 12-05 第三波实测：他让连接器指向本站，测试连接把本站 `/mcp` 的 401 正文和 web 的错误页原样读了回去。
 *
 * 口径：用户填的地址连出去失败时，回包里只有下面这几个码；原文只进服务端日志（调用方自己 console.error）。
 * 认不出的一律 `unknown`——宁可少说，不把没见过的报错原样放出去。
 */

export const EGRESS_ERROR_CODES = Object.freeze([
  'blocked_address',    // 地址不许连（内网、元数据、本站）；拨号层的拒绝也归这里
  'dns_failed',         // 解析不出来
  'connect_refused',    // 连不上（拒绝、重置、网络不可达）
  'connect_timeout',    // 超时（建连、等响应、我们自己的时限）
  'tls_error',          // 证书或握手
  'http_status_4xx',
  'http_status_5xx',
  'not_mcp',            // 连上了，但对面说的不是这个协议
  'auth_required',
  'unknown',
]);

const DNS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA', 'EAI_NONAME', 'ENODATA']);
const REFUSED = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN', 'EPIPE', 'EADDRNOTAVAIL', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);
const TIMEOUT = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_ABORTED', 'ABORT_ERR', 'timeout']);
const BLOCKED = new Set(['blocked_address', 'private_address_blocked', 'EGRESS_BLOCKED', 'self_address_blocked']);
const TLS_CODE = /^(CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|UNABLE_TO_|EPROTO$|HOSTNAME_MISMATCH$)/;

function byCode(code) {
  if (typeof code !== 'string' || !code) return null;
  if (BLOCKED.has(code)) return 'blocked_address';
  if (DNS.has(code)) return 'dns_failed';
  if (REFUSED.has(code)) return 'connect_refused';
  if (TIMEOUT.has(code)) return 'connect_timeout';
  if (TLS_CODE.test(code)) return 'tls_error';
  if (code === 'auth_required' || code === 'EAUTH') return 'auth_required';
  return null;
}

function byStatus(n) {
  if (!Number.isInteger(n)) return null;
  if (n === 401) return 'auth_required';
  if (n >= 400 && n <= 499) return 'http_status_4xx';
  if (n >= 500 && n <= 599) return 'http_status_5xx';
  return null;
}

/** 报错链上的每一环：自己、cause（undici 的 `fetch failed` 把真因放在这里）、AggregateError 的 errors（双栈各试一次）。 */
function* chainOf(err, depth = 0) {
  if (!err || typeof err !== 'object' || depth > 4) return;
  yield err;
  if (Array.isArray(err.errors)) for (const e of err.errors) yield* chainOf(e, depth + 1);
  if (err.cause) yield* chainOf(err.cause, depth + 1);
}

/**
 * @param {unknown} err Error、带 code 的对象，或一个码的字符串
 * @returns {typeof EGRESS_ERROR_CODES[number]}
 */
export function classifyEgressError(err) {
  if (typeof err === 'string') return byCode(err) || (EGRESS_ERROR_CODES.includes(err) ? err : 'unknown');
  if (!err || typeof err !== 'object') return 'unknown';

  // 1. 链上任何一环带着认得的码（socket / DNS / TLS / 我们自己的拒绝）
  for (const e of chainOf(err)) {
    const hit = byCode(typeof e.code === 'string' ? e.code : null) || byCode(typeof e.reason === 'string' ? e.reason : null);
    if (hit) return hit;
  }
  // 1b. fetch 自己不肯连的端口（规范里的坏端口表：1、7、9、22、25…），undici 报 `fetch failed` ← `bad port`，没有码
  for (const e of chainOf(err)) {
    if (String(e.message || '') === 'bad port') return 'blocked_address';
  }
  // 2. 未授权（SDK 的 UnauthorizedError；别的实现常见的两种说法）
  for (const e of chainOf(err)) {
    if (e.name === 'UnauthorizedError') return 'auth_required';
    if (/\bunauthorized\b|invalid_token/i.test(String(e.message || ''))) return 'auth_required';
  }
  // 3. 超时：AbortSignal.timeout / AbortController，以及我们自己的 `<label>_timeout_<n>ms`
  for (const e of chainOf(err)) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'connect_timeout';
    if (/_timeout_\d+ms$/.test(String(e.message || ''))) return 'connect_timeout';
  }
  // 4. HTTP 状态：SDK 把状态放在数字 code 上（StreamableHTTPError / SseError），别处放 status / httpStatus，再不然只在文字里
  for (const e of chainOf(err)) {
    const hit = byStatus(e.httpStatus) || byStatus(e.status) || byStatus(e.statusCode) || byStatus(typeof e.code === 'number' ? e.code : null);
    if (hit) return hit;
    const m = /\bHTTP (\d{3})\b/.exec(String(e.message || ''));
    if (m) { const s = byStatus(Number(m[1])); if (s) return s; }
  }
  // 5. 连上了但不是这个协议：内容类型不对、不是 JSON、消息过不了校验、JSON-RPC 层的错
  for (const e of chainOf(err)) {
    const msg = String(e.message || '');
    // SDK 自己的两个码不算协议不对：−32001 是它等响应等到了时限，−32000 是连接中途断了
    if (e.code === -32001) return 'connect_timeout';
    if (e.code === -32000) return 'connect_refused';
    if (e.name === 'SyntaxError' || e.name === 'ZodError' || e.name === 'McpError') return 'not_mcp';
    if (typeof e.code === 'number' && e.code < 0) return 'not_mcp';   // StreamableHTTPError(-1, 'Unexpected content type')、JSON-RPC −32xxx
    if (/unexpected content type|is not valid json|unexpected token|not json|invalid json/i.test(msg)) return 'not_mcp';
  }
  return 'unknown';
}
