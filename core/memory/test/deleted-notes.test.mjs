// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 删掉的笔记 30 天后真删，新树这一份引擎。用例只有一份：./deleted-notes-cases.mjs。 */
import path from 'node:path';

process.env.ENABLE_LLM = 'false';
process.env.VECTOR_JANITOR_BUDGET = '0';

const { Store } = await import('./helpers/ported-host.mjs');
const { deletedNotesCases } = await import('./deleted-notes-cases.mjs');
const { dataPath } = await import('../src/lib/data-dir.mjs');

deletedNotesCases({
  Notes: await import('../src/memory/knowledge-store.mjs'),
  Sources: await import('../src/memory/source-store.mjs'),
  mindmaps: (await import('../src/memory/mindmap.service.mjs')).mindmapService,
  Jobs: await import('../src/memory/engines/scheduled-jobs.mjs'),
  user: () => Store().createUser({ email: `gone-${Math.random().toString(36).slice(2)}@example.com` }).id,
  dir: (id) => path.join(dataPath('memories'), id),
});
