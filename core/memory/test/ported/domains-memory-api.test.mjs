// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, it, expect } from 'vitest';
/*
 * createRoutesFor(host, ['memoryApi'])（RouteContext 由宿主拼，不再手搭）；路由器用内核 http 的同一个 createRouter。清单本身一字不改。
 */
import { createRoutesFor } from '../../routes.mjs';
import { ported } from '../helpers/ported-host.mjs';
import { createRouter } from '../../../kernel/http/index.mjs';

const createRoutes = () => createRoutesFor(ported.host, ['memoryApi']);

const noop = () => {};
const ctx = null;

describe('domains/memory-api（记忆即服务 §3.3）', () => {
  it('路由清单（method / path / auth / scope）', () => {
    const defs = createRoutes(ctx);
    createRouter().addAll(defs); // 注册得上（auth 'pat' 必带 scope、不重复）
    const list = defs.map(({ method, path, auth = 'user', scope }) => `${method} ${path} ${auth}${scope ? ` ${scope}` : ''}`).sort();
    expect(list).toEqual([
      'DELETE /v1/connections/ai/:key/sessions/:conversationId user',
      'GET /v1/connections/ai/:key/sessions user',
      'GET /v1/memory/session-batches/:requestId pat memory.ingest',
      'GET /v1/memory/sessions pat memory.ingest',
      'GET /v1/memory/sessions/:id pat memory.ingest',
      'GET /v1/memory/sessions/:id/messages pat memory.read',
      'POST /v1/memory/recall pat memory.read',
      'POST /v1/memory/sessions pat memory.ingest',
    ]);
  });
});
