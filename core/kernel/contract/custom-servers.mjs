// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 自定义连接器总开关。纯函数，零依赖。
 *
 * 起因：12-04/05 有人借「自定义 MCP 连接器」让后端替他连内网、元数据服务器和本站。受保护的出站（拨号时校验）上线之前，
 * 要有一个不用改 nginx 就能关掉这类入口的开关；上线之后它留作应急闸。
 *
 * `MCP_CUSTOM_SERVERS`（环境变量）三档：
 *   · `on`（缺省；没设、空串、写坏都按它）：照常。
 *   · `paused`：地址不在精选目录里的连接器——不许新建、不许测试、不许把地址改到目录以外或改 transport / command、
 *     不许发起授权、不许从停用改回启用；外部对话服务（用户自己填地址的那一类）不许存新地址、不许测试、不许派活。
 *     已经连着的照常用。精选目录的一键连接不受影响：是不是目录里的由服务端按地址认，不信客户端。
 *   · `off`：在 `paused` 之上，已有的自定义连接器不进工具目录、不建连。
 * 被拦的入口统一回 503 `{ error: 'mcp_custom_servers_paused' }`（与 12-05 nginx 临时暂停回的同一个码，客户端只认这一个）。
 *
 * 旧树与新树读的是这同一页。
 */

export const CUSTOM_SERVERS_MODES = Object.freeze(['on', 'paused', 'off']);
/** 被拦时回给客户端的错误码。 */
export const CUSTOM_SERVERS_PAUSED = 'mcp_custom_servers_paused';

/** 环境变量 → 三档之一。没设、空串、认不出的值一律 `on`（写坏另由 customServersModeProblem 报出来，不静默）。 */
export function customServersMode(env = {}) {
  const raw = String(env?.MCP_CUSTOM_SERVERS ?? '').trim().toLowerCase();
  return raw === 'paused' || raw === 'off' ? raw : 'on';
}

/** 值写了但认不出（按 `on` 处理了）→ 回原值，起动时打一行日志用；正常回 null。 */
export function customServersModeProblem(env = {}) {
  const raw = String(env?.MCP_CUSTOM_SERVERS ?? '').trim();
  if (!raw) return null;
  return CUSTOM_SERVERS_MODES.includes(raw.toLowerCase()) ? null : raw;
}

/** 超过每人自定义连接器上限时回的码（C2；409）。 */
export const CUSTOM_SERVER_LIMIT_CODE = 'mcp_server_limit';
/** 每人自定义连接器上限的缺省（C2，计划「要用户拍的事」第 3 条推荐值：20，不分套餐）。 */
export const DEFAULT_CUSTOM_SERVER_LIMIT = 20;

/**
 * 每人自定义连接器上限：`MCP_CUSTOM_SERVERS_MAX`（正整数），没设、写坏按缺省 20。精选目录的连接器不计数。
 * 12-04 一个号建了 59 个；计数看「现在有几个」，建完就删的那种（第三波）归限速与拒绝计数（计划第 10 步）。
 */
export function customServerLimit(env = {}) {
  const n = Number(String(env?.MCP_CUSTOM_SERVERS_MAX ?? '').trim());
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_CUSTOM_SERVER_LIMIT;
}

/** `paused` 与 `off`：新建、测试、改地址、授权、外部对话这些入口拦不拦。 */
export const customServersBlocked = (mode) => mode === 'paused' || mode === 'off';
/** 只有 `off`：已有的自定义连接器进不进目录、建不建连。 */
export const customServersOff = (mode) => mode === 'off';

/** 被拦时抛的错（带 code，路由据此回 503）。 */
export function customServersPausedError() {
  return Object.assign(new Error(CUSTOM_SERVERS_PAUSED), { code: CUSTOM_SERVERS_PAUSED });
}
export const isCustomServersPausedError = (e) => e?.code === CUSTOM_SERVERS_PAUSED;

/** 目录里登记的地址集合（逐字比：只去首尾空白，不做大小写与尾斜杠归一——归一出来的「差不多」地址不是目录审过的那个）。 */
export function directoryUrlSet(directory) {
  const set = new Set();
  for (const e of Array.isArray(directory) ? directory : []) {
    const u = typeof e?.url === 'string' ? e.url.trim() : '';
    if (u) set.add(u);
  }
  return set;
}

/**
 * 这台连接器算不算「自定义」：stdio 一律算；http 的看地址在不在目录里。
 * @param {{ transport?: string, url?: string }} server
 * @param {Set<string>} directoryUrls directoryUrlSet 的结果
 */
export function isCustomServer(server, directoryUrls) {
  if (!server) return true;
  if (server.transport === 'stdio') return true;
  const url = String(server.url ?? '').trim();
  return !url || !directoryUrls.has(url);
}

/** 会改变「连到哪、怎么连」的字段：改它们等于换了一台连接器。 */
const DIAL_KEYS = Object.freeze(['command', 'args', 'env', 'headers']);

/**
 * `PATCH /v1/mcp/servers/:id` 在 `paused` / `off` 下拦不拦（调用方先判过档位）。
 *   · 改完之后是自定义连接器，并且这次动了地址、transport、command、args、env、请求头 → 拦；
 *   · 改完之后是自定义连接器，并且要从停用改回启用 → 拦；
 *   · 只改 name / access、停用、把地址改成目录里的 → 不拦。
 * 目录里的连接器改请求头（填自己的 API key）不拦；地址原样带回来（没变）不算改地址。
 * @param {{ transport?: string, url?: string, enabled?: boolean }} server 库里现在的那一行
 * @param {object} body 请求体
 * @param {Set<string>} directoryUrls
 */
export function customServerPatchBlocked(server, body, directoryUrls) {
  const b = body && typeof body === 'object' ? body : {};
  const curTransport = server?.transport === 'stdio' ? 'stdio' : 'http';
  const nextTransport = b.transport !== undefined ? (b.transport === 'stdio' ? 'stdio' : 'http') : curTransport;
  const curUrl = String(server?.url ?? '');
  const nextUrl = b.url !== undefined ? String(b.url) : curUrl;
  if (!isCustomServer({ transport: nextTransport, url: nextUrl }, directoryUrls)) return false;
  const dialChanged = nextUrl.trim() !== curUrl.trim()
    || nextTransport !== curTransport
    || DIAL_KEYS.some((k) => b[k] !== undefined);
  if (dialChanged) return true;
  return b.enabled !== undefined && b.enabled !== false && server?.enabled === false;
}

/**
 * `PUT /v1/external-chat/config` 在 `paused` / `off` 下拦不拦：要启用的这一家，地址和库里存的不是同一个（含第一次接）→ 拦。
 * 断开（service_type 'none'）、只换凭据、只改调用方式不拦。
 * @param {{ endpoint?: string, enabled?: boolean } | null} existing 这一家现在存的那一条（没有就是 null）
 * @param {{ service_type?: string, endpoint?: string }} input 请求体
 */
export function externalChatSaveBlocked(existing, input) {
  const type = input?.service_type;
  if (!type || type === 'none') return false;
  const next = String(input?.endpoint ?? '').trim();
  if (!next) return false;   // 没带地址：后面的校验会回 endpoint_required，不归这里管
  const cur = existing && existing.enabled !== false ? String(existing.endpoint ?? '').trim() : '';
  return next !== cur;
}
