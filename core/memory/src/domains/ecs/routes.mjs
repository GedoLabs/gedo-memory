// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * ecs 域路由（架构升级方案 v2 B2）：2 条，由 scripts/extract-domain-routes.mjs 从 server.mjs
 * 注册表块逐字搬出，只改依赖来源（ctx / 本包模块 import）。搬迁纪律见 ../README.md。
 */

/** @param {import('../../http/route-context.mjs').RouteContext} ctx */
export function createRoutes(ctx) {
  const { store, sendJson, corsHeaders, readJsonBody } = ctx;
  return [
  // ── obstacles 域 8 条已出走到 src/domains/obstacles/routes.mjs（v2 B2）──
  {
    method: 'POST', path: '/v1/ecs/record',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      // 一笔记录必须是 JSON 对象。数组 / 字符串 / 数字 / true 也是合法的 JSON，`!body` 拦不住它们。
      if (!body || body.__parse_error || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      }
      // 落库的只有四个分数字段；请求体里别的键（含 id / user_id / date / created_at）在
      // store.recordECS 里丢掉，不报错。
      return sendJson(res, 200, store.recordECS(user.id, body), corsHeaders());
    },
  },
  {
    method: 'GET', path: '/v1/ecs/history',
    handler: (req, res, { u, user }) => {
      const days = parseInt(u.searchParams.get('days') || '30');
      return sendJson(res, 200, { items: store.getECSHistory(user.id, { days }) }, corsHeaders());
    },
  },
  ];
}
