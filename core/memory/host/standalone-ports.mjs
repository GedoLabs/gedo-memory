// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 单机宿主的端口。
 *
 * v1：账号、令牌、设置、连接偏好、外部会话读写持久层（./standalone-store.mjs，
 * 落在内核 store 里），进程重启后还在；账号与令牌可以在运行时经管理口（./standalone-admin.mjs）建 / 签 / 吊销。
 * 其余端口（配额照 OSS 表不限、同步连接、计量账、只读上下文）仍是 ./fake-ports.mjs 的内存版：配额不限；同步连接属收件地址
 * （闭源那块）；用量账与 PAT 审计只在进程内，且改成有上限的环（长跑的服务不越攒越多）；埋点（metering.telemetry）是空操作——零遥测。
 *
 * 配置文件（serve.mjs --config，或 bootstrap 的 standalone 选项）照旧认，老写法不破：
 *   users   [{ id, email?, display_name?, language?, timezone?, tier? }]   —— 起动时并进持久层（没有就建，有就按配置覆盖这几个字段）
 *   tokens  [{ token, userId, kind: 'pat' | 'session', scopes?: string[], label?, host?, redactPii?, prefs?, share? }]
 *           —— 只在内存里（明文写在配置里，本来就不该再落一份），不能经管理口吊销；改配置重起即生效
 * kind 'pat' 的令牌给记忆即服务的 PAT 路由（auth 'pat'，按 route.scope 核权限）；'session' 的令牌当主人自己登录（auth 'user'）。
 */
import { createFakePorts } from './fake-ports.mjs';
import { DEFAULT_PREFS } from './standalone-store.mjs';

const TOKEN_KINDS = new Set(['pat', 'session']);
const AUDIT_CAP = 2000;
const USAGE_CAP = 5000;

/** 配置里的令牌表 → 按令牌查（分发器认人用）；格式不对当场抛，宁可起不来。 */
export function tokenTable(tokens = []) {
  const map = new Map();
  for (const [i, t] of (Array.isArray(tokens) ? tokens : []).entries()) {
    if (!t || typeof t.token !== 'string' || t.token.length < 16) throw new Error(`standalone tokens[${i}]: token must be a string of at least 16 chars`);
    if (typeof t.userId !== 'string' || !t.userId) throw new Error(`standalone tokens[${i}]: userId is required`);
    const kind = t.kind ?? 'pat';
    if (!TOKEN_KINDS.has(kind)) throw new Error(`standalone tokens[${i}]: kind must be pat | session`);
    if (map.has(t.token)) throw new Error(`standalone tokens[${i}]: duplicate token`);
    map.set(t.token, { ...t, kind, id: t.id ?? `pat_${i + 1}`, scopes: Array.isArray(t.scopes) ? [...t.scopes] : [] });
  }
  return map;
}

/** 配置令牌与持久令牌 → 同一个形状（分发器与 principal 端口只认这个）。连接键照产品的写法 `pat:<令牌 id>`（主人那两条连接路由按 SOURCE_KEY_RE 认它）。 */
const fromConfig = (t) => ({
  id: t.id, userId: t.userId, kind: t.kind, scopes: [...t.scopes], label: t.label ?? null, host: t.host ?? null,
  connId: t.connId ?? `pat:${t.id}`, clientId: t.clientId ?? null, redactPii: t.redactPii !== false,
  prefs: { ...DEFAULT_PREFS, ...(t.prefs ?? {}) }, share: t.share ?? null, source: 'config',
});
const fromStore = (r) => ({
  id: r.id, userId: r.user_id, kind: r.kind, scopes: [...(r.scopes ?? [])], label: r.label ?? null, host: r.host ?? null,
  connId: `pat:${r.id}`, clientId: null, redactPii: r.redact_pii !== false,
  prefs: { ...DEFAULT_PREFS, ...(r.prefs ?? {}) }, share: r.share ?? null, source: 'store',
});

/**
 * @param {{ store: ReturnType<import('./standalone-store.mjs').createStandaloneStore>, users?: object[], tokens?: object[], overrides?: object }} opts
 */
export function createStandalonePorts({ store, users = [], tokens = [], overrides = {} } = {}) {
  if (!store?.users || !store?.tokens) throw new TypeError('createStandalonePorts: store (createStandaloneStore(kernel.store)) is required');
  for (const u of Array.isArray(users) ? users : []) store.users.upsertFromConfig(u);
  const table = tokenTable(tokens);
  // v0 的配置里令牌可以指一个没写进 users 的 id（那时 identity.user 给个空壳）：照旧认，补一行只有 id 的账号
  for (const t of table.values()) if (!store.users.get(t.userId)) store.users.upsertFromConfig({ id: t.userId });
  const configById = new Map([...table.values()].map((t) => [t.id, t]));
  const ports = createFakePorts();   // 配额、计量、同步连接、上下文……用内存版；下面把要落盘的几个端口换掉
  const fakeRecordUsage = ports.metering.recordUsage;

  /** 分发器认人：明文令牌 → 归一的令牌（配置的先、持久的后）；不认识 / 吊销 / 过期 / 主人不在 → null。 */
  const resolveToken = (plain) => {
    if (typeof plain !== 'string' || !plain) return null;
    const c = table.get(plain);
    if (c) return fromConfig(c);
    const r = store.tokens.resolve(plain);
    return r ? fromStore(r) : null;
  };
  /** PAT id → 归一的令牌（principal 端口用：分发器认出来以后只在 req.gedoAuth 上留 patId）。 */
  const patById = (id) => {
    if (!id) return null;
    const c = configById.get(id);
    if (c) return c.kind === 'pat' ? fromConfig(c) : null;
    const r = store.tokens.get(id);
    return r && r.kind === 'pat' && !r.revoked_at ? fromStore(r) : null;
  };
  const principalOf = (t) => ({
    kind: 'pat', pat_id: t.id, conn_id: t.connId, client_id: t.clientId, rate_key: `pat:${t.id}`,
    user_id: t.userId, scopes: [...t.scopes], redact_pii: t.redactPii, label: t.label, host: t.host,
  });
  const patsOf = (userId) => [
    ...[...configById.values()].filter((t) => t.kind === 'pat' && t.userId === userId).map(fromConfig),
    ...store.tokens.list(userId).filter((r) => r.kind === 'pat').map(fromStore),
  ];

  const settingsDefaults = (userId) => {
    const u = store.users.get(userId);
    return { user_id: userId, language: u?.language ?? 'en', ...(u?.timezone ? { timezone: u.timezone } : {}), privacy_settings: {} };
  };

  // PAT 审计：进程内、有上限（旧树落 patAudit 表；单机宿主不在「重启后还在」的范围里）
  const audits = new Map();
  let auditSeq = 0;

  const mine = {
    identity: {
      user: (userId) => store.users.get(userId),
      settings: (userId) => ({ ...settingsDefaults(userId), ...(store.settings.get(userId) ?? {}) }),
      settingsRow: (userId) => store.settings.get(userId),
      patchSettings: (userId, patch) => { store.settings.patch(userId, patch); },
    },
    consent: { aiSharingDeclined: (userId) => store.settings.get(userId)?.ai_consent?.status === 'declined' },
    metering: {
      recordUsage: (userId, feature, opts) => {
        const r = fakeRecordUsage(userId, feature, opts);
        const usage = ports.seed.usage;
        if (usage.length > USAGE_CAP) usage.splice(0, usage.length - USAGE_CAP);
        return r;
      },
      telemetry: () => {},   // 零遥测：单机宿主不记埋点，也不往外发
    },
    principal: {
      /** 分发器认出来的 PAT（req.gedoAuth.patId）→ 主体；不是这个用户的、已吊销的不认。 */
      resolve: (req, user) => {
        const t = patById(req?.gedoAuth?.patId);
        return t && t.userId === user?.id ? principalOf(t) : null;
      },
      /** 这条连接的规矩：连接偏好与共享范围挂在 PAT 上（管理口 PATCH /admin/tokens/:id 改）。share 没设给 null，引擎按默认档算。 */
      connectionOf: (principal) => {
        const t = patById(principal?.pat_id);
        const key = principal?.conn_id ?? t?.connId ?? 'standalone';
        return {
          source: { key, label: t?.label ?? principal?.label ?? null, ...(t?.host ?? principal?.host ? { host: t?.host ?? principal?.host } : {}) },
          key,
          prefs: t?.prefs ?? { ...DEFAULT_PREFS },
          share: t?.share ?? null,
          redactPii: t ? t.redactPii : principal?.redact_pii !== false,
        };
      },
      share: (userId, key) => patsOf(userId).find((t) => t.connId === key)?.share ?? null,
      listPats: (userId) => patsOf(userId).map((t) => ({ id: t.id, label: t.label, scopes: [...t.scopes] })),
      touchPat: (patId) => { if (!configById.has(patId)) store.tokens.touch(patId); },
      audit: (entry) => {
        const id = `audit_${++auditSeq}`;
        audits.set(id, { id, ...(entry ?? {}), created_at: new Date().toISOString() });
        if (audits.size > AUDIT_CAP) audits.delete(audits.keys().next().value);
        return id;
      },
      attachAuditRefs: (auditId, refs, userId) => {
        const a = audits.get(auditId);
        if (!a || (userId && a.user_id && a.user_id !== userId)) return false;
        a.refs = [...new Set([...(Array.isArray(a.refs) ? a.refs : []), ...(Array.isArray(refs) ? refs : [])])];
        return true;
      },
    },
    users: {
      listAll: () => store.users.list(),
      listForJob: (_job, { users: given } = {}) => (Array.isArray(given) ? given : store.users.list()),
    },
    conversations: {
      list: (userId) => store.conversations.list(userId),
      byId: (userId, id) => store.conversations.byId(userId, id),
      listAll: (userId) => store.conversations.listAll(userId),
      upsert: (userId, args) => store.conversations.upsert(userId, args),
      append: (userId, id, messages) => { store.conversations.append(userId, id, messages); },
      messages: (userId, id) => store.conversations.messages(userId, id),
      remove: (userId, id) => store.conversations.remove(userId, id),
    },
  };
  for (const [name, methods] of Object.entries(mine)) ports[name] = { ...ports[name], ...methods };
  // 覆盖写法（overrides）里点名的方法优先
  for (const [name, methods] of Object.entries(overrides ?? {})) {
    if (name === 'plugins') { ports.plugins = methods; continue; }
    ports[name] = { ...(ports[name] ?? {}), ...(methods ?? {}) };
  }
  Object.defineProperty(ports, 'resolveToken', { value: resolveToken, enumerable: false });
  Object.defineProperty(ports, 'standalone', { value: store, enumerable: false });
  return ports;
}
