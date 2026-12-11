// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * P1-1.1 声明式路由注册表（架构文档 D1）。
 *
 * 绞杀式迁移的「表」半边：server.mjs 的分发器先查表，未命中落回存量 if 链。
 * 新增路由一律走表；存量 183 处精确分支 + 47 处 regex 按域分批迁入。
 *
 * 路由定义：{ method, path, auth?, handler }
 *   - path：'/v1/twin/status' 精确，或 '/v1/push/devices/:deviceId' 参数化
 *   - auth：缺省 'user'（分发器统一执行 requireUser）；公开路由**必须**显式
 *     'public'——「漏写即裸奔」的静默失败模式从此变成「漏写即多一层鉴权」，
 *     公开面审计 = grep 一个字段（H21/M21）；'internal' 为服务间通道
 *     （ADMIN_INTERNAL_TOKEN + 反代理头校验，见 server.mjs 分发器）；
 *     'call' 为通话内部通道（CALL_INTERNAL_SECRET + 单通话令牌）；'talk' 为对话线通道
 *     （CALL_TALK_SECRET + 单通话令牌，允许公网来的）
 *   - handler(req, res, ctx)：ctx = { u, params, user }（auth:'public' 时 user=null）
 *
 * 匹配语义：精确表优先于参数化路由；参数化按注册序扫（段数+字面段全等才命中），
 * 参数段做 decodeURIComponent（与存量 regex 分支行为对齐）。
 *
 * 纯机制模块：不 import server 的任何符号，保持零依赖、可独立单测。
 */

// 'pat'：会话 token 或带 scope 的 PAT 都放行（route.scope 必填），分发器走 requireUserOrPatScope
// 'call'：通话内部通道（CALL_INTERNAL_SECRET + 单通话令牌，见 http/auth.mjs 的 requireCallCaller）。
// 'call-agent'：同一把密钥但**不要求单通话令牌** —— 只给派单流用（订流时还没有哪一通电话）。
// 与 'internal' 分开是因为两把密钥的泄露后果不同，也为了各自能独立轮换。
// 'talk'：对话线 talk-agent（托管在 LiveKit Cloud，**从公网进来**）：自己那把密钥（CALL_TALK_SECRET）+ 单通话令牌，
// 见 http/auth.mjs 的 requireTalkCaller。
// 'talk-inbound'：对话线接到一通电话、还没有通话的那一刻（分身电话）：只有那把密钥，没有单通话令牌；handler 再去 LiveKit 反查房间。
const VALID_AUTH = new Set(['user', 'public', 'internal', 'pat', 'call', 'call-agent', 'talk', 'talk-inbound']);

export function createRouter() {
  const exact = new Map();   // 'METHOD /path' → route
  const paramRoutes = [];    // { ...route, segs: string[] }
  const keys = new Set();    // 重复注册检测（含参数化）
  const registered = [];

  function add(def) {
    const method = String(def?.method || '').toUpperCase();
    const path = def?.path;
    if (!method || typeof path !== 'string' || !path.startsWith('/') || typeof def.handler !== 'function') {
      throw new Error(`[router] invalid route definition: ${method} ${path}`);
    }
    const auth = def.auth ?? 'user';
    if (!VALID_AUTH.has(auth)) {
      throw new Error(`[router] route ${method} ${path}: auth must be one of ${[...VALID_AUTH].join(' | ')}`);
    }
    if (auth === 'pat' && (typeof def.scope !== 'string' || !def.scope)) {
      throw new Error(`[router] route ${method} ${path}: auth 'pat' requires a scope string`);
    }
    const key = `${method} ${path}`;
    if (keys.has(key)) throw new Error(`[router] duplicate route: ${key}`);
    keys.add(key);
    const route = { method, path, auth, handler: def.handler, ...(auth === 'pat' ? { scope: def.scope } : {}) };
    if (path.includes(':')) {
      paramRoutes.push({ ...route, segs: path.split('/') });
    } else {
      exact.set(key, route);
    }
    registered.push(route);
    return route;
  }

  function addAll(defs) {
    for (const d of defs) add(d);
  }

  function match(method, pathname) {
    const m = String(method || '').toUpperCase();
    const hit = exact.get(`${m} ${pathname}`);
    if (hit) return { route: hit, params: {} };
    const parts = pathname.split('/');
    outer: for (const r of paramRoutes) {
      if (r.method !== m || r.segs.length !== parts.length) continue;
      const params = {};
      for (let i = 0; i < r.segs.length; i++) {
        const seg = r.segs[i];
        if (seg.startsWith(':')) {
          try { params[seg.slice(1)] = decodeURIComponent(parts[i]); }
          catch { params[seg.slice(1)] = parts[i]; }
        } else if (seg !== parts[i]) {
          continue outer;
        }
      }
      return { route: r, params };
    }
    return null;
  }

  /** 机器可读的路由清单（openapi 比对 / 公开面审计 / 冒烟测试驱动）。 */
  function list() {
    return registered.map(({ method, path, auth }) => ({ method, path, auth }));
  }

  return { add, addAll, match, list };
}

export default { createRouter };
