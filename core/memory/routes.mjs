// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/memory 的路由（与旧 router 同形：{ method, path, auth?, scope?, handler(req, res, ctx) }，ctx = { u, params, user }）。
 * URL、状态码、错误码与响应形状照旧——路由体都是旧树原样：
 *   src/domains/memory/routes.mjs      /v1/memory/*（75 条，旧 domains/memory）
 *   src/domains/memory-api/routes.mjs  记忆即服务的 PAT 接口（8 条：/v1/memory/recall、/v1/memory/sessions*、/v1/connections/ai/:key/sessions*）
 *   src/domains/tree/routes.mjs        /v1/tree/snapshot
 *   src/domains/ecs/routes.mjs         /v1/ecs/record、/v1/ecs/history
 *   routes/me.mjs                      me 域里归记忆的 29 条（§5.12，挑块拼成）
 *   routes/reply-preferences.mjs       回复偏好 2 条（旧 settings 路由文件里归记忆的那一块，11-16）
 *   routes/pages.mjs                   1.0「记忆」那几页要的几样（12-25，新写的，旧树没有）
 *   routes/command.mjs                 1.0「记忆」那几页的「说一句就改」（12-25，新写的，旧树没有）
 * 一共 115 条（文件头写时的数；之后 + 图鉴卡用处 1、回复偏好 2，现 118）。前四份是引擎拷贝的一部分（migration/ledger.json 记着来源哈希）；它们要的 RouteContext 由 routes/context.mjs 按宿主拼。
 * createRoutes(host) 先绑宿主（引擎的适配器要它），同一个 method + path 出现两次即抛。
 */
import { bindHost } from './src/_host/binding.mjs';
import { createRouteContextFor } from './routes/context.mjs';
import { createRoutes as memoryRoutes } from './src/domains/memory/routes.mjs';
import { createRoutes as memoryApiRoutes } from './src/domains/memory-api/routes.mjs';
import { createRoutes as treeRoutes } from './src/domains/tree/routes.mjs';
import { createRoutes as ecsRoutes } from './src/domains/ecs/routes.mjs';
import { createMeRoutes } from './routes/me.mjs';
import { createReplyPreferenceRoutes } from './routes/reply-preferences.mjs';
import { createPageRoutes } from './routes/pages.mjs';
import { createCommandRoutes } from './routes/command.mjs';

function noDuplicates(list) {
  const seen = new Set();
  for (const r of list) {
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) throw new Error(`memory routes: duplicate ${key}`);
    seen.add(key);
  }
  return list;
}

export function createRoutes(host) {
  if (!host) throw new TypeError('memory createRoutes(host): host is required');
  bindHost(host);
  const ctx = createRouteContextFor(host);
  return noDuplicates([...memoryRoutes(ctx), ...memoryApiRoutes(ctx), ...treeRoutes(ctx), ...ecsRoutes(ctx), ...createMeRoutes(ctx), ...createReplyPreferenceRoutes(ctx), ...createPageRoutes(ctx), ...createCommandRoutes(ctx)]);
}

/**
 * 路由组 → 那一份路由文件。
 * 组名与本文件头的八份一一对应；并起来就是 createRoutes(host) 的全表。
 */
export const ROUTE_GROUPS = Object.freeze({
  memory: memoryRoutes, memoryApi: memoryApiRoutes, tree: treeRoutes, ecs: ecsRoutes, me: createMeRoutes, replyPreferences: createReplyPreferenceRoutes, pages: createPageRoutes, command: createCommandRoutes,
});

/** 只要其中几组：同样先绑宿主、同一个 RouteContext；组名不认识即抛。 */
export function createRoutesFor(host, groups = []) {
  if (!host) throw new TypeError('memory createRoutesFor(host, groups): host is required');
  for (const g of groups) if (!ROUTE_GROUPS[g]) throw new Error(`memory routes: unknown group "${g}" (${Object.keys(ROUTE_GROUPS).join(' / ')})`);
  bindHost(host);
  const ctx = createRouteContextFor(host);
  return noDuplicates(groups.flatMap((g) => ROUTE_GROUPS[g](ctx)));
}

export default { createRoutes, createRoutesFor, ROUTE_GROUPS };
