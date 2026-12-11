// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 端口组适配器（migration/adapters.json 里切法为 port:quota / port:metering / port:users / port:context / port:principal 的九个文件）：
 *   src/lib/entitlements.mjs                  getEntitlementsForTier      → quota.entitlementsForTier（提案）
 *   src/lib/usage-tally.mjs                   sinceLastReset              → quota.sinceLastReset（提案）
 *   src/lib/activity-ledger.mjs               exportUserActivity          → context.activity
 *   src/lib/activity.mjs                      backfillLastActive · listUsersForJob → users.*
 *   src/services/billing.service.mjs          createBillingService        → identity.tierOf · quota.check / monthlyUsage（提案）· metering.recordUsage
 *   src/services/memory-access.service.mjs    principalOfRequest · connectionOf → principal.resolve / connectionOf
 *   src/mcp/rate-buckets.mjs                  allowRequest · allowSessionIngest · sessionRetryAfterSec → principal.*
 *   src/skills/telemetry.mjs                  trackSkillEvent             → metering.telemetry（缺了不抛）
 *   src/services/deliverables.service.mjs     deliverableBytes            → context.deliverableBytes
 * 真宿主（假内核 + 假宿主 + host/fake-ports.mjs），提案里的端口方法用 createFakePorts 的覆盖补上，并记下每次调用的参数。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRealTestHost } from '../helpers/real-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import { bindHost, unbindHost, MemoryHostUnbound, MemoryPortMissing } from '../../src/_host/binding.mjs';
import { getEntitlementsForTier } from '../../src/lib/entitlements.mjs';
import { sinceLastReset } from '../../src/lib/usage-tally.mjs';
import { exportUserActivity } from '../../src/lib/activity-ledger.mjs';
import { backfillLastActive, listUsersForJob } from '../../src/lib/activity.mjs';
import { createBillingService } from '../../src/services/billing.service.mjs';
import { principalOfRequest, connectionOf } from '../../src/services/memory-access.service.mjs';
import * as RateBuckets from '../../src/mcp/rate-buckets.mjs';
import { trackSkillEvent } from '../../src/skills/telemetry.mjs';
import { deliverableBytes } from '../../src/services/deliverables.service.mjs';

// 记忆条数闸数的是引擎自己的 episode（billing 适配器静态 import memory/store/index.mjs）：换成一个只会数数的假存储
const episodes = vi.hoisted(() => ({ counts: new Map(), calls: [] }));
vi.mock('../../src/memory/store/index.mjs', () => ({
  getMemoryStore: () => ({
    countEpisodes: (userId, opts) => { episodes.calls.push({ userId, opts }); return episodes.counts.get(userId) ?? 0; },
  }),
}));

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ADAPTERS = [
  'lib/entitlements.mjs', 'lib/usage-tally.mjs', 'lib/activity-ledger.mjs', 'lib/activity.mjs',
  'services/billing.service.mjs', 'services/memory-access.service.mjs',
  'mcp/rate-buckets.mjs', 'skills/telemetry.mjs', 'services/deliverables.service.mjs',
];

// 旧树 TierEntitlements 的一小截（驼峰字段，null＝不限）
const ENT = {
  free: { memoryItemsLimit: 2000, importQueueWeight: 0, extractChunksHourly: 200, extractChunksMonthly: 3000 },
  pro: { memoryItemsLimit: null, importQueueWeight: 10, extractChunksHourly: 1000, extractChunksMonthly: 30000 },
};
const quotaError = (resource, upgradeTier, currentTier) => ({ error: 'quota_exceeded', resource, upgrade_tier: upgradeTier, current_tier: currentTier });
// 旧树 lib/usage-tally.mjs 的口径（account 那边的实现会是它）
const RESET = 'admin.usage_reset';
const oldSinceLastReset = (events) => { let s = 0; for (let i = 0; i < events.length; i++) if (events[i]?.feature === RESET) s = i + 1; return s ? events.slice(s) : events; };

/** 提案里的端口方法 + 记录调用。 */
function proposedPorts(calls, extra = {}) {
  const rec = (name, fn) => (...args) => { calls.push({ name, args }); return fn(...args); };
  return createFakePorts({
    quota: {
      entitlementsForTier: rec('quota.entitlementsForTier', (tier) => ENT[tier] ?? ENT.free),
      sinceLastReset: rec('quota.sinceLastReset', oldSinceLastReset),
      check: rec('quota.check', (userId, kind, opts) => {
        if (kind === 'memory') return opts.count >= 2000 ? quotaError('memory_items', 'pro', 'free') : null;
        if (kind === 'import_sources' && userId === 'u_over') return quotaError('import_sources', 'pro', 'free');
        return null;
      }),
      monthlyUsage: rec('quota.monthlyUsage', () => ({ smart: 12, visitor: 0, images: 1, profileRefresh: 0, importSources: 3, mindmapSummary: 1, billingPeriod: '2026-11' })),
    },
    metering: {
      recordUsage: rec('metering.recordUsage', (userId, feature, opts) => (opts?.credits === 0 && !opts?.force ? null : { event: { id: 'ue_1', user_id: userId, feature }, warned: false, overLimit: false, firstFreeProfile: false, creditsDeducted: opts?.credits ?? 1 })),
      telemetry: rec('metering.telemetry', () => {}),
    },
    users: {
      listForJob: rec('users.listForJob', (jobName, opts) => (opts?.users ?? []).filter((u) => u.active).map((u) => u.id)),
      backfillLastActive: rec('users.backfillLastActive', () => 2),
    },
    context: {
      activity: rec('context.activity', (userId) => ({ ledger_ver: 3, categories: ['chat'], days: [{ day_local: '2026-11-02', tz: 'UTC', ledger_ver: 3, raw: { chat: 2 }, valid: true, valid_by: 'chat', first_valid: '2026-11-02T01:00:00Z' }], months: [{ month: '2026-11', valid_days: 1, user: userId }] })),
      deliverableBytes: rec('context.deliverableBytes', (userId) => (userId === 'u1' ? 4096 : null)),
    },
    principal: {
      resolve: rec('principal.resolve', (req, user) => (req?.gedoAuth?.via === 'pat' && user?.id ? { kind: 'pat', pat_id: req.gedoAuth.patId, conn_id: null, client_id: null, rate_key: `pat:${req.gedoAuth.patId}`, user_id: user.id, scopes: ['memory.read'], redact_pii: true, label: 'Claude', host: 'claude.ai' } : null)),
      connectionOf: rec('principal.connectionOf', (p) => ({ source: { key: `pat:${p.pat_id}`, label: p.label, host: p.host }, key: `pat:${p.pat_id}`, prefs: { sessions: 'candidates' }, share: { level: 'summary' }, redactPii: p.redact_pii !== false })),
      allowRequest: rec('principal.allowRequest', (key) => key !== 'pat:empty'),
      allowSessionIngest: rec('principal.allowSessionIngest', (key) => key !== 'pat:empty'),
      sessionRetryAfterSec: rec('principal.sessionRetryAfterSec', () => 6),
    },
    syncConnections: {
      remove: rec('syncConnections.remove', (userId, id, purge) => {
        if (id !== 'sync_1') throw Object.assign(new Error('connection not found'), { code: 'not_found' });
        if (purge !== 'archive' && purge !== 'keep_archive') throw Object.assign(new Error('purge required'), { code: 'invalid_input' });
        return { ok: true, purged_sources: purge === 'archive' ? 2 : 0 };
      }),
    },
    ...extra,
  });
}

describe('导入时不碰宿主', () => {
  it('十个适配器都已装上，没绑宿主时 createBillingService() 也不抛', () => {
    unbindHost();
    expect(typeof getEntitlementsForTier).toBe('function');
    const billing = createBillingService({});
    expect(Object.keys(billing).sort()).toEqual(['checkEntitlement', 'getMonthlyUsage', 'recordUsage', 'resolveUserTier']);
    expect(() => billing.resolveUserTier('u1')).toThrow(MemoryHostUnbound);
    expect(() => getEntitlementsForTier('free')).toThrow(MemoryHostUnbound);
  });

  it('真 Node 逐个装得上（vitest 会把缺失的具名导出变成 undefined），导出与 adapters.json 的符号一致', () => {
    const want = {
      'lib/entitlements.mjs': ['getEntitlementsForTier'], 'lib/usage-tally.mjs': ['sinceLastReset'], 'lib/activity-ledger.mjs': ['exportUserActivity'],
      'lib/activity.mjs': ['backfillLastActive', 'listUsersForJob'], 'services/billing.service.mjs': ['createBillingService'],
      'services/memory-access.service.mjs': ['connectionOf', 'principalOfRequest'],
      'mcp/rate-buckets.mjs': ['allowRequest', 'allowSessionIngest', 'sessionRetryAfterSec'], 'skills/telemetry.mjs': ['trackSkillEvent'],
      'services/deliverables.service.mjs': ['deliverableBytes'],
    };
    const script = ADAPTERS.map((f, i) => `const m${i} = await import(${JSON.stringify(pathToFileURL(path.join(PKG, 'src', f)).href)}); out[${JSON.stringify(f)}] = Object.keys(m${i}).sort();`).join('\n');
    // 顺手在真 Node 里调一次 createBillingService()（引擎在模块顶层调）：没绑宿主也不抛、不留未处理的拒绝
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const out = {};\n${script}\nm4.createBillingService({});\nawait new Promise((r) => setTimeout(r, 50));\nconsole.log(JSON.stringify(out));`], { cwd: PKG, encoding: 'utf8', timeout: 60_000 });
    expect(r.stderr).not.toMatch(/SyntaxError|ERR_MODULE_NOT_FOUND|Unhandled/);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim().split('\n').pop())).toEqual(want);
  });
});

describe('端口组适配器（真宿主 + 假端口）', () => {
  let t;
  let calls;
  const called = (name) => calls.filter((c) => c.name === name).map((c) => c.args);
  beforeEach(async () => {
    calls = [];
    episodes.counts.clear(); episodes.calls.length = 0;
    t = await createRealTestHost({ ports: proposedPorts(calls) });
    bindHost(t.host);
  });
  afterEach(() => { unbindHost(); t.cleanup(); });

  describe('lib/entitlements · lib/usage-tally（quota）', () => {
    it('getEntitlementsForTier(tier) 按档位问端口，原样还回那一档的整张表', () => {
      expect(getEntitlementsForTier('pro')).toEqual(ENT.pro);
      expect(getEntitlementsForTier(undefined)).toEqual(ENT.free);
      expect(called('quota.entitlementsForTier')).toEqual([['pro'], [undefined]]);
    });

    it('sinceLastReset(events) 交给 account 的口径：数组进、数组出，只留最后一条重置标记之后的', () => {
      const events = [{ feature: 'memory.extract', llm_calls: 3 }, { feature: RESET }, { feature: 'memory.extract', llm_calls: 1 }, { feature: 'chat.normal' }];
      expect(sinceLastReset(events)).toEqual([{ feature: 'memory.extract', llm_calls: 1 }, { feature: 'chat.normal' }]);
      const none = [{ feature: 'memory.extract' }];
      expect(sinceLastReset(none)).toBe(none);
      expect(called('quota.sinceLastReset')[0][0]).toBe(events);
    });

    it('端口缺了这几个方法 → 点名抛 MemoryPortMissing', () => {
      unbindHost();
      const ports = createFakePorts({ quota: { entitlementsForTier: undefined, sinceLastReset: undefined } });
      bindHost({ ...t.host, ports });
      expect(() => getEntitlementsForTier('free')).toThrow(MemoryPortMissing);
      try { sinceLastReset([]); } catch (e) { expect(e).toBeInstanceOf(MemoryPortMissing); expect(e.port).toBe('quota.sinceLastReset'); }
      expect.assertions(3);
    });
  });

  describe('lib/activity · lib/activity-ledger（users · context）', () => {
    it('backfillLastActive() 转给 users.backfillLastActive，返回值原样', () => {
      expect(backfillLastActive()).toBe(2);
      expect(called('users.backfillLastActive')).toEqual([[]]);
    });

    it('listUsersForJob 把 jobName 与 opts 原样交给端口；端口给 id 时还回调用方传进来的同一行', () => {
      const rows = [{ id: 'u1', active: true, email: 'a@x' }, { id: 'u2', active: false }, { id: 'u3', active: true }];
      const now = new Date('2026-11-03T03:00:00Z');
      const out = listUsersForJob('memory-nightly', { users: rows, now });
      expect(out).toEqual([rows[0], rows[2]]);
      expect(out[0]).toBe(rows[0]);
      expect(called('users.listForJob')).toEqual([['memory-nightly', { users: rows, now }]]);
    });

    it('没传 users、端口给 id → { id }；端口给行 → 原样；没 id 的项丢掉', () => {
      unbindHost();
      const ports = createFakePorts({ users: { listForJob: (job) => (job === 'memory-weekly' ? ['u9', '', null] : [{ id: 'u7', tier: 'pro' }, { name: 'no id' }]) } });
      bindHost({ ...t.host, ports });
      expect(listUsersForJob('memory-weekly')).toEqual([{ id: 'u9' }]);
      expect(listUsersForJob('memory-quarterly')).toEqual([{ id: 'u7', tier: 'pro' }]);
    });

    it('传了 users：端口给的 id / 行都换回调用方那一行（同一对象），那批以外的人丢掉——旧树只从 rows 里挑', () => {
      unbindHost();
      const rows = [{ id: 'u1', email: 'a@x' }, { id: 'u2' }];
      const ports = createFakePorts({ users: { listForJob: (job) => (job === 'review-extract' ? ['u2', 'u_stranger', 'u1'] : [{ id: 'u1', copy: true }, { id: 'u_stranger' }]) } });
      bindHost({ ...t.host, ports });
      const ids = listUsersForJob('review-extract', { users: rows });
      expect(ids).toEqual([rows[1], rows[0]]);
      expect(ids[0]).toBe(rows[1]);
      const fromRows = listUsersForJob('memory-tiers', { users: rows });
      expect(fromRows).toHaveLength(1);
      expect(fromRows[0]).toBe(rows[0]);
    });

    it('缺省假端口（今天的 users.listForJob 给 userId[]）也能用：引擎拿到的是带 id 的行', () => {
      unbindHost();
      const ports = createFakePorts();
      ports.seed.setUser('u5', { email: 'e@x' });
      bindHost({ ...t.host, ports });
      expect(listUsersForJob('memory-organize', { users: [{ id: 'u5', email: 'e@x' }] })).toEqual([{ id: 'u5', email: 'e@x' }]);
    });

    it('exportUserActivity(userId) 转给 context.activity，旧形状（days / months 都是数组）原样还回', () => {
      const a = exportUserActivity('u1');
      expect(a.ledger_ver).toBe(3);
      expect(a.days).toHaveLength(1);
      expect(a.months).toEqual([{ month: '2026-11', valid_days: 1, user: 'u1' }]);
      expect(called('context.activity')).toEqual([['u1']]);
    });

    it('端口少给 months / 给 null → 补成空数组，导出方读 .length 不炸；回 Promise → 点名抛', () => {
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts({ context: { activity: () => ({ days: [] }) } }) });
      expect(exportUserActivity('u1')).toEqual({ days: [], months: [] });
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts({ context: { activity: () => null } }) });
      expect(exportUserActivity('u1')).toEqual({ days: [], months: [] });
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts({ context: { activity: () => Promise.resolve({ days: [], months: [] }) } }) });
      expect(() => exportUserActivity('u1')).toThrow(/must return synchronously/);
    });
  });

  describe('services/billing.service（identity · quota · metering）', () => {
    it('resolveUserTier 读内核 identity.tierOf（account 登记的生效档位）', () => {
      t.kernel.identity.setUser('u_pro', { tier: 'pro' });
      const billing = createBillingService({});
      expect(billing.resolveUserTier('u_pro')).toBe('pro');
      expect(billing.resolveUserTier('u_nobody')).toBe('free');
    });

    it('checkEntitlement 非记忆条数的 kind：(userId, kind, opts) 原样交给 quota.check，超了还旧树的 quotaError，没超 null', () => {
      const billing = createBillingService({});
      expect(billing.checkEntitlement('u_over', 'import_sources')).toEqual(quotaError('import_sources', 'pro', 'free'));
      expect(billing.checkEntitlement('u1', 'smart', { feature: 'memory.light_consolidate' })).toBeNull();
      expect(called('quota.check')).toEqual([['u_over', 'import_sources', {}], ['u1', 'smart', { feature: 'memory.light_consolidate' }]]);
      expect(episodes.calls).toEqual([]);
    });

    it("checkEntitlement('memory')：有条数上限的档位由引擎数 episode（含 ai_excluded）交给 quota.check——同步、模块一装好就能用", () => {
      const billing = createBillingService({});
      episodes.counts.set('u_full', 2000);
      episodes.counts.set('u_room', 12);
      expect(billing.checkEntitlement('u_full', 'memory')).toEqual(quotaError('memory_items', 'pro', 'free'));
      expect(billing.checkEntitlement('u_room', 'memory')).toBeNull();
      expect(episodes.calls).toEqual([{ userId: 'u_full', opts: { includeExcluded: true } }, { userId: 'u_room', opts: { includeExcluded: true } }]);
      expect(called('quota.check')).toEqual([['u_full', 'memory', { count: 2000 }], ['u_room', 'memory', { count: 12 }]]);
      expect(called('quota.entitlementsForTier')).toEqual([['free'], ['free']]);
    });

    it("checkEntitlement('memory')：不限条数的档位（memoryItemsLimit null，含 OSS）不数也不问，直接 null", () => {
      t.kernel.identity.setUser('u_pro', { tier: 'pro' });
      const billing = createBillingService({});
      episodes.counts.set('u_pro', 99999);
      expect(billing.checkEntitlement('u_pro', 'memory')).toBeNull();
      expect(episodes.calls).toEqual([]);
      expect(called('quota.check')).toEqual([]);
    });

    it('recordUsage(userId, feature, opts) 原样交给 metering.recordUsage，还旧树的形状；端口没给返回值 → null', () => {
      const billing = createBillingService({});
      const opts = { credits: 0, force: true, llmCalls: 4, model: 'm-1' };
      expect(billing.recordUsage('u1', 'memory.extract', opts)).toEqual({ event: { id: 'ue_1', user_id: 'u1', feature: 'memory.extract' }, warned: false, overLimit: false, firstFreeProfile: false, creditsDeducted: 0 });
      expect(billing.recordUsage('u1', 'memory.import_source', { credits: 0 })).toBeNull();
      expect(called('metering.recordUsage')).toEqual([['u1', 'memory.extract', opts], ['u1', 'memory.import_source', { credits: 0 }]]);
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts({ metering: { recordUsage: () => undefined } }) });
      expect(billing.recordUsage('u1', 'memory.extract', { force: true })).toBeNull();
    });

    it('getMonthlyUsage(userId) → quota.monthlyUsage，旧形状原样', () => {
      const billing = createBillingService({});
      expect(billing.getMonthlyUsage('u1')).toEqual({ smart: 12, visitor: 0, images: 1, profileRefresh: 0, importSources: 3, mindmapSummary: 1, billingPeriod: '2026-11' });
      expect(called('quota.monthlyUsage')).toEqual([['u1']]);
    });

    it('quota 方法缺了 → 点名抛 MemoryPortMissing', () => {
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts({ quota: { check: undefined, monthlyUsage: undefined } }) });
      const billing = createBillingService({});
      for (const [fn, port] of [[() => billing.checkEntitlement('u1', 'smart'), 'quota.check'], [() => billing.getMonthlyUsage('u1'), 'quota.monthlyUsage']]) {
        try { fn(); throw new Error('no throw'); } catch (e) { expect(e).toBeInstanceOf(MemoryPortMissing); expect(e.port).toBe(port); }
      }
    });
  });

  describe('services/memory-access.service · mcp/rate-buckets（principal）', () => {
    const req = { gedoAuth: { via: 'pat', patId: 'pat_7' } };
    const user = { id: 'u1' };

    it('principalOfRequest(store, req, user) → principal.resolve(req, user)，主体旧形状；不是 PAT 打进来的不问端口、直接 null', () => {
      const p = principalOfRequest({ unused: true }, req, user);
      expect(p).toEqual({ kind: 'pat', pat_id: 'pat_7', conn_id: null, client_id: null, rate_key: 'pat:pat_7', user_id: 'u1', scopes: ['memory.read'], redact_pii: true, label: 'Claude', host: 'claude.ai' });
      expect(principalOfRequest({}, { gedoAuth: { via: 'session' } }, user)).toBeNull();
      expect(principalOfRequest({}, { gedoAuth: { via: 'pat' } }, user)).toBeNull();
      expect(principalOfRequest({}, req, null)).toBeNull();
      expect(called('principal.resolve')).toEqual([[req, user]]);
    });

    it('端口给的主体不是 PAT（OAuth 令牌绑在 /mcp）或不是这个用户自己的 → null', () => {
      unbindHost();
      const other = { kind: 'pat', pat_id: 'pat_7', rate_key: 'pat:pat_7', user_id: 'u_other', scopes: [], redact_pii: true };
      const oauth = { kind: 'oauth', pat_id: null, rate_key: 'oauth:c:u1', user_id: 'u1', scopes: [], redact_pii: true };
      let next = other;
      bindHost({ ...t.host, ports: createFakePorts({ principal: { resolve: () => next } }) });
      expect(principalOfRequest({}, req, user)).toBeNull();
      next = oauth;
      expect(principalOfRequest({}, req, user)).toBeNull();
      next = Promise.resolve({ kind: 'pat', user_id: 'u1' });
      expect(principalOfRequest({}, req, user)).toBeNull();
    });

    it('缺省假端口的 resolve 不认请求 → null（路由回 400 pat_required）', () => {
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts() });
      expect(principalOfRequest({}, req, user)).toBeNull();
    });

    it('connectionOf(store, principal) → principal.connectionOf(principal)，{ source, key, prefs, share, redactPii }', () => {
      const p = principalOfRequest({}, req, user);
      expect(connectionOf({}, p)).toEqual({ source: { key: 'pat:pat_7', label: 'Claude', host: 'claude.ai' }, key: 'pat:pat_7', prefs: { sessions: 'candidates' }, share: { level: 'summary' }, redactPii: true });
      expect(called('principal.connectionOf')).toEqual([[p]]);
    });

    it('端口按今天 spec 只给 { key, label, share } → 按旧树补齐 source / prefs / redactPii（缺省开）', () => {
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts({ principal: { connectionOf: (pr) => ({ key: `pat:${pr.pat_id}`, label: 'My token', share: { level: 'full' } }) } }) });
      const pr = { kind: 'pat', pat_id: 'pat_9', user_id: 'u1', label: 'Claude', host: 'claude_code', redact_pii: undefined };
      expect(connectionOf({}, pr)).toEqual({ key: 'pat:pat_9', label: 'My token', share: { level: 'full' }, source: { key: 'pat:pat_9', label: 'My token', host: 'claude_code' }, prefs: {}, redactPii: true });
      expect(connectionOf({}, { ...pr, redact_pii: false }).redactPii).toBe(false);
    });

    it('三个限流函数收 rate_key 字符串，原样交给端口；allow* 还布尔', () => {
      expect(RateBuckets.allowRequest('pat:pat_7')).toBe(true);
      expect(RateBuckets.allowRequest('pat:empty')).toBe(false);
      expect(RateBuckets.allowSessionIngest('pat:pat_7')).toBe(true);
      expect(RateBuckets.allowSessionIngest('pat:empty')).toBe(false);
      expect(RateBuckets.sessionRetryAfterSec('pat:empty')).toBe(6);
      expect(called('principal.allowRequest')).toEqual([['pat:pat_7'], ['pat:empty']]);
      expect(called('principal.allowSessionIngest')).toEqual([['pat:pat_7'], ['pat:empty']]);
      expect(called('principal.sessionRetryAfterSec')).toEqual([['pat:empty']]);
    });

    it('限流端口回 Promise → 点名抛，不当放行（!promise 恒为 false 会让限流静默失效）', () => {
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts({ principal: { allowRequest: async () => false, allowSessionIngest: async () => false, sessionRetryAfterSec: async () => 6 } }) });
      expect(() => RateBuckets.allowRequest('pat:1')).toThrow(/allowRequest must return synchronously/);
      expect(() => RateBuckets.allowSessionIngest('pat:1')).toThrow(/allowSessionIngest must return synchronously/);
      expect(() => RateBuckets.sessionRetryAfterSec('pat:1')).toThrow(/sessionRetryAfterSec must return synchronously/);
    });

    it('principal 端口没给 → MemoryPortMissing', () => {
      unbindHost();
      const ports = createFakePorts();
      delete ports.principal;
      bindHost({ ...t.host, ports });
      expect(() => RateBuckets.allowRequest('pat:1')).toThrow(MemoryPortMissing);
      expect(() => principalOfRequest({}, req, user)).toThrow(MemoryPortMissing);
    });
  });

  describe('skills/telemetry（metering，缺了不抛）', () => {
    it('trackSkillEvent(userId, event, props) → metering.telemetry(userId, event, props)，返回 undefined', () => {
      const props = { source: 'auto_extract', kind: 'memory', decision: 'approve' };
      expect(trackSkillEvent('u1', 'capture_decided', props)).toBeUndefined();
      expect(called('metering.telemetry')).toEqual([['u1', 'capture_decided', props]]);
    });

    it('没绑宿主 / 没给 metering / 端口没 telemetry / 端口抛错或拒绝：什么都不做', async () => {
      unbindHost();
      expect(() => trackSkillEvent('u1', 'capture_decided', {})).not.toThrow();
      const noMetering = createFakePorts(); delete noMetering.metering;
      bindHost({ ...t.host, ports: noMetering });
      expect(() => trackSkillEvent('u1', 'capture_decided', {})).not.toThrow();
      unbindHost();
      const noMethod = createFakePorts(); delete noMethod.metering.telemetry;
      bindHost({ ...t.host, ports: noMethod });
      expect(() => trackSkillEvent('u1', 'capture_decided', {})).not.toThrow();
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts({ metering: { telemetry: () => { throw new Error('disk full'); } } }) });
      expect(() => trackSkillEvent('u1', 'capture_decided', {})).not.toThrow();
      unbindHost();
      bindHost({ ...t.host, ports: createFakePorts({ metering: { telemetry: () => Promise.reject(new Error('net')) } }) });
      expect(trackSkillEvent('u1', 'capture_decided', {})).toBeUndefined();
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  describe('services/deliverables.service（context）', () => {
    it('deliverableBytes(userId) → context.deliverableBytes(userId)，一个数；没有 → 0', () => {
      expect(deliverableBytes('u1')).toBe(4096);
      expect(deliverableBytes('u2')).toBe(0);
      expect(called('context.deliverableBytes')).toEqual([['u1'], ['u2']]);
    });
  });
});
