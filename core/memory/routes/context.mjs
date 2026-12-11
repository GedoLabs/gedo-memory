// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆的路由拿到的 RouteContext。搬来的路由文件（src/domains/*\/routes.mjs、
 * ./me.mjs）原样从 ctx 解构这几样，这里按宿主拼出来：
 *   store              引擎的 Store 适配器（src/lib/store.mjs）
 *   billing            src/services/billing.service.mjs 适配器（resolveUserTier / checkEntitlement / recordUsage / getMonthlyUsage 经端口）
 *   MemoryFileService  getMemoryStore()（调用时现取）
 *   sendJson / sendText / corsHeaders / readJsonBody / sendInternalError
 *                      内核 http 子模块有同名函数（core/kernel/http/index.mjs 原名导出）就用它；没有（测试台的假内核）就用下面
 *                      与旧 http/respond.mjs、http/body.mjs 逐字同义的本地版
 *
 * @typedef {object} RouteContext
 */
import { randomUUID } from 'node:crypto';
import { Store } from '../src/lib/store.mjs';
import { createBillingService } from '../src/services/billing.service.mjs';
import { getMemoryStore } from '../src/memory/store/index.mjs';
import { lazyObject } from '../src/_host/binding.mjs';

// ── 旧 http/respond.mjs 的本地版（内核没给时用）───────────────────────────────
const CORS_ORIGINS = () => (process.env.CORS_ORIGIN || 'http://localhost:3000').split(',').map((s) => s.trim()).filter(Boolean);
function allowOrigin(req) {
  const origin = req?.headers?.origin;
  const list = CORS_ORIGINS();
  return origin && list.includes(origin) ? origin : list[0];
}
function fixCorsOrigin(res, headers) {
  if (!headers['access-control-allow-origin'] || !res?.req) return headers;
  return { ...headers, 'access-control-allow-origin': allowOrigin(res.req) };
}
function writeHead(res, status, headers) {
  if (typeof res.writeHead === 'function') return res.writeHead(status, headers);
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader?.(k, v);
}
const local = {
  sendJson(res, status, data, extraHeaders = {}) {
    const body = JSON.stringify(data);
    writeHead(res, status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...fixCorsOrigin(res, extraHeaders) });
    res.end(body);
  },
  sendText(res, status, text, extraHeaders = {}) {
    writeHead(res, status, { 'content-type': 'text/plain; charset=utf-8', ...fixCorsOrigin(res, extraHeaders) });
    res.end(text);
  },
  corsHeaders(req) {
    return {
      'access-control-allow-origin': allowOrigin(req),
      'vary': 'origin',
      'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'access-control-allow-headers': 'content-type,authorization,mcp-protocol-version,mcp-session-id,x-gedo-step-up',
      'access-control-expose-headers': 'mcp-session-id',
      'access-control-allow-credentials': 'true',
    };
  },
  /** 旧 http/body.mjs：解析失败 { __parse_error: true }、超限再加 __too_large、断流 / 空体 null。测试台的 req 直接带 body 时原样用它。 */
  async readJsonBody(req, { limit = 1024 * 1024 } = {}) {
    if (req && typeof req[Symbol.asyncIterator] !== 'function') return req.body ?? null;
    const chunks = [];
    let total = 0;
    try {
      for await (const chunk of req) {
        total += chunk.length;
        if (total > limit) { req.destroy?.(); return { __parse_error: true, __too_large: true }; }
        chunks.push(chunk);
      }
    } catch { return null; }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return { __parse_error: true }; }
  },
};

/** @returns {RouteContext} */
export function createRouteContextFor(host) {
  const http = host?.kernel?.http ?? {};
  const pick = (name) => (typeof http[name] === 'function' ? http[name].bind(http) : local[name]);
  const sendJson = typeof http.corsHeaders === 'function' ? pick('sendJson') : local.sendJson; // 内核只给了三参的 sendJson（假内核）时不用它：路由要带头
  const corsHeaders = pick('corsHeaders');
  const vaultLocked = (e) => {
    try { return Boolean(host?.kernel?.vault?.unlock?.isVaultLockedError?.(e)) || e?.code === 'vault_locked'; } catch { return e?.code === 'vault_locked'; }
  };
  /** 旧 sendInternalError：钥匙不在回 423 vault_locked；其余 500 internal_error + error_id，详情只进日志。 */
  const sendInternalError = typeof http.sendInternalError === 'function' ? http.sendInternalError.bind(http) : (res, e, scope = 'api') => {
    if (vaultLocked(e)) return sendJson(res, 423, { error: 'vault_locked', tier: e?.tier || null }, corsHeaders());
    const errorId = randomUUID();
    (host?.kernel?.log ?? console).error?.(`[${scope}] internal error ${errorId}: ${e?.name || 'Error'}: ${String(e?.message || e).slice(0, 200)}`);
    return sendJson(res, 500, { error: 'internal_error', error_id: errorId }, corsHeaders());
  };
  return Object.freeze({
    store: Store(),
    billing: createBillingService(Store()),
    MemoryFileService: lazyObject(() => getMemoryStore()),
    sendJson,
    sendText: typeof http.corsHeaders === 'function' ? pick('sendText') : local.sendText,
    corsHeaders,
    readJsonBody: pick('readJsonBody'),
    sendInternalError,
  });
}
