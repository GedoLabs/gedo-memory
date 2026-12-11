// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * llm 域路由（架构升级方案 v2 B2）：1 条，由 scripts/extract-domain-routes.mjs 从 server.mjs
 * 注册表块逐字搬出，只改依赖来源（ctx / 本包模块 import）。搬迁纪律见 ../README.md。
 */

/** @param {import('../http/route-context.mjs').RouteContext} ctx */
export function createRoutes(ctx) {
  const { sendJson, corsHeaders, llmRouter } = ctx;
  return [
  // ── conversations 域 7 条已出走到 src/domains/conversations/routes.mjs（v2 B2）──
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L2334-2337
    method: 'GET', path: '/v1/llm/status', auth: 'public',
    handler: async (req, res, { u, params, user }) => {
      const status = llmRouter.getStatus();
      return sendJson(res, 200, status, corsHeaders());
    },
  },
  ];
}
