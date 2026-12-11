// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:principal — 旧树：allowRequest / allowSessionIngest / sessionRetryAfterSec 转给 host.ports.principal 上的同名方法。限流桶归 connect——MCP 与记忆接口的 REST 路由共用一份，同一条连接换个入口不该多一份额度；键与旧树相同，是主体的 rate_key 字符串*/
import { port } from '../_host/binding.mjs';

/**
 * 路由同步地用这三个的结果（旧树是同步的内存桶）。端口要是回了 Promise，`!promise` 恒为 false——限流就静默放行一切，
 * 而记忆 MCP 全档开放（旧树 lib/entitlements.mjs memoryMcpAccess，08-30）之后，这个桶是记忆接口的承重闸。所以回 Promise 直接点名抛（路由 500），不当放行处理。
 */
function syncResult(method, v) {
  if (v && typeof v.then === 'function') throw new TypeError(`@gedo/memory: host.ports.principal.${method} must return synchronously (got a Promise)`);
  return v;
}

/**
 * 请求桶扣一个令牌；扣不到 → false（路由回 429）。
 * 端口签名提案：principal.allowRequest(rateKey)——引擎传的是 `principal.rate_key`（'pat:<id>' / OAuth 的 client+用户），
 * 不是主体对象；桶名就是方法名，不另传。
 * @param {string} key
 */
export function allowRequest(key) {
  return Boolean(syncResult('allowRequest', port('principal').allowRequest(key)));
}

/** 会话桶（POST /v1/memory/sessions 整批写进来）扣一个令牌；端口签名提案：principal.allowSessionIngest(rateKey)。 */
export function allowSessionIngest(key) {
  return Boolean(syncResult('allowSessionIngest', port('principal').allowSessionIngest(key)));
}

/** 会话桶下一个令牌还要等几秒（429 的 Retry-After）；端口签名提案：principal.sessionRetryAfterSec(rateKey) → number。 */
export function sessionRetryAfterSec(key) {
  return syncResult('sessionRetryAfterSec', port('principal').sessionRetryAfterSec(key));
}
