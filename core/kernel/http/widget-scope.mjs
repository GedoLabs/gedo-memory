// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * widget token 的路由围栏。
 *
 * iOS 桌面小组件的扩展进程拿着一枚 `c:'widget'` 的 30 天 token，放在 App 与扩展共享的
 * 钥匙串访问组里。扩展只做三件事：取快照、打勾、记一笔（外加续期）。所以这枚 token 的面
 * 就收到这几条 —— 它万一被读走，也只能看到桌面上本来就摆着的东西，读不了记忆与对话、
 * 改不了设置、开不了新会话。
 *
 * 判据是**方法 + 路径**，在 requireUser 验完签名之后、放行之前做；别的鉴权入口
 * （可选身份）一律不认这类 token。加一条路由要过 server-smoke 里那条逐条登记的断言。
 */

/** @type {ReadonlyArray<readonly [string, RegExp]>} */
export const WIDGET_TOKEN_ROUTES = Object.freeze([
  ['GET', /^\/v1\/widgets\/snapshot$/],
  ['POST', /^\/v1\/tasks\/[^/]+\/checkin$/],
  ['POST', /^\/v1\/records$/],
  ['POST', /^\/v1\/auth\/renew$/],
]);

/**
 * @param {{ method?: string, url?: string }} req
 * @returns {boolean} 这个请求在不在 widget token 的面上
 */
export function widgetTokenAllows(req) {
  const method = String(req?.method || 'GET').toUpperCase();
  let pathname;
  try { pathname = new URL(String(req?.url || '/'), 'http://localhost').pathname; } catch { return false; }
  // 反向代理可能把 /api 前缀原样带进来（本地 next rewrites 会剥掉，生产 nginx 也剥），两种都认。
  if (pathname.startsWith('/api/')) pathname = pathname.slice(4);
  return WIDGET_TOKEN_ROUTES.some(([m, re]) => m === method && re.test(pathname));
}

export default { WIDGET_TOKEN_ROUTES, widgetTokenAllows };
