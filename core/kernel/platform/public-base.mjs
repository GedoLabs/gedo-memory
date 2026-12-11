// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 后端对外基址的自检。
 *
 * 背景（2026-09-09 生产实况）：nginx 用 `location /api` 挂后端并 rewrite 掉这段前缀，
 * 所以**进程看不见自己的公网路径前缀**，只能靠 `API_PUBLIC_URL` 被告知。生产上这个值
 * 是 `https://gedo.ai`（少了 /api），后果是它拼出来的每个对外 URL 都落到 web 容器上：
 *
 *   · P1 邮件的一键退订链接 → Next 的 404 页。收件端按 RFC 8058 POST 过去拿到 404，
 *     用户以为退订成功，其实订阅状态没动。
 *   · MCP OAuth 发现文档的 issuer 与 authorize/token/register 四个端点 → 同样 404。
 *
 * 这类错误**测不出来**：进程不抛异常、日志里什么都没有，单测与冒烟也无从下手，因为
 * 错的是「进程外面的世界长什么样」。所以要么让外面把真相告诉它（nginx 的
 * X-Forwarded-Prefix），要么就永远看不见。
 *
 * 这里刻意**不做任何自愈**：不猜前缀、不改写 API_PUBLIC_URL。猜错会把一个显式的
 * 配置错误变成难查的隐式行为；这个模块只负责让它在 /healthz 上现形。
 */

/** 归一化路径前缀：去掉尾斜杠，空/根一律当作无前缀。 */
function normPrefix(v) {
  const s = String(v || '').trim().replace(/\/+$/, '');
  return s && s !== '/' ? (s.startsWith('/') ? s : `/${s}`) : '';
}

/**
 * 汇报对外基址的健康状况。
 *
 * @param {import('node:http').IncomingMessage} [req] 当前请求；带上它才能读到
 *   nginx 的 X-Forwarded-Prefix。**注意 compose 的 healthcheck 是直连容器的**，
 *   不经 nginx，所以那条路径上 observed_prefix 必然是 null —— 那是正常的，
 *   不代表配置有问题。要判断生产真值，请走 `curl https://<host>/api/healthz`。
 */
export function publicBaseHealth(req) {
  const configured = String(process.env.API_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const observed = normPrefix(req?.headers?.['x-forwarded-prefix']);

  let configuredPrefix = null;
  let parseOk = false;
  if (configured) {
    try { configuredPrefix = normPrefix(new URL(configured).pathname); parseOk = true; } catch { /* 非法 URL */ }
  }

  return {
    configured: configured || null,
    // 配了才有一键退订；没配时 List-Unsubscribe 只剩 mailto 兜底。
    one_click_unsubscribe: Boolean(configured) && parseOk,
    // 只有经 nginx 进来的请求才有值；直连容器时为 null（见上方说明）。
    observed_prefix: observed || null,
    /**
     * true = 反向代理说前缀是 X，而 API_PUBLIC_URL 的路径不是 X。
     * 此时所有对外 URL 都是坏的。null = 这次请求没经过代理，无从判断。
     */
    prefix_mismatch: observed ? (configuredPrefix !== observed) : null,
  };
}
