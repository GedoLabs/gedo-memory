// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `gedo-memory` v1 的验收链：只经 HTTP，
 *   建号 → 签令牌 → 改设置与连接偏好 → 写记忆 → 召回 → 写外部会话 → 导出 .gmp →（调用方重启服务）→ 全部还在 → 删号。
 * 同一份链条打在两种「服务」上：子进程（test/service-v1.test.mjs，每次都跑）与容器（同一个文件，GEDO_MEMORY_DOCKER_E2E=1 时跑）。
 */
import { expect } from 'vitest';
import JSZip from 'jszip';

const FACT = 'I moved to Lisbon in March and started a pottery class on Thursdays.';
const SESSION_TEXT = 'Planning a trip to Porto next month with my sister.';

export function client(base, adminToken) {
  const call = async (method, path, { token, body, raw = false } = {}) => {
    const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
    const r = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (raw) return { status: r.status, headers: r.headers, buffer: Buffer.from(await r.arrayBuffer()) };
    const text = await r.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* 不是 JSON */ }
    return { status: r.status, json, text };
  };
  return { call, admin: (method, path, body) => call(method, path, { token: adminToken, body }) };
}

async function readPack(buffer) {
  expect(buffer.subarray(0, 2).toString('latin1')).toBe('PK');
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files);
  expect(names).toContain('manifest.json');
  const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
  let all = '';
  for (const n of names) if (!zip.files[n].dir) all += `\n${await zip.file(n).async('string')}`;
  return { manifest, names, all };
}

/** 重启前：建号、签令牌、写东西。回下一段要用的状态。 */
export async function chainBeforeRestart({ call, admin }) {
  const h = await call('GET', '/healthz');
  expect(h).toMatchObject({ status: 200, json: { ok: true, service: 'gedo-memory', admin: true } });

  // 管理口：没口令 401；口令对了建号
  expect((await call('POST', '/admin/users', { body: { email: 'x@example.com' } })).status).toBe(401);
  const u = await admin('POST', '/admin/users', { email: 'mina@example.com', display_name: 'Mina', language: 'en', timezone: 'Europe/Lisbon' });
  expect(u.status, u.text).toBe(201);
  const userId = u.json.user.id;

  const ses = await admin('POST', `/admin/users/${userId}/tokens`, { kind: 'session', label: 'owner' });
  expect(ses.status, ses.text).toBe(201);
  expect(ses.json.token).toMatch(/^gm_ses_/);
  const pat = await admin('POST', `/admin/users/${userId}/tokens`, {
    kind: 'pat', scopes: ['memory.read', 'memory.ingest'], label: 'Agent', host: 'agent.example',
    prefs: { sessions: 'candidates', assistant: 'none' },
  });
  expect(pat.status, pat.text).toBe(201);
  expect(pat.json).toMatchObject({ kind: 'pat', scopes: ['memory.read', 'memory.ingest'], prefs: { sessions: 'candidates', assistant: 'none' } });
  expect(pat.json).not.toHaveProperty('token_hash');
  // 认不得的 scope 当场拒
  expect((await admin('POST', `/admin/users/${userId}/tokens`, { kind: 'pat', scopes: ['everything'] })).json).toMatchObject({ error: 'invalid_scope' });
  // 一条马上吊销的
  const doomed = await admin('POST', `/admin/users/${userId}/tokens`, { kind: 'pat', scopes: ['memory.read'], label: 'doomed' });
  expect(doomed.status).toBe(201);
  expect((await call('POST', '/v1/memory/recall', { token: doomed.json.token, body: { query: 'x' } })).status).toBe(200);
  expect((await admin('DELETE', `/admin/tokens/${doomed.json.id}`)).json).toMatchObject({ ok: true });
  expect((await call('POST', '/v1/memory/recall', { token: doomed.json.token, body: { query: 'x' } })).status).toBe(401);

  // 设置（偏好）
  const st = await admin('PATCH', `/admin/users/${userId}/settings`, { ai_consent: { status: 'granted' }, privacy_settings: { pause_memory: false } });
  expect(st.status, st.text).toBe(200);
  expect(st.json.settings).toMatchObject({ language: 'en', timezone: 'Europe/Lisbon', ai_consent: { status: 'granted' } });

  // 写记忆（主人自己，会话令牌）→ 读得到；PAT 打不了主人的路由
  const w = await call('POST', '/v1/memory/capture', { token: ses.json.token, body: { type: 'important_info', content_raw: FACT } });
  expect(w.status, w.text).toBe(200);
  expect((await call('POST', '/v1/memory/capture', { token: pat.json.token, body: { type: 'important_info', content_raw: 'x' } })).status).toBe(403);
  const eps = await call('GET', '/v1/me/episodes', { token: ses.json.token });
  expect(eps.status, eps.text).toBe(200);
  expect(eps.text).toContain('Lisbon');

  // 召回（PAT）
  const rc = await call('POST', '/v1/memory/recall', { token: pat.json.token, body: { query: 'Where did I move to?' } });
  expect(rc.status, rc.text).toBe(200);
  expect(JSON.stringify(rc.json.data)).toContain('Lisbon');

  // 外部会话（PAT；连接偏好 sessions: candidates）
  const sw = await call('POST', '/v1/memory/sessions', {
    token: pat.json.token,
    body: { request_id: 'req-chain-1', session_id: 'chain-s1', title: 'Trip planning', messages: [{ id: 'm1', role: 'user', content: SESSION_TEXT }, { id: 'm2', role: 'assistant', content: 'Sounds fun.' }] },
  });
  expect([200, 201, 202], sw.text).toContain(sw.status);
  const sl = await call('GET', '/v1/memory/sessions', { token: pat.json.token });
  expect(sl.status, sl.text).toBe(200);
  const conv = sl.json.items.find((x) => x.external_session_id === 'chain-s1' || x.session_id === 'chain-s1');
  expect(conv, sl.text).toBeTruthy();

  // 连接偏好改成「不收对话」：当场生效（409 sessions_off）；重启后还是这样
  const pp = await admin('PATCH', `/admin/tokens/${pat.json.id}`, { prefs: { sessions: 'off' } });
  expect(pp.status, pp.text).toBe(200);
  expect(pp.json.token.prefs).toEqual({ sessions: 'off', assistant: 'none' });
  const refused = await call('POST', '/v1/memory/sessions', { token: pat.json.token, body: { request_id: 'req-chain-2', session_id: 'chain-s2', messages: [{ id: 'm3', role: 'user', content: 'x' }] } });
  expect(refused).toMatchObject({ status: 409, json: { error: 'sessions_off' } });

  // 导出 .gmp（主人）
  const ex = await call('GET', '/v1/memory/export.gmp', { token: ses.json.token, raw: true });
  expect(ex.status).toBe(200);
  const pack = await readPack(ex.buffer);
  expect(pack.all).toContain('Lisbon');

  return { userId, session: ses.json.token, pat: pat.json.token, patId: pat.json.id, doomed: doomed.json.token, conversationId: conv.id };
}

/** 重启后：账号、令牌、设置、连接偏好、记忆、外部会话都还在；最后删号，令牌一起失效。 */
export async function chainAfterRestart({ call, admin }, s) {
  expect((await call('GET', '/healthz')).status).toBe(200);
  const users = await admin('GET', '/admin/users');
  expect(users.json.users.map((x) => x.id)).toContain(s.userId);

  const one = await admin('GET', `/admin/users/${s.userId}`);
  expect(one.status, one.text).toBe(200);
  expect(one.json.settings).toMatchObject({ timezone: 'Europe/Lisbon', ai_consent: { status: 'granted' } });
  expect(one.json.tokens.find((t) => t.id === s.patId)).toMatchObject({ label: 'Agent', prefs: { sessions: 'off', assistant: 'none' } });
  const refused = await call('POST', '/v1/memory/sessions', { token: s.pat, body: { request_id: 'req-chain-3', session_id: 'chain-s3', messages: [{ id: 'm4', role: 'user', content: 'x' }] } });
  expect(refused).toMatchObject({ status: 409, json: { error: 'sessions_off' } });

  // 令牌还认、吊销的还是不认
  const eps = await call('GET', '/v1/me/episodes', { token: s.session });
  expect(eps.status, eps.text).toBe(200);
  expect(eps.text).toContain('Lisbon');
  expect((await call('POST', '/v1/memory/recall', { token: s.doomed, body: { query: 'x' } })).status).toBe(401);

  const rc = await call('POST', '/v1/memory/recall', { token: s.pat, body: { query: 'Where did I move to?' } });
  expect(rc.status, rc.text).toBe(200);
  expect(JSON.stringify(rc.json.data)).toContain('Lisbon');

  // 外部会话与原话
  const sl = await call('GET', '/v1/memory/sessions', { token: s.pat });
  expect(sl.json.items.some((x) => x.id === s.conversationId), sl.text).toBe(true);
  const msgs = await call('GET', '/v1/memory/sessions/chain-s1/messages', { token: s.pat });   // :id 是对方自己的会话号
  expect(msgs.status, msgs.text).toBe(200);
  expect(msgs.text).toContain('Porto');

  const ex = await call('GET', '/v1/memory/export.gmp', { token: s.session, raw: true });
  expect(ex.status).toBe(200);
  expect((await readPack(ex.buffer)).all).toContain('Lisbon');

  // 删号：令牌一起失效，账号不在了
  const del = await admin('DELETE', `/admin/users/${s.userId}`);
  expect(del.status, del.text).toBe(200);
  expect((await call('GET', '/v1/me/episodes', { token: s.session })).status).toBe(401);
  expect((await call('POST', '/v1/memory/recall', { token: s.pat, body: { query: 'Lisbon' } })).status).toBe(401);
  expect((await admin('GET', `/admin/users/${s.userId}`)).status).toBe(404);
}
