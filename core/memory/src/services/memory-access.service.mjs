// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:principal — 旧树：principalOfRequest(store, req, user) → host.ports.principal.resolve(req, user)，connectionOf(store, principal) → host.ports.principal.connectionOf(principal)（端口没给共享范围时按旧树 shareForKey(主人, 连接键) 自己算）。「这条连接是谁、按什么规矩」MCP、REST、评测壳必须同一份，归 connect；记忆接口的 REST 路由只认 PAT、只认令牌主人自己，这道门留在这里；第一个参数（引擎的 Store()）不再用*/
import { port } from '../_host/binding.mjs';
import { shareForKey } from '../mcp/memory-reads.mjs';

/**
 * REST：分发器 `auth:'pat'` 放进来的请求 → 主体；会话 token 打进来的（主人自己）、令牌对不上或已吊销 → null。
 * 主体形状与旧树 principalFromPat 相同：`{ kind, pat_id, conn_id, client_id, rate_key, user_id, scopes, redact_pii, label, host }`
 *（引擎读 rate_key / pat_id / conn_id / client_id / user_id / label / redact_pii）。
 *
 * 旧树这里只认 PAT（OAuth 访问令牌绑在 /mcp 这个资源上，RFC 8707，见 domains/memory-api/routes.mjs 顶上）。端口的 resolve 是通用的
 *（spec 写着 kind 可以是 pat / oauth / a2a），所以旧树那道门在这里照抄：请求不是 PAT 打进来的不问端口；端口给的主体不是 PAT、
 * 或不是这个用户自己的（旧树在 store.listPats(user.id) 里找，天然是他自己的）一律 null——另一账号的主体不能从这里漏进来。
 * 端口签名提案：principal.resolve(req, user)——旧树要分发器认出的 user（令牌的主人），端口今天只收 req。
 * @param {object} _store 不用
 * @param {import('node:http').IncomingMessage} req
 * @param {{ id: string }} user
 */
export function principalOfRequest(_store, req, user) {
  if (req?.gedoAuth?.via !== 'pat' || !req.gedoAuth.patId || !user?.id) return null;
  const p = port('principal').resolve(req, user);
  if (!p || p.kind !== 'pat' || p.user_id !== user.id) return null;
  return p;
}

/**
 * 这条连接的规矩，形状与旧树相同：`{ source, key, prefs, share, redactPii }`
 *（source＝{ key, label, host, … }；prefs.sessions / prefs.assistant 定会话怎么处理；share 是共享范围；redactPii 缺省开）。
 * share 由 connect 经记忆契约的 share.forKey 取（旧树同样调 mcp/memory-reads.mjs 的 shareForKey）。
 *
 * host/ports.mjs 今天写的返回是 `{ key, label, share }`（没有 source / prefs / redactPii）；两种都接，缺的按旧树补：
 * source 用 key + label（没有就用主体的 label）+ 主体的 host；prefs 缺省 `{}`（下游 prefs?.sessions 缺省就是 'candidates'）；
 * redactPii 端口没给布尔就按旧树 `principal.redact_pii !== false`（缺省开）。端口给 null 原样还（旧树不会，调用方会 500）。
 * @param {object} _store 不用
 * @param {object} principal principalOfRequest 的结果
 */
export function connectionOf(_store, principal) {
  const conn = port('principal').connectionOf(principal);
  if (!conn || typeof conn !== 'object') return conn ?? null;
  const key = conn.key ?? conn.source?.key;
  const source = conn.source && typeof conn.source === 'object'
    ? conn.source
    : { key, label: conn.label ?? principal?.label ?? null, ...(principal?.host ? { host: principal.host } : {}) };
  return {
    ...conn,
    source,
    key,
    prefs: conn.prefs && typeof conn.prefs === 'object' ? conn.prefs : {},
    // 共享范围：端口给了用端口的；没给（单机宿主、假端口）就按旧树自己算——旧 connectionOf 本来就是 shareForKey(主人, 连接键)
    share: conn.share ?? shareForKey(principal?.user_id, key),
    redactPii: typeof conn.redactPii === 'boolean' ? conn.redactPii : principal?.redact_pii !== false,
  };
}
