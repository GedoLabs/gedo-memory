// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 请求侧小工具（v2 B2 从 server.mjs 沉淀到 src/http/）。
 * clientIp：nginx 已把 X-Forwarded-For 覆盖成 $remote_addr（P0-B1），取首段即真实来源。
 */
export function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
    .split(',')[0].trim();
}

/** 认得的客户端类别。`watch` 之外的值今天没有消费方，留白名单是为了别让任意串进 prompt。 */
const CLIENT_KINDS = new Set(['watch', 'desktop', 'mobile', 'web']);

/**
 * 这一轮是哪个端发来的（APPLE_WATCH_EXECUTION_2026-09 §2.3）。
 *
 * 两个来源，**token 优先**：
 *   ① `req.authClaim.c` —— 验过的 JWT claim，伪造不了。手表用自己的 token 打进来
 *      就自动是 watch 口径，客户端一个字都不用改。
 *   ② `X-Gedo-Client` 头 —— 只在 claim 没说话时才认。留着它是为了能用手机 token
 *      在模拟器 / curl 里复现表端口径，不然这条降级路径没法单独验。
 *
 * **它只用来决定「怎么说话」（简短口径 / 卡降级），绝不用于鉴权或授权**——
 * 头是客户端可写的，任何拿它当权限判据的用法都是漏洞。
 */
export function clientKind(req) {
  const fromClaim = req?.authClaim?.c;
  if (CLIENT_KINDS.has(fromClaim)) return fromClaim;
  const header = String(req?.headers?.['x-gedo-client'] || '').trim().toLowerCase();
  return CLIENT_KINDS.has(header) ? header : null;
}
