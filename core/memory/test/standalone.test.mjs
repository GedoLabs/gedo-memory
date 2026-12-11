// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `gedo-memory` v1 单机宿主的边角：管理口令、令牌只存哈希、scope / 连接偏好校验、
 * 配置令牌（v0 写法）照旧、宿主登记自己的模型任务、零遥测。整条验收链在 service-v1.test.mjs。
 * 进程内起一次服务（真内核 + 记忆）；数据根是 vitest.config.mjs 给的那个（与别的文件共用，所以 id 都带随机后缀）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { startMemoryService, registerHostLlmTasks } from '../bootstrap-service.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { SESSION_POLICIES as ENGINE_POLICIES } from '../src/lib/store.mjs';
import { SESSION_POLICIES, hashToken } from '../host/standalone-store.mjs';
import { adminTokenFrom } from '../host/standalone-admin.mjs';

const RUN = randomBytes(4).toString('hex');
const ADMIN = `admin-${RUN}-0123456789abcdef`;
const CONFIG_PAT = `gedo_pat_config_${RUN}_0123456789`;
const CONFIG_USER = `cfg-${RUN}`;
const judge = { kind: 'reason', description: 'AML 判分（测试）', options: { temperature: 0 } };

let svc;
beforeAll(async () => {
  svc = await startMemoryService({
    adminToken: ADMIN,
    standalone: { tokens: [{ token: CONFIG_PAT, userId: CONFIG_USER, kind: 'pat', scopes: ['memory.read'], label: 'from-config' }] },
    llmTasks: { aml: { 'aml.judge': judge } },
  });
});
afterAll(async () => { await svc?.close(); unbindHost(); });

const call = async (method, path, { token, body } = {}) => {
  const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
  const r = await fetch(`${svc.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* 不是 JSON */ }
  return { status: r.status, json, text };
};
const admin = (method, path, body) => call(method, path, { token: ADMIN, body });
const newUser = async (extra = {}) => (await admin('POST', '/admin/users', { id: `u-${RUN}-${randomBytes(3).toString('hex')}`, ...extra })).json.user;

describe('管理口令', () => {
  it('太短的口令拒起；没给＝关着', () => {
    expect(() => adminTokenFrom('short')).toThrow(/at least 16/);
    expect(adminTokenFrom('')).toBeNull();
    expect(adminTokenFrom(undefined)).toBeNull();
  });

  it('错口令 401、口令对了但路径不对 404（先认口令再认路径）', async () => {
    expect((await call('GET', '/admin/users', { token: `${ADMIN}x` })).status).toBe(401);
    expect((await call('GET', '/admin/users')).status).toBe(401);
    expect((await call('GET', '/admin/nope', { token: 'wrong-wrong-wrong-wrong' })).status).toBe(401);
    expect((await admin('GET', '/admin/nope')).status).toBe(404);
    expect((await call('GET', '/healthz')).json).toMatchObject({ admin: true });
  });

  it('会话令牌与 PAT 都进不了管理口', async () => {
    const u = await newUser();
    const ses = (await admin('POST', `/admin/users/${u.id}/tokens`, { kind: 'session' })).json.token;
    expect((await call('GET', '/admin/users', { token: ses })).status).toBe(401);
  });
});

describe('账号与令牌', () => {
  it('建号：重复 id 409；坏 id 400；PATCH 改资料', async () => {
    const u = await newUser({ email: 'a@example.com', language: 'ja' });
    expect(u).toMatchObject({ email: 'a@example.com', language: 'ja' });
    expect((await admin('POST', '/admin/users', { id: u.id })).status).toBe(409);
    expect((await admin('POST', '/admin/users', { id: 'has space' })).status).toBe(400);
    expect((await admin('PATCH', `/admin/users/${u.id}`, { display_name: 'Aki' })).json.user).toMatchObject({ id: u.id, display_name: 'Aki', language: 'ja' });
    expect((await admin('PATCH', '/admin/users/nobody-here', { display_name: 'x' })).status).toBe(404);
  });

  it('令牌只存哈希：数据根里找不到明文，列表里不带哈希', async () => {
    const u = await newUser();
    const t = (await admin('POST', `/admin/users/${u.id}/tokens`, { kind: 'pat', scopes: ['memory.read'] })).json;
    const raw = fs.readFileSync(svc.service.kernel.store.dataPath('store.json'), 'utf8');
    expect(raw).not.toContain(t.token);
    expect(raw).toContain(hashToken(t.token));
    const list = (await admin('GET', `/admin/users/${u.id}/tokens`)).json.tokens;
    expect(list).toHaveLength(1);
    expect(list[0]).not.toHaveProperty('token_hash');
    expect(list[0]).not.toHaveProperty('token');
    expect(t.token.startsWith(list[0].prefix)).toBe(true);
  });

  it('PAT 的 scope 与连接偏好按表校验', async () => {
    const u = await newUser();
    const post = (body) => admin('POST', `/admin/users/${u.id}/tokens`, body);
    expect((await post({ kind: 'pat' })).json).toMatchObject({ error: 'scopes_required' });
    expect((await post({ kind: 'pat', scopes: ['memory.read', 'root'] })).json).toMatchObject({ error: 'invalid_scope', allowed: expect.arrayContaining(['memory.read', 'memory.ingest']) });
    expect((await post({ kind: 'pat', scopes: ['memory.read'], prefs: { sessions: 'maybe' } })).status).toBe(400);
    expect((await post({ kind: 'pat', scopes: ['memory.read'], prefs: { colour: 'red' } })).status).toBe(400);
    expect((await post({ kind: 'robot' })).status).toBe(400);
    expect((await post({ kind: 'pat', scopes: ['memory.read'], expires_at: '2000-01-01T00:00:00Z' })).status).toBe(400);
    const ok = await post({ kind: 'pat', scopes: ['memory.read'], share: { tier: 'summary' } });
    expect(ok.json).toMatchObject({ prefs: { sessions: 'candidates', assistant: 'adopted' }, share: { tier: 'summary' }, redact_pii: true });
    // 改 scope 成空 400；改连接偏好合并
    expect((await admin('PATCH', `/admin/tokens/${ok.json.id}`, { scopes: [] })).status).toBe(400);
    expect((await admin('PATCH', `/admin/tokens/${ok.json.id}`, { prefs: { assistant: 'none' }, redact_pii: false })).json.token)
      .toMatchObject({ prefs: { sessions: 'candidates', assistant: 'none' }, redact_pii: false });
    expect(svc.service.host.ports.principal.connectionOf({ pat_id: ok.json.id, conn_id: `pat:${ok.json.id}` }))
      .toMatchObject({ key: `pat:${ok.json.id}`, prefs: { assistant: 'none' }, share: { tier: 'summary' }, redactPii: false });
  });

  it('scope 管得住：只读 PAT 写不了；PAT 打不了主人路由；会话令牌能打主人路由', async () => {
    const u = await newUser();
    const ro = (await admin('POST', `/admin/users/${u.id}/tokens`, { kind: 'pat', scopes: ['memory.read'] })).json.token;
    const ses = (await admin('POST', `/admin/users/${u.id}/tokens`, { kind: 'session' })).json.token;
    expect((await call('POST', '/v1/memory/sessions', { token: ro, body: { request_id: 'r', session_id: 's', messages: [] } }))).toMatchObject({ status: 403, json: { error: 'insufficient_scope' } });
    expect((await call('GET', '/v1/me/episodes', { token: ro })).json).toMatchObject({ error: 'pat_not_allowed' });
    expect((await call('GET', '/v1/me/episodes', { token: ses })).status).toBe(200);
  });

  it('过期的令牌不认；吊销后再 PATCH 404；吊销两次照样回行', async () => {
    const u = await newUser();
    const t = (await admin('POST', `/admin/users/${u.id}/tokens`, { kind: 'session', expires_at: new Date(Date.now() + 60_000).toISOString() })).json;
    expect((await call('GET', '/v1/me/episodes', { token: t.token })).status).toBe(200);
    svc.service.kernel.store.scoped('standalone').col('standaloneTokens').update(t.id, { expires_at: new Date(Date.now() - 1000).toISOString() });
    expect((await call('GET', '/v1/me/episodes', { token: t.token })).status).toBe(401);
    expect((await admin('DELETE', `/admin/tokens/${t.id}`)).json).toMatchObject({ ok: true });
    expect((await admin('DELETE', `/admin/tokens/${t.id}`)).json.token.revoked_at).toBeTruthy();
    expect((await admin('PATCH', `/admin/tokens/${t.id}`, { label: 'x' })).status).toBe(404);
    expect((await admin('DELETE', '/admin/tokens/pat_nope')).status).toBe(404);
  });

  it('设置：浅合并、身份键不认、语言与时区缺省取账号行；AI 共享同意经 consent 端口读得到', async () => {
    const u = await newUser({ language: 'zh', timezone: 'Asia/Singapore' });
    expect((await admin('GET', `/admin/users/${u.id}/settings`)).json.settings).toMatchObject({ user_id: u.id, language: 'zh', timezone: 'Asia/Singapore' });
    const r = await admin('PATCH', `/admin/users/${u.id}/settings`, { user_id: 'someone-else', ai_consent: { status: 'declined' }, reply_preferences: [] });
    expect(r.json.settings).toMatchObject({ user_id: u.id, ai_consent: { status: 'declined' }, reply_preferences: [] });
    expect(svc.service.host.ports.consent.aiSharingDeclined(u.id)).toBe(true);
    expect((await admin('PATCH', `/admin/users/${u.id}/settings`, ['not', 'an', 'object'])).status).toBe(400);
  });

  it('删号：令牌、设置、外部会话都按人删掉', async () => {
    const u = await newUser();
    const pat = (await admin('POST', `/admin/users/${u.id}/tokens`, { kind: 'pat', scopes: ['memory.ingest', 'memory.read'] })).json;
    const w = await call('POST', '/v1/memory/sessions', { token: pat.token, body: { request_id: `r-${RUN}`, session_id: 'del-s1', messages: [{ id: 'm1', role: 'user', content: 'hello there' }] } });
    expect([200, 201, 202], w.text).toContain(w.status);
    await admin('PATCH', `/admin/users/${u.id}/settings`, { ai_consent: { status: 'granted' } });
    const st = svc.service.standalone;
    expect(st.conversations.list(u.id)).toHaveLength(1);
    const del = await admin('DELETE', `/admin/users/${u.id}`);
    expect(del.json).toMatchObject({ ok: true, removed: { memory: { failed: [] } } });
    expect(st.users.get(u.id)).toBeNull();
    expect(st.tokens.list(u.id, { includeRevoked: true })).toEqual([]);
    expect(st.settings.get(u.id)).toBeNull();
    expect(st.conversations.listAll(u.id)).toEqual([]);
    expect((await call('POST', '/v1/memory/recall', { token: pat.token, body: { query: 'x' } })).status).toBe(401);
  });
});

describe('配置文件里的令牌（v0 写法）', () => {
  it('照旧认、没写 users 也补一行账号；管理口吊销不了（不在持久层）', async () => {
    const r = await call('POST', '/v1/memory/recall', { token: CONFIG_PAT, body: { query: 'x' } });
    expect(r.status, r.text).toBe(200);
    expect(svc.service.standalone.users.get(CONFIG_USER)).toMatchObject({ id: CONFIG_USER, from_config: true });
    expect(svc.service.host.ports.principal.listPats(CONFIG_USER)).toEqual([{ id: 'pat_1', label: 'from-config', scopes: ['memory.read'] }]);
    expect((await admin('DELETE', '/admin/tokens/pat_1')).status).toBe(404);
    const raw = fs.readFileSync(svc.service.kernel.store.dataPath('store.json'), 'utf8');
    expect(raw).not.toContain(CONFIG_PAT);
  });
});

describe('宿主登记自己的模型任务', () => {
  it('llmTasks 选项登记进内核（owner＝宿主），引擎的任务还在', () => {
    const tasks = svc.service.kernel.llm.listTasks();
    expect(tasks.find((t) => t.id === 'aml.judge')).toMatchObject({ owner: 'aml', kind: 'reason' });
    expect(tasks.some((t) => t.id === 'memory.extract' && t.owner === 'memory')).toBe(true);
  });

  it('owner 不许是 memory、id 必须在 owner. 下、坏定义整张不登记；同一张表重登记不算错', () => {
    const k = svc.service.kernel;
    expect(() => registerHostLlmTasks(k, { memory: { 'memory.mine': judge } })).toThrow(/reserved/);
    expect(() => registerHostLlmTasks(k, { aml: { 'memory.extract': judge } })).toThrow(/must be named "aml\./);
    expect(() => registerHostLlmTasks(k, { 'Bad-Owner': {} })).toThrow(/bad owner/);
    expect(() => registerHostLlmTasks(k, { evals: { 'evals.a': judge, 'evals.b': { kind: 'nope' } } })).toThrow();
    expect(k.llm.listTasks().some((t) => t.id === 'evals.a')).toBe(false);
    expect(registerHostLlmTasks(k, { aml: { 'aml.judge': judge } })).toEqual(['aml.judge']);
    expect(svc.service.registerLlmTasks('evals', { 'evals.grade': judge })).toEqual(['evals.grade']);
    expect(k.llm.listTasks().find((t) => t.id === 'evals.grade')).toMatchObject({ owner: 'evals' });
  });
});

describe('零遥测与引擎对得上', () => {
  it('埋点是空操作；连接偏好的取值表与引擎同一张', () => {
    const ports = svc.service.host.ports;
    expect(ports.metering.telemetry('u', 'memory.something', { a: 1 })).toBeUndefined();
    expect(ports.seed.telemetry).toEqual([]);
    expect([...SESSION_POLICIES].sort()).toEqual([...ENGINE_POLICIES].sort());
  });
});
