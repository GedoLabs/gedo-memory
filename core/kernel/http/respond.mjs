// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 响应层单一出口（v2 B2 从 server.mjs 沉淀到 src/http/）：CORS 白名单回显、JSON/文本响应、内部错误
 * 不外泄 e.message、SSE 头。语义一字不改。
 */
import { vaultPort } from '../contract/vault-port.mjs';
import { randomId } from '../identity/crypto.mjs';
import { safeError } from '../platform/log.mjs';
import * as Metrics from '../platform/metrics.mjs';

/**
 * 「钥匙不在」的错误判别走 vault 门面（§2.2 ⑤：密封机制在 sovereignty，内核只认 contract/vault-port.mjs），
 * **调用时**才取——门面是组合根起动时登记的，import 期取会抛。起动早期（登记之前）就可能要发错误响应，
 * 那时门面还没登记：按「不是锁着的错误」处理，走普通 500——没有密封机制在跑，也就不会有锁着读不到的错误。
 */
function isVaultLockedError(e) {
  try { return vaultPort().unlock.isVaultLockedError(e) === true; } catch { return false; }
}

// CORS_ORIGIN 支持逗号分隔多域（生产 compose 即多域）。规范要求 allow-origin 是单一
// origin：按请求 Origin 白名单回显，未命中或拿不到 req 时回退首个配置值。
const CORS_ORIGINS = (process.env.CORS_ORIGIN || 'http://localhost:3000')
  .split(',').map((s) => s.trim()).filter(Boolean);

export function allowOrigin(req) {
  const origin = req?.headers?.origin;
  return origin && CORS_ORIGINS.includes(origin) ? origin : CORS_ORIGINS[0];
}

// 绝大多数 corsHeaders() 调用点拿不到 req（它们只有 res），回显便退化成 CORS_ORIGINS[0]。
// 后果是预检过、真响应却因 allow-origin 对不上被浏览器丢弃——服务端活已经干完（如重置
// 密码信已发出），前端只看到 "Failed to fetch"。这里在唯一出口用 res.req 把 origin 补正，
// 避免逐个改 650 处调用点。res.req 是 Node 原生字段（v15.7+）；拿不到就维持原值。
function fixCorsOrigin(res, headers) {
  if (!headers['access-control-allow-origin'] || !res?.req) return headers;
  return { ...headers, 'access-control-allow-origin': allowOrigin(res.req) };
}

export function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...fixCorsOrigin(res, extraHeaders),
  });
  res.end(body);
}

// P1-1.4（架构文档 M22）：内部异常不外泄 e.message——异常文本可能携带路径/内部
// 状态，且会让客户端把实现细节当契约。统一 internal_error + 关联 id，详情进日志，
// 用户报障时拿 error_id 一查即中。
export function sendInternalError(res, e, scope = 'api') {
  // 钥匙不在（sovereignty 的密封机制，经 vault 门面判别）不是故障，是「先解锁」：客户端认 423 vault_locked 去解锁再重试。
  // 放在这个出口而不是每个 handler：handler 自己 catch 住再交给这里的路径占大多数，漏一处就是 500。
  if (isVaultLockedError(e)) return sendVaultLocked(res, e);
  const errorId = randomId();
  // 只打 error_id + 类型 / 错误码 + 清洗过的一句消息 + 三帧（§3.2 3）：库抛的错误上挂着请求体、SQL 参数、pg detail。
  console.error(`[${scope}] internal error ${errorId}: ${safeError(e)}`);
  return sendJson(res, 500, { error: 'internal_error', error_id: errorId }, corsHeaders());
}

/** 423 `vault_locked`：要明文的路径撞上了没解锁的层（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §8.2）。 */
export function sendVaultLocked(res, e) {
  // 按路由计（§9.4）：某条路由持续 423 = 那条路要明文却没走预热 / 授权票，是漏接的接缝。
  try {
    const route = Metrics.normalizeRoute(String(res?.req?.url || '/').split('?')[0]);
    Metrics.incr(`vault_locked_read_denied_total{route="${res?.req?.method || 'GET'} ${route}"}`);
  } catch { /* 计数不影响响应 */ }
  return sendJson(res, 423, { error: 'vault_locked', tier: e?.tier || null }, corsHeaders());
}

export function sendText(res, status, text, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    ...fixCorsOrigin(res, extraHeaders),
  });
  res.end(text);
}

export function corsHeaders(req) {
  return {
    'access-control-allow-origin': allowOrigin(req),
    'vary': 'origin',
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    // mcp-* 头：浏览器类 MCP 客户端（inspector 等）访问 /public/mcp 需要
    // x-gedo-step-up：敏感操作的二次验证令牌；web 直连后端（不经 /api 代理）时要过预检
    'access-control-allow-headers': 'content-type,authorization,mcp-protocol-version,mcp-session-id,x-gedo-step-up',
    'access-control-expose-headers': 'mcp-session-id',
    'access-control-allow-credentials': 'true',
  };
}

export function sseHeaders(req) {
  return {
    ...corsHeaders(req),
    'content-type': 'text/event-stream; charset=utf-8',
    // `no-transform` 是给中间层看的：**禁止改写载荷，包括压缩**。
    // 2026-09-05 实测踩到：dev 时浏览器打的是 web 的 /api（Next 转发到后端），
    // Next 会给这条响应套 gzip —— 于是所有帧被压在缓冲里，界面一直转圈，
    // 直到整轮结束才一次性吐出来（curl 不带 Accept-Encoding 所以一直看不出问题）。
    // 用户看到的正是「其实已经跑了很多步，但要刷新才看得到」。
    'cache-control': 'no-cache, no-transform',
    'connection': 'keep-alive',
    // nginx 专用（它不认 no-transform 的缓冲语义）：别缓冲这条流。
    'x-accel-buffering': 'no',
  };
}
