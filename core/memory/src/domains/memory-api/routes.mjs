// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * memory-api 域：别的 AI 往你的记忆里写整段对话、读回它自己写过的东西（记忆即服务方案 §3.3 / §4.3）。
 *
 * 连接用的（只认 PAT：范围、档位、读回的归属都按「这一条连接」算，你自己的会话没有这一条——回 400 pat_required）：
 *   POST /v1/memory/sessions                      一批消息（memory.ingest）；怎么处理由主人按连接选
 *   GET  /v1/memory/sessions                      它写进来的会话清单（memory.ingest）
 *   GET  /v1/memory/sessions/:id                  其中一段（按它自己的会话号，memory.ingest）
 *   GET  /v1/memory/session-batches/:requestId    一批的处理状态（memory.ingest）
 *   GET  /v1/memory/sessions/:id/messages         读回那一段的原话（memory.read；按共享范围与原文账本，被藏的轮不出）
 *   POST /v1/memory/recall                        检索（memory.read）：与 MCP memory_search 同一份实现；include_sessions
 *                                                 再合进它自己写进来的会话原话；top_k ≤ 100；render:'answer' 带日期
 *
 * 主人用的（会话登录）：
 *   GET    /v1/connections/ai/:key/sessions                  这条连接写进来的会话
 *   DELETE /v1/connections/ai/:key/sessions/:conversationId  删一段：原文与未定候选一起删，已收下的记忆留着
 *
 * OAuth 访问令牌不在这里用：它绑在 /mcp 这个资源上（RFC 8707）。经 OAuth 接入的宿主只会经 MCP 提一条条候选。
 */
import * as SessionIngest from '../../services/session-ingest.service.mjs';
import { principalOfRequest, connectionOf } from '../../services/memory-access.service.mjs';
import * as RateBuckets from '../../mcp/rate-buckets.mjs';
import { searchMemories, readOwnSession, titlesFor } from '../../mcp/memory-reads.mjs';
import { MEMORY_CONTRACT_VERSION } from '../../mcp/memory-mcp-server.mjs';
import { ensureVaultSession } from '../../http/vault-session.mjs';

/** REST 检索的条数上限（AML 契约 top_k = 100，超出即契约错误；MCP 那边仍是 20）。 */
const RECALL_MAX_TOP_K = 100;

const SOURCE_KEY_RE = /^(oauth|pat|a2a):[A-Za-z0-9_.:-]{1,200}$/;

/** @param {import('../../http/route-context.mjs').RouteContext} ctx */
export function createRoutes(ctx) {
  const { store, sendJson, corsHeaders, readJsonBody } = ctx;

  /** 连接（PAT）进来的请求 → { principal, conn }；不是就回错、给 null。 */
  const connectionOfRequest = (req, res, user) => {
    const principal = principalOfRequest(store, req, user);
    if (!principal) {
      sendJson(res, req.gedoAuth?.via === 'pat' ? 401 : 400, { error: req.gedoAuth?.via === 'pat' ? 'unauthorized' : 'pat_required' }, corsHeaders());
      return null;
    }
    return { principal, conn: connectionOf(store, principal) };
  };

  const audit = (principal, tool, summary, extra = {}) => {
    try {
      return store.addPatAudit(principal.user_id, {
        pat_id: principal.pat_id, conn_id: principal.conn_id, client_id: principal.client_id,
        tool, summary: String(summary || '').slice(0, 80), ...extra,
      });
    } catch (e) {
      console.error('[memory-api] audit write failed:', e?.message || e);
      return null;
    }
  };

  /** 对方自报的用途（与 MCP 的 purpose 同一条规矩：一行、去控制字符、截到 120 字，不参与任何判定）。 */
  const cleanPurpose = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120) : '') || null;

  return [
    {
      method: 'POST', path: '/v1/memory/recall', auth: 'pat', scope: 'memory.read',
      handler: async (req, res, { user }) => {
        const c = connectionOfRequest(req, res, user);
        if (!c) return;
        if (!RateBuckets.allowRequest(c.principal.rate_key)) {
          return sendJson(res, 429, { error: 'rate_limited' }, { ...corsHeaders(), 'retry-after': '2' });
        }
        const body = await readJsonBody(req);
        if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        if (!query) return sendJson(res, 400, { error: 'query_required' }, corsHeaders());
        const topK = body.top_k === undefined ? 10 : Number(body.top_k);
        if (!Number.isInteger(topK) || topK < 1 || topK > RECALL_MAX_TOP_K) {
          return sendJson(res, 400, { error: 'invalid_input', detail: `top_k must be an integer from 1 to ${RECALL_MAX_TOP_K}` }, corsHeaders());
        }
        if (body.render !== undefined && body.render !== 'gmp' && body.render !== 'answer') {
          return sendJson(res, 400, { error: 'invalid_input', detail: "render must be 'gmp' or 'answer'" }, corsHeaders());
        }
        const includeSessions = body.include_sessions === true;
        // 外部 AI 来读、主人多半不在场：碎片用 mcp 那份钥匙；要读原话（原文层＝档案层）多要一层
        if (!(await ensureVaultSession(req, res, user.id, { purpose: includeSessions ? 'mcp_sessions' : 'mcp' }))) return;
        // 先记再读（记不下就不读）：护照「谁读过什么」与隐私政策说的是每次读取都有记录
        let auditId = null;
        try {
          auditId = store.addPatAudit(user.id, {
            pat_id: c.principal.pat_id, conn_id: c.principal.conn_id, client_id: c.principal.client_id,
            tool: 'memory_recall', summary: query.slice(0, 80), purpose: cleanPurpose(body.purpose), include_sessions: includeSessions,
          });
        } catch (e) {
          console.error('[memory-api] audit write failed:', e?.message || e);
          return sendJson(res, 500, { error: 'internal_error' }, corsHeaders());
        }
        const r = await searchMemories(user.id, {
          query, limit: topK, maxLimit: RECALL_MAX_TOP_K, budget: null,
          type: typeof body.type === 'string' ? body.type : undefined,
          redactPii: c.conn.redactPii, share: c.conn.share,
          render: body.render === 'answer' ? 'answer' : 'gmp',
          ...(includeSessions ? {
            includeSessions: true, sourceKey: c.conn.key, assistantLabel: c.principal.label || null,
            sessionIds: Array.isArray(body.session_ids) ? body.session_ids.filter((x) => typeof x === 'string').slice(0, 50) : null,
          } : {}),
          since: typeof body.since === 'string' ? body.since : null,
        });
        try { if (auditId) store.attachPatAuditRefs(user.id, auditId, (r.items || []).map((x) => x.id).filter(Boolean)); } catch { /* 记不下不影响这次读 */ }
        try { store.touchPat(c.principal.pat_id); } catch { /* 展示用 */ }
        const { items, ...env } = r;
        // REST 的信封用 data（与 MCP 的 items 逐条相同）
        return sendJson(res, 200, { contract_version: MEMORY_CONTRACT_VERSION, ...env, data: items }, corsHeaders());
      },
    },
    {
      method: 'GET', path: '/v1/memory/sessions/:id/messages', auth: 'pat', scope: 'memory.read',
      handler: async (req, res, { params, user }) => {
        const c = connectionOfRequest(req, res, user);
        if (!c) return;
        if (!RateBuckets.allowRequest(c.principal.rate_key)) {
          return sendJson(res, 429, { error: 'rate_limited' }, { ...corsHeaders(), 'retry-after': '2' });
        }
        if (!(await ensureVaultSession(req, res, user.id, { purpose: 'mcp_sessions' }))) return;
        const r = readOwnSession(user.id, c.conn.key, params.id, { redactPii: c.conn.redactPii, share: c.conn.share, assistantLabel: c.principal.label || null });
        if (!r) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
        audit(c.principal, 'memory_session_read', r.title || params.id, { counts: { turns: r.turns.length } });
        return sendJson(res, 200, { contract_version: MEMORY_CONTRACT_VERSION, ...r }, corsHeaders());
      },
    },
    {
      method: 'POST', path: '/v1/memory/sessions', auth: 'pat', scope: 'memory.ingest',
      handler: async (req, res, { user }) => {
        const c = connectionOfRequest(req, res, user);
        if (!c) return;
        if (!RateBuckets.allowSessionIngest(c.principal.rate_key)) {
          const after = RateBuckets.sessionRetryAfterSec(c.principal.rate_key);
          audit(c.principal, 'memory_sessions_write', '', { outcome: 'denied', reason: 'rate_limited' });
          return sendJson(res, 429, { error: 'rate_limited', detail: 'too many conversation batches from this connection' }, { ...corsHeaders(), 'retry-after': String(after) });
        }
        const body = await readJsonBody(req);
        if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
        const r = await SessionIngest.ingestBatch(c.principal, c.conn, body);
        // 护照「谁读过什么」：写进来一段对话也是一次调用（被拒的也记，不算「用过」）
        if (r.status < 300) {
          audit(c.principal, 'memory_sessions_write', body.title || body.session_id, { counts: { messages: r.body?.stored?.messages ?? 0 } });
        } else if (r.status !== 400) {
          audit(c.principal, 'memory_sessions_write', body.session_id, { outcome: 'denied', reason: r.body?.error || 'error' });
        }
        return sendJson(res, r.status, r.body, { ...corsHeaders(), ...(r.headers || {}) });
      },
    },
    {
      method: 'GET', path: '/v1/memory/sessions', auth: 'pat', scope: 'memory.ingest',
      handler: (req, res, { u, user }) => {
        const c = connectionOfRequest(req, res, user);
        if (!c) return;
        const limit = Number(u.searchParams.get('limit')) || 50;
        const titleOf = titlesFor(user.id);
        return sendJson(res, 200, { items: SessionIngest.listSessions(user.id, { sourceKey: c.conn.key, limit }).map((r) => ({ ...r, title: titleOf(r.title) })) }, corsHeaders());
      },
    },
    {
      method: 'GET', path: '/v1/memory/sessions/:id', auth: 'pat', scope: 'memory.ingest',
      handler: (req, res, { params, user }) => {
        const c = connectionOfRequest(req, res, user);
        if (!c) return;
        const row = SessionIngest.findOwnSession(user.id, c.conn.key, params.id);
        if (!row) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
        return sendJson(res, 200, { ...row, title: titlesFor(user.id)(row.title) }, corsHeaders());
      },
    },
    {
      method: 'GET', path: '/v1/memory/session-batches/:requestId', auth: 'pat', scope: 'memory.ingest',
      handler: (req, res, { params, user }) => {
        const c = connectionOfRequest(req, res, user);
        if (!c) return;
        const st = SessionIngest.batchStatus(user.id, c.conn.key, params.requestId);
        if (!st) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
        return sendJson(res, 200, st, corsHeaders());
      },
    },
    {
      // 主人：这条连接写进来的会话（连接页「它写进来的对话」）
      method: 'GET', path: '/v1/connections/ai/:key/sessions',
      handler: (req, res, { u, params, user }) => {
        const key = decodeURIComponent(params.key);
        if (!SOURCE_KEY_RE.test(key)) return sendJson(res, 400, { error: 'bad_source_key' }, corsHeaders());
        const limit = Number(u.searchParams.get('limit')) || 50;
        return sendJson(res, 200, { items: SessionIngest.listSessions(user.id, { sourceKey: key, limit }) }, corsHeaders());
      },
    },
    {
      method: 'DELETE', path: '/v1/connections/ai/:key/sessions/:conversationId',
      handler: (req, res, { params, user }) => {
        const key = decodeURIComponent(params.key);
        if (!SOURCE_KEY_RE.test(key)) return sendJson(res, 400, { error: 'bad_source_key' }, corsHeaders());
        const conv = store.getExternalSession(user.id, params.conversationId);
        if (!conv || conv.source_key !== key) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
        const r = SessionIngest.deleteSession(user.id, params.conversationId);
        return sendJson(res, 200, { ok: true, removed: r }, corsHeaders());
      },
    },
  ];
}

export default { createRoutes };
