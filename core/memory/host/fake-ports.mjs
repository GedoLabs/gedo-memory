// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 端口的内存版（引擎单独起动、契约测试、假宿主用）。每个端口都是 host/ports.mjs PORTS 的完整实现，方法签名与返回形状照它；
 * createFakePorts({ identity: { … } }) 覆盖其中几个方法。数据都在闭包里，测试之间互不影响。
 * 不可枚举的 ports.seed 是测试用的写入口（不是端口的一部分）。
 */
import { PORTS } from './ports.mjs';
import { normalizeForDedup, isNearDuplicate } from '../src/lib/dedup.mjs';

/**
 * 旧 lib/entitlements.mjs 的 OSS_ENTITLEMENTS（自托管＝不限）里记忆读得到的那些键，值照抄：计数类的上限是 Number.MAX_SAFE_INTEGER
 * （引擎拿它们做减法算余量，null 会算成 0），只有「条数上限」类是 null（引擎按 == null 判不限）。测试要卡额度就覆盖 quota.entitlementsForTier。
 */
const UNLIMITED = Object.freeze({
  activeGoalsLimit: null, memoryItemsLimit: null, recordsLimit: null, recordTypesLimit: null,
  smartCreditsMonthly: Number.MAX_SAFE_INTEGER, imagesMonthly: Number.MAX_SAFE_INTEGER, callMinutesMonthly: Number.MAX_SAFE_INTEGER,
  profileRefreshMonthly: Number.MAX_SAFE_INTEGER, importSourcesMonthly: Number.MAX_SAFE_INTEGER, importQueueWeight: 20,
  extractChunksHourly: Number.MAX_SAFE_INTEGER, extractChunksMonthly: Number.MAX_SAFE_INTEGER, memoryMcpAccess: true,
  archiveCollectionsLimit: Number.MAX_SAFE_INTEGER, archiveFilesLimit: Number.MAX_SAFE_INTEGER, archiveBytesLimit: Number.MAX_SAFE_INTEGER,
  mindmapSummaryMonthly: Number.MAX_SAFE_INTEGER, reviewChunksNightly: Number.MAX_SAFE_INTEGER,
});
/** 旧 billing.service currentBillingPeriod：UTC 的 YYYY-MM。 */
const billingPeriod = () => { const d = new Date(); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };
const USAGE_RESET_FEATURE = 'admin.usage_reset'; // 旧 lib/usage-tally.mjs
const DONE_GOAL_STATES = new Set(['completed', 'archived', 'cancelled', 'abandoned']); // 旧 store.mjs:1443

export function createFakePorts(overrides = {}) {
  const settings = new Map(); // userId -> row
  const users = new Map();
  const goals = new Map(); const tasks = new Map(); const records = new Map(); const checkIns = new Map();
  const conversations = new Map(); // id -> { session, messages }
  const shares = new Map(); const syncConnections = new Map(); const pats = new Map(); const audits = new Map();
  const usage = []; const telemetry = []; const needsCatchup = new Set();
  const list = (m, userId) => [...(m.get(userId) ?? [])];
  const ownConv = (userId, id) => { const v = conversations.get(id); return v && (userId == null || v.session.user_id === userId) ? v : null; };
  const base = {
    identity: {
      user: (userId) => users.get(userId) ?? { id: userId, created_at: '2026-01-01T00:00:00.000Z' },
      settings: (userId) => ({ user_id: userId, language: 'en', privacy_settings: {}, ...(settings.get(userId) ?? {}) }),
      settingsRow: (userId) => settings.get(userId) ?? null,
      patchSettings: (userId, patch) => { settings.set(userId, { ...(settings.get(userId) ?? { user_id: userId }), ...(patch ?? {}) }); },
    },
    // 旧口径：settings.ai_consent.status === 'declined'
    consent: { aiSharingDeclined: (userId) => settings.get(userId)?.ai_consent?.status === 'declined' },
    quota: {
      entitlementsForTier: () => UNLIMITED,
      sinceLastReset: (events) => { let start = 0; (events ?? []).forEach((e, i) => { if (e?.feature === USAGE_RESET_FEATURE) start = i + 1; }); return start ? events.slice(start) : (events ?? []); },
      usageEvents: (userId, { limit = Infinity } = {}) => usage.filter((u) => u.user_id === userId).slice(-limit),
      check: () => null,
      monthlyUsage: (userId) => {
        const mine = usage.filter((u) => u.user_id === userId);
        const n = (f) => mine.filter((u) => u.feature === f).length;
        return { smart: n('smart'), visitor: n('visitor'), images: n('images'), profileRefresh: n('profile_refresh'), importSources: n('import_sources'), mindmapSummary: n('mindmap_summary'), billingPeriod: null };
      },
    },
    metering: {
      /**
       * 旧 billing.recordUsage → store.addUsageEvent：0 点、不 force、没真花钱的不落行（回 null）；落的行是旧 addUsageEvent 的白名单形状。
       * 点数假端口不按功能表算：opts.credits 给多少记多少（缺省 0）。
       */
      recordUsage: (userId, feature, opts = {}) => {
        const credits = Number(opts.credits) || 0;
        if (credits === 0 && !opts.force && !(Number(opts.estimatedCostUsd) > 0)) return null;
        const event = {
          id: `use_${usage.length + 1}`, user_id: userId, feature, model: opts.model || null,
          input_tokens: opts.inputTokens || 0, output_tokens: opts.outputTokens || 0, image_count: opts.imageCount || 0,
          cache_read_tokens: opts.cacheReadTokens || 0, cache_write_tokens: opts.cacheWriteTokens || 0, llm_calls: opts.llmCalls || 0,
          usage_estimated: !!opts.usageEstimated, estimated_cost_usd: opts.estimatedCostUsd || 0, credits_deducted: credits,
          visitor_credits_deducted: 0, shadow_credits: 0, shadow_bucket: null, billing_period: billingPeriod(),
          ...(opts.kind ? { kind: opts.kind } : {}),
          ...(Number.isFinite(opts.billableSeconds) ? { billable_seconds: opts.billableSeconds } : {}),
          ...(opts.memoryMode === 'temporary' ? { memory_mode: 'temporary' } : {}),
          created_at: new Date().toISOString(),
        };
        usage.push(event);
        return { event, warned: false, overLimit: false, firstFreeProfile: false, creditsDeducted: credits };
      },
      telemetry: (userId, event, props) => { telemetry.push({ userId, event, props }); },
    },
    principal: {
      resolve: () => null,
      connectionOf: (principal) => ({ source: { key: principal?.conn_id ?? 'fake', label: principal?.label ?? 'fake', host: principal?.host ?? null }, key: principal?.conn_id ?? 'fake', prefs: { sessions: 'candidates', assistant: false }, share: null, redactPii: principal?.redact_pii !== false }),
      allowRequest: () => true, allowSessionIngest: () => true, sessionRetryAfterSec: () => 0,
      share: (userId, key) => shares.get(`${userId}:${key}`) ?? null,
      listPats: (userId) => list(pats, userId), touchPat: () => {},
      audit: (entry) => { const id = `audit_${audits.size + 1}`; audits.set(id, { id, ...(entry ?? {}) }); return id; },
      attachAuditRefs: (auditId, refs, userId) => { const a = audits.get(auditId); if (!a || (userId && a.user_id && a.user_id !== userId)) return false; a.refs = { ...(a.refs ?? {}), ...(refs ?? {}) }; return true; },
      listOAuthConnections: () => [],
    },
    syncConnections: {
      list: (userId) => list(syncConnections, userId), get: (userId, id) => list(syncConnections, userId).find((c) => c.id === id) ?? null,
      create: (userId, fields) => { const c = { id: `sync_${list(syncConnections, userId).length + 1}`, user_id: userId, ...(fields ?? {}) }; syncConnections.set(userId, [...list(syncConnections, userId), c]); return c; },
      update: (userId, id, patch) => { const c = list(syncConnections, userId).find((x) => x.id === id); if (!c) return null; Object.assign(c, patch ?? {}); return c; },
      remove: (userId, id, purge) => {
        if (!['archive', 'keep_archive'].includes(purge)) throw Object.assign(new Error('purge must be archive or keep_archive'), { code: 'invalid_input' });
        const rows = list(syncConnections, userId);
        if (!rows.some((c) => c.id === id)) throw Object.assign(new Error('not found'), { code: 'not_found' });
        syncConnections.set(userId, rows.filter((c) => c.id !== id));
        return { ok: true, purged_sources: 0 };
      },
      findInboundAddress: (localPart) => { for (const [, rows] of syncConnections) { const c = rows.find((x) => x.inbound?.local === localPart); if (c) return c; } return null; },
    },
    users: {
      listForJob: (_job, { users: given } = {}) => (Array.isArray(given) ? given : [...new Set([...settings.keys(), ...users.keys()])].map((id) => users.get(id) ?? { id })),
      listAll: () => [...new Set([...settings.keys(), ...users.keys()])].map((id) => users.get(id) ?? { id }),
      listNeedsCatchup: () => [...needsCatchup].map((id) => users.get(id) ?? { id }),
      backfillLastActive: () => 0,
      setNeedsCatchup: (ids, value = true) => { const arr = Array.isArray(ids) ? ids : [ids]; for (const id of arr) (value ? needsCatchup.add(id) : needsCatchup.delete(id)); return arr.length; },
    },
    context: {
      goals: (userId) => list(goals, userId), tasks: (userId) => list(tasks, userId), todayTasks: (userId) => list(tasks, userId), task: (userId, id) => list(tasks, userId).find((t) => t.id === id) ?? null,
      // 旧 store.findActiveTaskByTitle / _findDuplicateGoal 原样（数据换成种子）
      findActiveTask: (userId, title, { fuzzy = true } = {}) => {
        if (!title) return null;
        const norm = normalizeForDedup(title);
        let nearest = null;
        for (const t of list(tasks, userId)) {
          if (t.status === 'done' || t.status === 'cancelled' || !t.title) continue;
          if (normalizeForDedup(t.title) === norm) return t;
          if (fuzzy && !nearest && isNearDuplicate(t.title, title)) nearest = t;
        }
        return nearest;
      },
      findDuplicateGoal: (userId, title) => {
        if (!title) return null;
        const norm = normalizeForDedup(title);
        let nearest = null;
        for (const g of list(goals, userId)) {
          if (DONE_GOAL_STATES.has(g.status) || !g.title) continue;
          if (normalizeForDedup(g.title) === norm) return g;
          if (!nearest && isNearDuplicate(g.title, title, 0.85)) nearest = g;
        }
        return nearest;
      },
      checkIns: (userId) => list(checkIns, userId), record: (userId, id) => list(records, userId).find((r) => r.id === id) ?? null, records: (userId) => list(records, userId),
      recordTypes: () => [], recordOutboundAction: () => {},
      activity: () => ({ ledger_ver: 1, categories: [], days: [], months: [] }),
      deliverableBytes: () => 0,
      /** 旧 store.getInsightStats 的形状；假端口只按种子里的待办与目标数一遍（真实现归 tasks，ECS / 复盘计数这里都给 0）。 */
      insightStats: (userId, { periodType = 'weekly', now = new Date() } = {}) => {
        const days = periodType === 'yearly' ? 365 : periodType === 'monthly' ? 30 : 7;
        const end = new Date(now); const start = new Date(end.getTime() - days * 86_400_000);
        const mine = list(tasks, userId).filter((t) => t.status !== 'cancelled');
        const done = mine.filter((t) => t.status === 'done');
        const active = list(goals, userId).filter((g) => g.status === 'active');
        return {
          period: periodType, period_start: start.toISOString().slice(0, 10), period_end: end.toISOString().slice(0, 10),
          totalTasks: mine.length, completedTasks: done.length, completionRate: mine.length ? Math.round((done.length / mine.length) * 100) : 0,
          blockedTasks: mine.filter((t) => t.status === 'blocked').length, newMemories: 0, reflectionCount: 0, goalsTouched: 0, avgECS: 0,
          dailyCompletion: [], activeGoals: active.length,
          prev: { totalTasks: 0, completedTasks: 0, completionRate: 0, blockedTasks: 0, newMemories: 0, reflectionCount: 0, goalsTouched: 0, avgECS: 0 },
        };
      },
    },
    conversations: {
      list: (userId) => [...conversations.values()].filter((v) => v.session.user_id === userId && v.session.source_key).map((v) => ({ ...v.session })),
      byId: (userId, id) => { const v = ownConv(userId, id); return v ? { ...v.session } : null; },
      listAll: (userId) => [...conversations.values()].filter((v) => v.session.user_id === userId).map((v) => ({ ...v.session })),
      upsert: (userId, { sourceKey, sessionId, label = null, host = null, title = null, policy = 'candidates' } = {}) => {
        const id = `ext_${userId}_${sourceKey}_${sessionId}`;
        const cur = conversations.get(id) ?? { session: { id, user_id: userId, source_key: sourceKey, external_session_id: sessionId, created_at: new Date().toISOString() }, messages: [] };
        Object.assign(cur.session, { label, host, title, policy, last_event_at: new Date().toISOString() });
        conversations.set(id, cur);
        return { ...cur.session };
      },
      append: (userId, id, messages) => { const v = ownConv(userId, id); if (v) { v.messages.push(...(messages ?? [])); v.session.last_event_at = new Date().toISOString(); } },
      messages: (userId, id) => [...(ownConv(userId, id)?.messages ?? [])],
      remove: (userId, id) => (ownConv(userId, id) ? conversations.delete(id) : false),
    },
  };
  const seed = {
    setSettings: (userId, row) => settings.set(userId, { user_id: userId, ...row }),
    setUser: (userId, row) => users.set(userId, { id: userId, ...row }),
    addGoal: (userId, g) => goals.set(userId, [...list(goals, userId), g]),
    addTask: (userId, t) => tasks.set(userId, [...list(tasks, userId), t]),
    addRecord: (userId, r) => records.set(userId, [...list(records, userId), r]),
    setShare: (userId, key, share) => shares.set(`${userId}:${key}`, share),
    usage, telemetry,
  };
  const ports = {};
  for (const name of Object.keys(PORTS)) {
    // 可选的端口（commons）假端口不给：引擎走退路（记忆自己那张学制表）；测试要走那条路时经 overrides 给
    if (PORTS[name].optional && !base[name] && !overrides[name]) continue;
    ports[name] = { ...base[name], ...(overrides[name] ?? {}) };
  }
  if (overrides.plugins) ports.plugins = overrides.plugins;
  Object.defineProperty(ports, 'seed', { value: seed, enumerable: false });
  return ports;
}
