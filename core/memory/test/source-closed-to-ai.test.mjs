// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 不发给模型的资料，里面写的字不给模型：共用的一套用例在 source-closed-cases.mjs，这里跑新树这一份。
 *
 * Run: npx vitest run test/source-closed-to-ai.test.mjs
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sourceClosedCases } from './source-closed-cases.mjs';

const asked = [];
vi.mock('../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({ isAvailable: () => true, runTask: async (_task, messages) => { asked.push(JSON.stringify(messages)); return { content: '# 综述' }; } }),
}));
process.env.EMBEDDING_PROVIDER = 'openai-compatible';
delete process.env.EMBEDDING_API_KEY;

const { Store } = await import('./helpers/ported-host.mjs');
const Mem = await import('../src/memory/memory-file.service.mjs');
const store = Store();
const users = [];
afterAll(() => { for (const id of users) Mem.wipeUserMemory(id); });

sourceClosedCases({ describe, it, expect }, {
  SourceStore: await import('../src/memory/source-store.mjs'),
  Raw: await import('../src/memory/raw-layer.mjs'),
  Reads: await import('../src/mcp/memory-reads.mjs'),
  mindmapService: (await import('../src/memory/mindmap.service.mjs')).mindmapService,
  Mem, asked,
  user: (tag) => { const { id } = store.createUser({ email: `closed-${tag}-${randomUUID().slice(0, 8)}@example.com` }); users.push(id); return id; },
});
