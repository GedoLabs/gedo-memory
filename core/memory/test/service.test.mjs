// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `gedo-memory` 独立服务（bootstrap-service.mjs）：真内核（core/kernel createKernel）+ 记忆 + 单机宿主，起一个 HTTP 进程（§10.2 ③ 孤立起动）。
 * 钉：路由能答（会话令牌读自己的情节、PAT 走记忆即服务的写入与召回、scope 不对 403、PAT 打不了 'user' 路由、没令牌 401）、
 * 事件能发（写情节时真内核的事件总线收到 memory.episode_written）、jobs 能跑（导入 janitor）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startMemoryService } from '../bootstrap-service.mjs';
import { unbindHost } from '../src/_host/binding.mjs';

const SESSION = 'sess_standalone_0123456789';
const PAT = 'gedo_pat_standalone_0123456789';
const READ_ONLY = 'gedo_pat_readonly_0123456789';
const standalone = {
  users: [{ id: 'svc-u1', email: 'svc@example.com', language: 'zh' }],
  tokens: [
    { token: SESSION, userId: 'svc-u1', kind: 'session' },
    { token: PAT, userId: 'svc-u1', kind: 'pat', scopes: ['memory.read', 'memory.ingest'], label: 'AML', host: 'aml' },
    { token: READ_ONLY, userId: 'svc-u1', kind: 'pat', scopes: ['memory.read'], label: 'reader' },
  ],
};

let svc; const seen = [];
beforeAll(async () => {
  svc = await startMemoryService({ standalone });
  svc.service.kernel.events.on('memory.episode_written', (p) => seen.push(p));
});
afterAll(async () => { await svc?.close(); unbindHost(); });

const call = async (method, path, { token, body } = {}) => {
  const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
  const r = await fetch(`${svc.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* 不是 JSON */ }
  return { status: r.status, json, text };
};

describe('gedo-memory 独立服务（真内核）', () => {
  it('宿主的 store 句柄键齐全（内核 STORE_HANDLE_KEYS，含 dropRequestCache）', async () => {
    const { STORE_HANDLE_KEYS } = await import('../../kernel/contract/host.mjs');
    for (const k of STORE_HANDLE_KEYS) expect(typeof svc.service.host.kernel.store[k], k).toBe('function');
  });

  it('健康检查；149 条路由挂上（没了卡、接着不给 AI 的人 2 条 12-26 + 「说一句就改」3 条、「Gedo 动过的」1 条 12-25 + 资料里写着的待办、删掉的笔记找回来各 1 条 12-25 + 「记忆」那几页 4 条 12-25 + 月度 / 年度概述 1 条 11-29 + 115 + 图鉴卡用处 11-14 + 回复偏好 2 条 11-16 + 时期 4 条 11-24 + 对不上 / 补时间 / 八维历史 5 条 11-24 + 确认八维的档 1 条 11-25 + 补细种类 1 条 11-25 + 决定 4 条 11-26 + 引导补齐答题 1 条 11-27 + 推测 1 条 11-27 + 回复下面那张小卡 1 条 11-27）', async () => {
    const r = await call('GET', '/healthz');
    expect(r).toMatchObject({ status: 200, json: { ok: true, service: 'gedo-memory', routes: 149 } });
    expect(r.json.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('会话令牌：写一条情节（api），GET /v1/me/episodes 读得到；真内核的事件总线收到 episode_written', async () => {
    svc.service.api['capture.write']({ userId: 'svc-u1', type: 'important_info', contentRaw: '我在新加坡做产品', writeOrigin: 'test' });
    const r = await call('GET', '/v1/me/episodes', { token: SESSION });
    expect(r.status, r.text).toBe(200);
    expect(r.text).toContain('我在新加坡做产品');
    expect(seen.some((p) => p.user_id === 'svc-u1')).toBe(true);
  });

  it('PAT：外部会话写进来、召回得到；只读 PAT 写不了（403）；PAT 打不了 user 路由；没令牌 401', async () => {
    const w = await call('POST', '/v1/memory/sessions', { token: PAT, body: { request_id: 'req-1', session_id: 's-1', messages: [{ role: 'user', content: '我下个月搬去东京' }] } });
    expect([200, 201, 202], w.text).toContain(w.status);
    const ro = await call('POST', '/v1/memory/sessions', { token: READ_ONLY, body: { request_id: 'req-2', session_id: 's-2', messages: [{ role: 'user', content: 'x' }] } });
    expect(ro).toMatchObject({ status: 403, json: { error: 'insufficient_scope', scope: 'memory.ingest' } });
    const rc = await call('POST', '/v1/memory/recall', { token: PAT, body: { query: '新加坡' } });
    expect(rc.status, rc.text).toBe(200);
    expect(rc.json).toHaveProperty('contract_version');
    expect(JSON.stringify(rc.json.data)).toContain('新加坡');
    expect((await call('GET', '/v1/me/episodes', { token: PAT })).status).toBe(403);
    expect((await call('GET', '/v1/me/episodes')).status).toBe(401);
    expect((await call('GET', '/v1/nope', { token: SESSION })).status).toBe(404);
  });

  it('jobs 能跑：导入 janitor 在真内核 store 上跑完', async () => {
    const janitor = svc.service.jobs.find((j) => j.name === 'memory.import_janitor');
    expect(await janitor.run()).toEqual({ captures: 0 });
  });
});
