// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 搬来的那批收下以后补跑一次画像（inbox.service 的 scheduleProfileRefresh，会调模型）：「等你确认」把一大批切成几段收，也只在整批收完以后跑这一次。
 * Run: npx vitest run test/waiting-refresh.test.mjs
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ runs: [], pending: () => 0 }));
vi.mock('../src/memory/consolidation.service.mjs', async (original) => ({
  ...(await original()),
  consolidate: async (userId, { level }) => { seen.runs.push({ level, pending: seen.pending() }); },
}));
const { Store } = await import('./helpers/ported-host.mjs');
const { ADDED_IMPL } = await import('../ops/added.mjs');
const { decideInboxBatch } = await import('../src/memory/inbox.service.mjs');
const { wipeUserMemory } = await import('../src/memory/memory-file.service.mjs');
// 补跑那一趟是现装载这个文件再跑的，头一次要几百毫秒，机器忙的时候更久：先装好，下面等的就只是排上队的那一下
await import('../src/memory/consolidation.service.mjs');

const store = Store();
const u = store.createUser({ email: `waiting-refresh-${Date.now()}@example.com` }).id;
afterAll(async () => { await store.wipeUser(u); wipeUserMemory(u); });
beforeEach(() => { seen.runs.length = 0; });
/** 搬来的 n 条。话要写得开：建候选的时候很像的会认成同一条。 */
const moved = (n, source, about) => Array.from({ length: n }, (_, i) => store.createCapture(u, {
  source: 'import', source_id: source, payload: { type: 'important_info', category: 'identity', content: `${about} ${i * 7919} 回` },
}).id);
const left = (source) => store.listCaptures(u, { sourceId: source, status: 'pending', limit: 1000 }).length;
const settle = () => new Promise((r) => { setTimeout(r, 20); });
/** 等到跑过一趟，再多等一会儿：多跑一趟也看得见。 */
const once = async () => { await vi.waitFor(() => expect(seen.runs.length).toBeGreaterThan(0), { timeout: 5_000 }); await settle(); return seen.runs; };

describe('搬来的收完补跑一次画像', () => {
  it('切成几段收：前几段收完不跑，最后一段收完跑一次，这时候整批都已经在库里了', async () => {
    const ids = moved(70, 'src_a', '在操场上跑过');
    seen.pending = () => left('src_a');
    const one = await ADDED_IMPL['waiting.decide'](u, { batch: 'import.src_a', accept: ids.slice(0, 40), more: true });
    await settle();
    expect([one.accepted, seen.runs]).toEqual([40, []]);
    await ADDED_IMPL['waiting.decide'](u, { batch: 'import.src_a', accept: ids.slice(40), batch_id: one.batch_id });
    expect(await once()).toEqual([{ level: 'nightly', pending: 0 }]);
  });

  it('最后一段全是不要的，前面收下过的照样补跑', async () => {
    const ids = moved(4, 'src_b', '和老同学吃饭');
    await ADDED_IMPL['waiting.decide'](u, { batch: 'import.src_b', accept: ids.slice(0, 2), more: true });
    await ADDED_IMPL['waiting.decide'](u, { batch: 'import.src_b', drop: ids.slice(2) });
    expect(await once()).toHaveLength(1);
  });

  it('现在的待确认页一次发一批，和以前一样：收完就跑；一条没收不跑', async () => {
    const ids = moved(3, 'src_c', '周末学画水彩');
    await decideInboxBatch({ id: u }, ids.slice(0, 2).map((id) => ({ id, decision: 'approve' })));
    expect(await once()).toHaveLength(1);
    await decideInboxBatch({ id: u }, [{ id: ids[2], decision: 'reject' }]);
    await settle();
    expect(seen.runs).toHaveLength(1);
  });
});
