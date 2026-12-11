// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `gedo-memory` 单机宿主的持久层：账号、令牌、设置、外部会话与它的消息
 * 落在内核 store 里（json 后端＝`GEDO_DATA_DIR/store.json`，PG 后端同样能用），进程重启后还在。
 *
 * 登记成内核 store 的一个切片（模块名 `standalone`，只有集合、没有门面方法），5 个 doc 集合都按人存（ownerKey）：
 * 删号走内核 `store.wipeUser(userId)` 时这几张表跟着按人删，不用另写清理。集合名带 `standalone` 前缀，不与记忆 / 通知的集合撞名。
 * 句柄全是同步的——引擎对 identity / conversations 端口有同步要求（host/ports.mjs 标「同步」的那几个）。
 *
 * 令牌只存 SHA-256（`token_hash`），明文只在签发那一次回给调用方；`prefix` 是明文的头几位，给人认是哪一条用。
 *
 *   const st = createStandaloneStore(kernel.store);
 *   st.users.create({ email }) / get / list / update / remove
 *   st.tokens.issue(userId, { kind, scopes, label, host, redactPii, prefs, share }) → { token, row }
 *   st.tokens.resolve(plain) / get / list / update / revoke / touch
 *   st.settings.get / patch
 *   st.conversations.list / byId / listAll / upsert / append / messages / remove
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const STANDALONE_SLICE = 'standalone';

const PLAIN = '单机宿主：VAULT_MODE 只能是 off（进程里没有 sovereignty），整库明文落在服务自己的数据根';
export const STANDALONE_COLLECTIONS = Object.freeze({
  standaloneUsers: Object.freeze({ ownerKey: 'id', seal: 'plain', why: `账号行（邮箱、称呼、语言、时区）。${PLAIN}` }),
  standaloneTokens: Object.freeze({ ownerKey: 'user_id', seal: 'plain', why: `令牌只存 SHA-256，明文不落盘；连接偏好（prefs / share）挂在 PAT 上。${PLAIN}` }),
  standaloneSettings: Object.freeze({ ownerKey: 'user_id', seal: 'plain', why: `设置行（语言、时区、回复偏好、AI 共享同意……）。${PLAIN}` }),
  standaloneConversations: Object.freeze({ ownerKey: 'user_id', seal: 'plain', why: `外部会话的会话行（经 PAT 写进来的）。${PLAIN}` }),
  standaloneMessages: Object.freeze({ ownerKey: 'user_id', seal: 'plain', why: `外部会话的消息原文。${PLAIN}` }),
});

export const TOKEN_KINDS = Object.freeze(['pat', 'session']);
const TOKEN_PREFIX = Object.freeze({ pat: 'gm_pat_', session: 'gm_ses_' });
/**
 * 连接偏好（旧 connect 的 prefs，引擎在 session-ingest 里读）：sessions＝这条连接写进来的对话怎么处理——off 不收（409 sessions_off）、
 * candidates 抽出来的进确认队列（缺省）、as_own 当成你自己说的直接记；assistant＝对方 AI 说的话 adopted 收下当上下文（缺省）/ none 不收。
 * 与引擎 src/lib/store.mjs 的 SESSION_POLICIES 同一张表（test/standalone.test.mjs 钉着）。
 */
export const SESSION_POLICIES = Object.freeze(['off', 'candidates', 'as_own']);
export const ASSISTANT_POLICIES = Object.freeze(['adopted', 'none']);
export const DEFAULT_PREFS = Object.freeze({ sessions: 'candidates', assistant: 'adopted' });
const TOUCH_EVERY_MS = 60_000;   // last_used_at 一分钟最多写一次：每个请求都写就是每个请求都重写整份 store.json

export const hashToken = (plain) => createHash('sha256').update(String(plain)).digest('hex');
const nowIso = () => new Date().toISOString();
const copy = (v) => (v == null ? v : structuredClone(v));

/** 令牌行 → 对外的形状（不带哈希）。 */
export function publicToken(row) {
  if (!row) return null;
  const { token_hash: _h, ...rest } = row;
  return copy(rest);
}

function strOrNull(v, max = 200) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

const USER_FIELDS = ['email', 'display_name', 'language', 'timezone', 'tier'];
function userFields(input = {}) {
  const out = {};
  for (const k of USER_FIELDS) if (input[k] !== undefined) out[k] = strOrNull(input[k], k === 'email' ? 320 : 120);
  return out;
}

export function createStandaloneStore(kernelStore) {
  if (!kernelStore || typeof kernelStore.scoped !== 'function') throw new TypeError('createStandaloneStore(kernel.store): kernel store with scoped() is required');
  const s = kernelStore.scoped(STANDALONE_SLICE, STANDALONE_COLLECTIONS);
  const col = (name) => s.col(name);
  const lastTouch = new Map();

  const users = {
    get: (id) => (id ? col('standaloneUsers').get(String(id)) : null),
    list: () => col('standaloneUsers').all().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
    /** 建号：id 不给就生成；同 id 已在 → 抛 code user_exists。 */
    create(input = {}) {
      const id = strOrNull(input.id, 80) ?? `u_${randomUUID()}`;
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(id)) throw Object.assign(new Error('id must be 1–80 chars of letters, digits, . _ : -'), { code: 'invalid_input' });
      if (users.get(id)) throw Object.assign(new Error(`user ${id} already exists`), { code: 'user_exists' });
      return col('standaloneUsers').insert({ id, ...userFields(input), created_at: nowIso() });
    },
    /** 配置文件里写的账号：没有就建，有就按配置覆盖那几个字段（配置是这几个账号的权威）。 */
    upsertFromConfig(input = {}) {
      const id = strOrNull(input.id, 80);
      if (!id) throw Object.assign(new Error('standalone users[]: id is required'), { code: 'invalid_input' });
      const cur = users.get(id);
      if (!cur) return col('standaloneUsers').insert({ id, ...userFields(input), created_at: strOrNull(input.created_at) ?? nowIso(), from_config: true });
      return col('standaloneUsers').update(id, { ...userFields(input), from_config: true });
    },
    update(id, patch = {}) {
      if (!users.get(id)) return null;
      return col('standaloneUsers').update(String(id), { ...userFields(patch), updated_at: nowIso() });
    },
  };

  const settings = {
    get: (userId) => col('standaloneSettings').all({ user_id: userId })[0] ?? null,
    /** 浅合并（与假端口、旧 updateSettings 同）；行的身份键不认。 */
    patch(userId, patch = {}) {
      const { id: _i, user_id: _u, created_at: _c, updated_at: _up, ...rest } = patch ?? {};
      const cur = settings.get(userId);
      if (!cur) return col('standaloneSettings').insert({ id: `settings_${userId}`, user_id: userId, ...copy(rest), created_at: nowIso(), updated_at: nowIso() });
      return col('standaloneSettings').update(cur.id, { ...copy(rest), updated_at: nowIso() });
    },
  };

  const tokens = {
    get: (id) => (id ? col('standaloneTokens').get(String(id)) : null),
    list: (userId, { includeRevoked = false } = {}) => col('standaloneTokens').all((t) => t.user_id === userId && (includeRevoked || !t.revoked_at)),
    /** 明文 → 有效的令牌行（吊销的、过期的、主人已删的都不认）。 */
    resolve(plain) {
      if (typeof plain !== 'string' || plain.length < 16) return null;
      const h = hashToken(plain);
      const row = col('standaloneTokens').all((t) => t.token_hash === h)[0] ?? null;
      if (!row || row.revoked_at) return null;
      if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) return null;
      if (!users.get(row.user_id)) return null;
      return row;
    },
    /** 签发：回 { token（明文，只这一次）, row（不带哈希）}。 */
    issue(userId, { kind = 'pat', scopes = [], label = null, host = null, redactPii = true, prefs = null, share = null, expiresAt = null } = {}) {
      if (!users.get(userId)) throw Object.assign(new Error(`user ${userId} not found`), { code: 'not_found' });
      if (!TOKEN_KINDS.includes(kind)) throw Object.assign(new Error('kind must be pat | session'), { code: 'invalid_input' });
      const token = `${TOKEN_PREFIX[kind]}${randomBytes(32).toString('base64url')}`;
      const row = col('standaloneTokens').insert({
        id: `${kind === 'pat' ? 'pat' : 'ses'}_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        user_id: userId, kind, token_hash: hashToken(token), prefix: token.slice(0, TOKEN_PREFIX[kind].length + 6),
        scopes: kind === 'pat' ? [...new Set(scopes)] : [],
        label: strOrNull(label, 120), host: strOrNull(host, 120),
        redact_pii: redactPii !== false,
        prefs: kind === 'pat' ? { ...DEFAULT_PREFS, ...(prefs ?? {}) } : null,
        share: kind === 'pat' ? (share ?? null) : null,
        expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
        created_at: nowIso(), last_used_at: null, revoked_at: null,
      });
      return { token, row: publicToken(row) };
    },
    update(id, patch = {}) {
      const cur = tokens.get(id);
      if (!cur || cur.revoked_at) return null;
      const next = {};
      if (patch.label !== undefined) next.label = strOrNull(patch.label, 120);
      if (patch.host !== undefined) next.host = strOrNull(patch.host, 120);
      if (cur.kind === 'pat') {
        if (patch.scopes !== undefined) next.scopes = [...new Set(patch.scopes)];
        if (patch.redactPii !== undefined) next.redact_pii = patch.redactPii !== false;
        if (patch.prefs !== undefined) next.prefs = { ...(cur.prefs ?? {}), ...(patch.prefs ?? {}) };
        if (patch.share !== undefined) next.share = patch.share ?? null;
      }
      return publicToken(col('standaloneTokens').update(cur.id, { ...next, updated_at: nowIso() }));
    },
    /** 吊销即时生效（resolve 不再认）；行留着当记录。回吊销后的行，没有这条回 null。 */
    revoke(id) {
      const cur = tokens.get(id);
      if (!cur) return null;
      if (cur.revoked_at) return publicToken(cur);
      return publicToken(col('standaloneTokens').update(cur.id, { revoked_at: nowIso() }));
    },
    touch(id) {
      const now = Date.now();
      if (now - (lastTouch.get(id) ?? 0) < TOUCH_EVERY_MS) return;
      lastTouch.set(id, now);
      if (tokens.get(id)) col('standaloneTokens').update(String(id), { last_used_at: new Date(now).toISOString() });
    },
  };

  // ── 外部会话（conversations 端口的持久版；形状照 host/fake-ports.mjs 与旧 store.upsertExternalSession）────────────
  const sessionRow = (row) => (row ? copy(row) : null);
  const ownConv = (userId, id) => {
    const row = col('standaloneConversations').get(String(id ?? ''));
    return row && (userId == null || row.user_id === userId) ? row : null;
  };
  const messageOut = ({ message_id, row_key: _k, ...rest }) => ({ ...copy(rest), id: message_id });
  const conversations = {
    list: (userId) => col('standaloneConversations').all((c) => c.user_id === userId && c.source_key).map(sessionRow),
    byId: (userId, id) => sessionRow(ownConv(userId, id)),
    listAll: (userId) => col('standaloneConversations').all({ user_id: userId }).map(sessionRow),
    upsert(userId, { sourceKey, sessionId, label = null, host = null, title = null, policy = 'candidates' } = {}) {
      const id = `ext_${createHash('sha256').update(`${userId}\u0000${sourceKey}\u0000${sessionId}`).digest('hex').slice(0, 24)}`;
      const at = nowIso();
      const cur = col('standaloneConversations').get(id);
      if (cur) return sessionRow(col('standaloneConversations').update(id, { label, host, title, policy, last_event_at: at, updated_at: at }));
      return sessionRow(col('standaloneConversations').insert({
        id, user_id: userId, kind: 'external', source_key: sourceKey, external_session_id: sessionId,
        label, host, title, policy, created_at: at, updated_at: at, last_event_at: at,
      }));
    },
    /** messages 已由引擎去重、规整；这里一批写（一次落盘）。会话不是这个人的 → 不写。 */
    append(userId, conversationId, messages = []) {
      const conv = ownConv(userId, conversationId);
      if (!conv) return;
      s.tx(() => {
        for (const m of messages ?? []) {
          col('standaloneMessages').insert({ ...copy(m), id: randomUUID(), message_id: m?.id ?? null, conversation_id: conv.id, user_id: conv.user_id });
        }
        const at = nowIso();
        col('standaloneConversations').update(conv.id, { last_event_at: at, updated_at: at });
      });
    },
    messages(userId, conversationId) {
      const conv = ownConv(userId, conversationId);
      if (!conv) return [];
      return col('standaloneMessages').all({ conversation_id: conv.id })
        .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
        .map(messageOut);
    },
    remove(userId, conversationId) {
      const conv = ownConv(userId, conversationId);
      if (!conv) return false;
      s.tx(() => {
        for (const m of col('standaloneMessages').all({ conversation_id: conv.id })) col('standaloneMessages').remove(m.id);
        col('standaloneConversations').remove(conv.id);
      });
      return true;
    },
  };

  return Object.freeze({ users, tokens, settings, conversations });
}

export default { createStandaloneStore, STANDALONE_COLLECTIONS, STANDALONE_SLICE, hashToken, publicToken, TOKEN_KINDS, SESSION_POLICIES, ASSISTANT_POLICIES, DEFAULT_PREFS };
