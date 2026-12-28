// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, it, expect } from 'vitest';
/*
 * createRoutesFor(host, ['memory'])（RouteContext 由宿主拼，不再手搭）；路由器用内核 http 的同一个 createRouter。清单本身一字不改。
 */
import { createRoutesFor } from '../../routes.mjs';
import { ported } from '../helpers/ported-host.mjs';
import { createRouter } from '../../../kernel/http/index.mjs';

const createRoutes = () => createRoutesFor(ported.host, ['memory']);

const noop = () => {};
const ctx = null;

describe('domains/memory（v2 B2）', () => {
  it('路由清单与出走前一致（method / path / auth）', () => {
    const router = createRouter();
    router.addAll(createRoutes(ctx));
    const list = router.list().map(({ method, path, auth }) => `${method} ${path} ${auth}`).sort();
    expect(list).toEqual([
      'DELETE /v1/memory/decisions/:id user',
      'DELETE /v1/memory/knowledge/concepts/:id user',
      'DELETE /v1/memory/knowledge/notes/:id user',
      'DELETE /v1/memory/periods/:id user',
      'DELETE /v1/memory/sources/:id user',
      'GET /v1/memory/archive/search user',
      'GET /v1/memory/asks/pending user',
      'GET /v1/memory/autobiography user',
      'GET /v1/memory/cognition-tree user',
      'GET /v1/memory/collections pat',
      'GET /v1/memory/conflicts user',
      'GET /v1/memory/consolidation-logs user',
      'GET /v1/memory/context user',
      'GET /v1/memory/decisions user',
      'GET /v1/memory/diagnostics user',
      'GET /v1/memory/dimensions user',
      'GET /v1/memory/dimensions/history user',
      'GET /v1/memory/episodes user',
      'GET /v1/memory/export.gmp user',
      'GET /v1/memory/export.okf.zip user',
      'GET /v1/memory/export/adapter user',
      'GET /v1/memory/guesses user',
      'GET /v1/memory/identity user',
      'GET /v1/memory/identity/versions user',
      'GET /v1/memory/import/jobs/:jobId user',
      'GET /v1/memory/inbox user',
      'GET /v1/memory/intent user',
      'GET /v1/memory/knowledge/concepts user',
      'GET /v1/memory/knowledge/concepts/:id user',
      'GET /v1/memory/knowledge/events user',
      'GET /v1/memory/knowledge/notes user',
      'GET /v1/memory/knowledge/notes/:id user',
      'GET /v1/memory/knowledge/search user',
      'GET /v1/memory/knowledge/usage user',
      'GET /v1/memory/life-conflicts user',
      'GET /v1/memory/narrative user',
      'GET /v1/memory/overview user',
      'GET /v1/memory/periods user',
      'GET /v1/memory/profile user',
      'GET /v1/memory/rollups user',
      'GET /v1/memory/search user',
      'GET /v1/memory/sources user',
      'GET /v1/memory/sources/:id user',
      'GET /v1/memory/sources/:id/content user',
      'GET /v1/memory/sources/:id/preview user',
      'GET /v1/memory/sources/:id/raw user',
      'GET /v1/memory/state/current user',
      'GET /v1/memory/stats user',
      'GET /v1/memory/working user',
      'PATCH /v1/memory/:id user',
      'PATCH /v1/memory/cognition-tree/nodes/:nodeId user',
      'PATCH /v1/memory/decisions/:id user',
      'PATCH /v1/memory/knowledge/concepts/:id user',
      'PATCH /v1/memory/knowledge/notes/:id user',
      'PATCH /v1/memory/periods/:id user',
      'PATCH /v1/memory/sources/:id user',
      'POST /v1/memory/analyze user',
      'POST /v1/memory/asks/:id user',
      'POST /v1/memory/autobiography user',
      'POST /v1/memory/backfill/event-kinds user',
      'POST /v1/memory/backfill/event-times user',
      'POST /v1/memory/backfill/undo user',
      'POST /v1/memory/capture user',
      'POST /v1/memory/cognition-tree user',
      'POST /v1/memory/conflicts/resolve user',
      'POST /v1/memory/conflicts/resolve-single user',
      'POST /v1/memory/consolidate user',
      'POST /v1/memory/decisions user',
      'POST /v1/memory/dimensions/:dimension/confirm user',
      'POST /v1/memory/dimensions/recompute user',
      'POST /v1/memory/episodes user',
      'POST /v1/memory/goals user',
      'POST /v1/memory/identity/recompute user',
      'POST /v1/memory/import user',
      'POST /v1/memory/import/external user',
      'POST /v1/memory/inbox/decide-batch user',
      'POST /v1/memory/knowledge/concepts user',
      'POST /v1/memory/knowledge/migrate-mindmaps user',
      'POST /v1/memory/knowledge/migrate-pkm user',
      'POST /v1/memory/knowledge/notes user',
      'POST /v1/memory/knowledge/notes/:id/restore user',
      'POST /v1/memory/knowledge/summarize user',
      'POST /v1/memory/life-conflicts/resolve user',
      'POST /v1/memory/migrate user',
      'POST /v1/memory/narrative/refresh user',
      'POST /v1/memory/periods user',
      'POST /v1/memory/reindex user',
      'POST /v1/memory/reorganize user',
      'POST /v1/memory/sources pat',
      'POST /v1/memory/sources/:id/extract user',
      'POST /v1/memory/sources/:id/preview/confirm user',
      'POST /v1/memory/sources/:id/retry user',
      'POST /v1/memory/sources/:id/todos user',
      'PUT /v1/memory/goals user',
      'PUT /v1/memory/profile user',
      'PUT /v1/memory/working user',
    ]);
  });
});
