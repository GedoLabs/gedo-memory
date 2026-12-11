// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * RouteContext —— 域路由模块与组合根（server.mjs）之间的**唯一**契约（架构升级方案 v2 D1′ / B2）。
 *
 * 为什么要有它：注册表迁移（P1-1.1）之后，server.mjs 里 4700 多行 handler 仍是闭包，
 * 直接抓 server 作用域的 sendJson / corsHeaders / readJsonBody / store / 各 service。
 * 要把 handler 按域搬出去，先得把这些隐式依赖收成一个显式对象——搬迁时 handler 体
 * **逐字不动**，只改「依赖从哪来」。
 *
 * 契约：
 *   - 域模块 `src/domains/<domain>/routes.mjs` 导出 `createRoutes(ctx) => RouteDef[]`，
 *     RouteDef 与 http/router.mjs 的定义相同：{ method, path, auth?, handler(req, res, { u, params, user }) }。
 *   - 域模块**不得** import server.mjs，也不得深路径 import 别的包；
 *     需要 agent 的能力由组合根经 ctx.agents 注入（边界 ratchet 不因搬迁而新增）。
 *   - ctx 在启动期一次装配并冻结；缺少任何一个必需键直接抛错——「搬过去以后某个
 *     helper 悄悄变成 undefined、请求时才 500」是这类搬迁最常见的失效形态，要在启动期就炸。
 *
 * @typedef {object} RouteContext
 * @property {object} store                   Store() 单例（lib/store.mjs）
 * @property {object} billing                 createBillingService(store)
 * @property {(res, status, data, extraHeaders?) => void} sendJson
 * @property {(res, status, text, extraHeaders?) => void} sendText
 * @property {(req?) => object} corsHeaders
 * @property {(req, opts?) => Promise<any>} readJsonBody   解析失败返回 { __parse_error: true }
 * @property {(res, err, where) => void} sendInternalError
 * @property {{ loadCareAgent: () => Promise<any> }} agents  组合根注入的 agent 加载器
 *
 * 可选键（组合根一次绑定的工厂产物 / 单例，见 src/domains/README.md「已沉淀」表）：
 * @property {object}   [MemoryFileService]  getMemoryStore() 单例
 * @property {Function} [inviteRequired]     registration-gate.createInviteRequired({ store })
 * @property {Function} [sanitizeUser] [normClient] [issueSession] [sendSocialSession] [sendAuthIdentities] [linkIdentity]
 *                                          session.createSessionHelpers(…)
 * @property {(user: object) => void} [onAccountCreated]  建号之后调（密码注册、验证码登录建号；社交首登在
 *                                          sendSocialSession 里调同一个）；组合根绑定，不抛错
 * @property {Function} [issueAndSendCode] [rejectCode]  email-code-responses.createEmailCodeResponders({ store })
 */

const REQUIRED = ['store', 'billing', 'sendJson', 'sendText', 'corsHeaders', 'readJsonBody', 'sendInternalError', 'agents'];
const FUNCTIONS = ['sendJson', 'sendText', 'corsHeaders', 'readJsonBody', 'sendInternalError'];

/**
 * @param {Partial<RouteContext> & Record<string, any>} deps
 * @returns {Readonly<RouteContext>}
 */
export function createRouteContext(deps) {
  const missing = REQUIRED.filter((k) => deps == null || deps[k] === undefined || deps[k] === null);
  if (missing.length) {
    throw new Error(`[route-context] missing required deps: ${missing.join(', ')} —— 组合根（server.mjs）装配 routeCtx 时漏了`);
  }
  for (const k of FUNCTIONS) {
    if (typeof deps[k] !== 'function') throw new Error(`[route-context] ${k} must be a function`);
  }
  if (typeof deps.agents?.loadCareAgent !== 'function') {
    throw new Error('[route-context] agents.loadCareAgent must be a function');
  }
  return Object.freeze({ ...deps });
}

export const ROUTE_CONTEXT_REQUIRED_KEYS = Object.freeze([...REQUIRED]);
