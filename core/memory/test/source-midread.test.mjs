// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 资料还在读他就动了手：共用的一套用例在 source-midread-cases.mjs，这里跑新树这一份。
 * 提取模型、认字、向量服务都是桩；用量的账归 account，这里给一个替身（同 ported/source-pipeline-batches.test.mjs）。
 *
 * Run: npx vitest run test/source-midread.test.mjs
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { fakeEmbedder, fakeModel, sourceMidreadCases } from './source-midread-cases.mjs';

const model = fakeModel();
vi.mock('../src/llm/router.mjs', () => ({ getLLMRouter: () => model }));
const embedder = fakeEmbedder();
Object.assign(process.env, embedder.env);
vi.stubGlobal('fetch', embedder.fetch);

const { Store, ported } = await import('./helpers/ported-host.mjs');
const { createFakePorts } = await import('../host/fake-ports.mjs');
const FREE = { ...createFakePorts().quota.entitlementsForTier('free'), extractChunksHourly: 200, extractChunksMonthly: 3000, importQueueWeight: 0 };
const ledger = [];
await ported.rebind({
  ports: createFakePorts({
    quota: {
      entitlementsForTier: () => FREE,
      usageEvents: (userId, { limit = 10000 } = {}) => ledger.filter((e) => e.user_id === userId).slice(-limit),
    },
    metering: {
      recordUsage: (userId, feature, opts = {}) => {
        const now = new Date().toISOString();
        const event = { id: `use_${ledger.length + 1}`, user_id: userId, feature, model: opts.model || null, llm_calls: opts.llmCalls || 0, credits_deducted: 0, billing_period: now.slice(0, 7), created_at: now };
        ledger.push(event);
        return { event, warned: false, overLimit: false, firstFreeProfile: false, creditsDeducted: 0 };
      },
    },
  }),
});

const { wipeUserMemory } = await import('../src/memory/memory-file.service.mjs');
const { createBillingService } = await import('../src/services/billing.service.mjs');
const { getChunkUsage, recordExtractUsage } = await import('../src/lib/ingest-budget.mjs');
const store = Store();
const billing = createBillingService(store);
const users = [];
afterAll(() => { for (const id of users) wipeUserMemory(id); });

sourceMidreadCases({ describe, it, expect, vi, beforeEach }, {
  model, embedder,
  SourceStore: await import('../src/memory/source-store.mjs'),
  Raw: await import('../src/memory/raw-layer.mjs'),
  runSourceIngest: (await import('../src/services/source-pipeline.service.mjs')).runSourceIngest,
  drainEmbedBacklog: (await import('../src/memory/embed-backlog.mjs')).drainEmbedBacklog,
  reconcileUserVectors: (await import('../src/memory/vector-janitor.mjs')).reconcileUserVectors,
  mayLeaveToPersona: (await import('../src/memory/source-privacy.mjs')).mayLeaveToPersona,
  user: (tag) => { const { id } = store.createUser({ email: `midread-${tag}-${randomUUID().slice(0, 8)}@example.com` }); users.push(id); return id; },
  pending: (userId, sourceId) => store.listCaptures(userId, { status: 'pending', limit: 500, sourceId }).length,
  used: (userId) => getChunkUsage(userId).hour,
  spend: (userId, n) => recordExtractUsage(userId, n, { billing }),
  hourly: FREE.extractChunksHourly,
});
