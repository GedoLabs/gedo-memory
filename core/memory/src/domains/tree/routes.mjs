// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * tree 域路由（架构升级方案 v2 B2）：1 条，由 scripts/extract-domain-routes.mjs 从 server.mjs
 * 注册表块逐字搬出，只改依赖来源（ctx / 本包模块 import）。搬迁纪律见 ../README.md。
 */

/** @param {import('../../http/route-context.mjs').RouteContext} ctx */
export function createRoutes(ctx) {
  const { store, sendJson, corsHeaders } = ctx;
  return [
  {
    // Tree — LLM-enriched snapshot with 24h cache; rule-based fallback if no LLM.
    method: 'GET', path: '/v1/tree/snapshot',
    handler: async (req, res, { u, user }) => {
      try {
        const { getEnrichedTreeSnapshot } = await import('../../services/tree.service.mjs');
        const force = u.searchParams.get('refresh') === '1';
        const snapshot = await getEnrichedTreeSnapshot(user.id, { force });
        return sendJson(res, 200, snapshot, corsHeaders());
      } catch (err) {
        console.error('[API] tree/snapshot error:', err);
        const fallback = store.getTreeSnapshot(user.id);
        return sendJson(res, 200, { ...fallback, source: 'rules' }, corsHeaders());
      }
    },
  },
  ];
}
