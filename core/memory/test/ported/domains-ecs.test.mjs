// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, it, expect } from 'vitest';
/*
 * createRoutesFor(host, ['ecs'])（RouteContext 由宿主拼，不再手搭）；路由器用内核 http 的同一个 createRouter。清单本身一字不改。
 */
import { createRoutesFor } from '../../routes.mjs';
import { ported } from '../helpers/ported-host.mjs';
import { createRouter } from '../../../kernel/http/index.mjs';

const createRoutes = () => createRoutesFor(ported.host, ['ecs']);

const noop = () => {};
const ctx = null;

describe('domains/ecs（v2 B2）', () => {
  it('路由清单与出走前一致（method / path / auth）', () => {
    const router = createRouter();
    router.addAll(createRoutes(ctx));
    const list = router.list().map(({ method, path, auth }) => `${method} ${path} ${auth}`).sort();
    expect(list).toEqual([
      'GET /v1/ecs/history user',
      'POST /v1/ecs/record user',
    ]);
  });
});
