// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `gedo-memory` 单机宿主的管理口：运行时建号、签 / 吊销令牌、改设置与连接偏好、删号。
 * 只认管理口令（`Authorization: Bearer <GEDO_MEMORY_ADMIN_TOKEN>`）；口令没配＝整个管理口关着（403 admin_disabled），不是放开。
 *
 *   GET    /admin/users                    { users }
 *   POST   /admin/users                    { id?, email?, display_name?, language?, timezone?, tier?, settings? } → 201 { user }
 *   GET    /admin/users/:id                { user, settings, tokens }
 *   PATCH  /admin/users/:id                { email?, display_name?, language?, timezone?, tier? } → { user }
 *   DELETE /admin/users/:id                删号：记忆的目录 / 向量 + 内核 store 里这个人的全部行（含账号、令牌、设置、外部会话）→ { ok, removed }
 *   GET    /admin/users/:id/settings       { settings }（缺省值已补齐的那份，与引擎读到的同一份）
 *   PATCH  /admin/users/:id/settings       浅合并，例：{ ai_consent: { status: 'declined' } } → { settings }
 *   GET    /admin/users/:id/tokens         { tokens }（不带明文与哈希）
 *   POST   /admin/users/:id/tokens         { kind: 'pat' | 'session', scopes?, label?, host?, redact_pii?, prefs?, share?, expires_at? }
 *                                          → 201 { token: <明文，只这一次>, id, kind, scopes, prefix, … }
 *   PATCH  /admin/tokens/:id               连接偏好：{ label?, host?, scopes?, redact_pii?, prefs?: { sessions, assistant }, share? } → { token }
 *   DELETE /admin/tokens/:id               吊销，即时生效 → { ok, token }
 *
 * PAT 的 scope 只许是记忆路由里真有的那几个（bootstrap 从路由表算出来交进来）；prefs 照引擎的 SESSION_POLICIES / ASSISTANT_POLICIES。
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { SESSION_POLICIES, ASSISTANT_POLICIES, TOKEN_KINDS } from './standalone-store.mjs';

export const ADMIN_PREFIX = '/admin/';
const MIN_ADMIN_TOKEN = 16;
const MAX_JSON_FIELD = 16 * 1024;

const digest = (v) => createHash('sha256').update(String(v)).digest();
const bearer = (req) => {
  const h = String(req.headers?.authorization || '');
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
};
const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const tooBig = (v) => { try { return JSON.stringify(v).length > MAX_JSON_FIELD; } catch { return true; } };
const bad = (message, error = 'invalid_input') => Object.assign(new Error(message), { status: 400, error });

/** 管理口令：没配回 null；配了但太短 → 抛（宁可起不来，也不开一个弱口令的管理口）。 */
export function adminTokenFrom(value) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  if (s.length < MIN_ADMIN_TOKEN) throw new Error(`gedo-memory: admin token must be at least ${MIN_ADMIN_TOKEN} chars (GEDO_MEMORY_ADMIN_TOKEN)`);
  return s;
}

function parseTokenBody(body, { patScopes, partial = false } = {}) {
  const out = {};
  if (!partial) {
    const kind = body.kind ?? 'pat';
    if (!TOKEN_KINDS.includes(kind)) throw bad('kind must be pat | session');
    out.kind = kind;
  }
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || body.scopes.some((x) => typeof x !== 'string')) throw bad('scopes must be an array of strings');
    const unknown = body.scopes.filter((x) => !patScopes.has(x));
    if (unknown.length) throw Object.assign(bad(`unknown scopes: ${unknown.join(', ')}`, 'invalid_scope'), { extra: { allowed: [...patScopes].sort() } });
    out.scopes = body.scopes;
  }
  if (!partial && out.kind === 'pat' && !(out.scopes?.length)) throw Object.assign(bad('a pat needs at least one scope', 'scopes_required'), { extra: { allowed: [...patScopes].sort() } });
  for (const k of ['label', 'host']) if (body[k] !== undefined) { if (body[k] !== null && typeof body[k] !== 'string') throw bad(`${k} must be a string`); out[k] = body[k]; }
  if (body.redact_pii !== undefined) { if (typeof body.redact_pii !== 'boolean') throw bad('redact_pii must be a boolean'); out.redactPii = body.redact_pii; }
  if (body.prefs !== undefined) {
    if (!isPlainObject(body.prefs)) throw bad('prefs must be an object');
    const { sessions, assistant, ...rest } = body.prefs;
    if (Object.keys(rest).length) throw bad(`unknown prefs keys: ${Object.keys(rest).join(', ')}`);
    if (sessions !== undefined && !SESSION_POLICIES.includes(sessions)) throw bad(`prefs.sessions must be one of ${SESSION_POLICIES.join(' | ')}`);
    if (assistant !== undefined && !ASSISTANT_POLICIES.includes(assistant)) throw bad(`prefs.assistant must be one of ${ASSISTANT_POLICIES.join(' | ')}`);
    out.prefs = { ...(sessions !== undefined ? { sessions } : {}), ...(assistant !== undefined ? { assistant } : {}) };
  }
  if (body.share !== undefined) {
    if (body.share !== null && !isPlainObject(body.share)) throw bad('share must be an object or null');
    if (tooBig(body.share)) throw bad('share is too large');
    out.share = body.share;
  }
  if (body.expires_at !== undefined && body.expires_at !== null) {
    if (partial) throw bad('expires_at cannot be changed; issue a new token');
    const t = Date.parse(body.expires_at);
    if (!Number.isFinite(t) || t <= Date.now()) throw bad('expires_at must be a future ISO date');
    out.expiresAt = new Date(t).toISOString();
  }
  return out;
}

/**
 * @param {{ store, ports, adminToken: string|null, patScopes: Set<string>, wipeUser: (userId) => Promise<object>, http: object }} deps
 * @returns {(req, res, u: URL) => Promise<boolean>}  处理了回 true（不是 /admin/ 下的路径回 false）
 */
export function createAdminHandler({ store, ports, adminToken, patScopes, wipeUser, http }) {
  const want = adminToken ? digest(adminToken) : null;
  const send = (res, status, body) => http.sendJson(res, status, body, http.corsHeaders());
  const router = http.createRouter();
  const userOr404 = (res, id) => {
    const user = store.users.get(id);
    if (!user) { send(res, 404, { error: 'user_not_found' }); return null; }
    return user;
  };
  const body = async (req) => {
    const b = await http.readJsonBody(req);
    if (b == null) return {};
    if (b.__parse_error) throw bad(b.__too_large ? 'body too large' : 'bad json', b.__too_large ? 'too_large' : 'bad_json');
    if (!isPlainObject(b)) throw bad('body must be a JSON object');
    return b;
  };
  const route = (method, path, handler) => ({ method, path, auth: 'public', handler });

  router.addAll([
    route('GET', '/admin/users', async (_req, res) => send(res, 200, { users: store.users.list() })),
    route('POST', '/admin/users', async (req, res) => {
      const b = await body(req);
      if (b.settings !== undefined && (!isPlainObject(b.settings) || tooBig(b.settings))) throw bad('settings must be an object (≤16 KB)');
      const user = store.users.create(b);
      if (b.settings) store.settings.patch(user.id, b.settings);
      return send(res, 201, { user });
    }),
    route('GET', '/admin/users/:id', async (_req, res, { params }) => {
      const user = userOr404(res, params.id); if (!user) return;
      return send(res, 200, { user, settings: ports.identity.settings(user.id), tokens: store.tokens.list(user.id).map(({ token_hash: _h, ...t }) => t) });
    }),
    route('PATCH', '/admin/users/:id', async (req, res, { params }) => {
      if (!userOr404(res, params.id)) return;
      return send(res, 200, { user: store.users.update(params.id, await body(req)) });
    }),
    route('DELETE', '/admin/users/:id', async (_req, res, { params }) => {
      if (!userOr404(res, params.id)) return;
      const removed = await wipeUser(params.id);
      return send(res, 200, { ok: true, removed });
    }),
    route('GET', '/admin/users/:id/settings', async (_req, res, { params }) => {
      if (!userOr404(res, params.id)) return;
      return send(res, 200, { settings: ports.identity.settings(params.id) });
    }),
    route('PATCH', '/admin/users/:id/settings', async (req, res, { params }) => {
      if (!userOr404(res, params.id)) return;
      const b = await body(req);
      if (tooBig(b)) throw bad('settings patch is too large');
      ports.identity.patchSettings(params.id, b);
      return send(res, 200, { settings: ports.identity.settings(params.id) });
    }),
    route('GET', '/admin/users/:id/tokens', async (_req, res, { params }) => {
      if (!userOr404(res, params.id)) return;
      return send(res, 200, { tokens: store.tokens.list(params.id, { includeRevoked: true }).map(({ token_hash: _h, ...t }) => t) });
    }),
    route('POST', '/admin/users/:id/tokens', async (req, res, { params }) => {
      if (!userOr404(res, params.id)) return;
      const opts = parseTokenBody(await body(req), { patScopes });
      const { token, row } = store.tokens.issue(params.id, opts);
      return send(res, 201, { ...row, token });
    }),
    route('PATCH', '/admin/tokens/:id', async (req, res, { params }) => {
      const cur = store.tokens.get(params.id);
      if (!cur || cur.revoked_at) return send(res, 404, { error: 'token_not_found' });
      const patch = parseTokenBody(await body(req), { patScopes, partial: true });
      if (cur.kind === 'pat' && patch.scopes && !patch.scopes.length) throw bad('a pat needs at least one scope', 'scopes_required');
      return send(res, 200, { token: store.tokens.update(params.id, patch) });
    }),
    route('DELETE', '/admin/tokens/:id', async (_req, res, { params }) => {
      const token = store.tokens.revoke(params.id);
      if (!token) return send(res, 404, { error: 'token_not_found' });
      return send(res, 200, { ok: true, token });
    }),
  ]);

  return async function handleAdmin(req, res, u) {
    if (!u.pathname.startsWith(ADMIN_PREFIX) && u.pathname !== '/admin') return false;
    if (!want) { send(res, 403, { error: 'admin_disabled', hint: 'set GEDO_MEMORY_ADMIN_TOKEN (≥16 chars) to enable the admin API' }); return true; }
    const got = digest(bearer(req));
    if (!bearer(req) || !timingSafeEqual(got, want)) { send(res, 401, { error: 'unauthorized' }); return true; }
    const hit = router.match(req.method, u.pathname);
    if (!hit) { send(res, 404, { error: 'not_found' }); return true; }
    try {
      await hit.route.handler(req, res, { u, params: hit.params });
    } catch (e) {
      if (res.headersSent) { try { res.end(); } catch { /* 连接已断 */ } return true; }
      if (e?.status === 400) send(res, 400, { error: e.error ?? 'invalid_input', message: e.message, ...(e.extra ?? {}) });
      else if (e?.code === 'user_exists') send(res, 409, { error: 'user_exists', message: e.message });
      else if (e?.code === 'invalid_input') send(res, 400, { error: 'invalid_input', message: e.message });
      else if (e?.code === 'not_found') send(res, 404, { error: 'not_found', message: e.message });
      else http.sendInternalError(res, e, 'gedo-memory.admin');
    }
    return true;
  };
}

export default { createAdminHandler, adminTokenFrom, ADMIN_PREFIX };
