// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆的后台任务（jobs.mjs）：名字、cron 与环境变量照旧，形状过内核的 assertJobs；几条在真引擎 + 测试宿主上跑一遍。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createJobs } from '../jobs.mjs';
import { enqueueJob } from '../src/lib/job-queue.mjs';
import { createFakePorts } from '../host/fake-ports.mjs';
import { assertJobs } from '../../kernel/contract/host.mjs';
import manifest from '../manifest.mjs';

let t;
afterEach(() => { unbindHost(); t?.cleanup(); t = null; vi.unstubAllEnvs(); });
const byName = (jobs) => Object.fromEntries(jobs.map((j) => [j.name, j]));

describe('后台任务', () => {
  it('名字与 schedule 照旧；过内核 assertJobs；manifest 有 jobs 装载器', async () => {
    t = await createRealTestHost();
    const jobs = createJobs(t.host);
    expect(() => assertJobs(jobs)).not.toThrow();
    expect(jobs.map((j) => j.name)).toEqual([
      'memory.nightly', 'memory.weekly', 'memory.quarterly', 'memory.portrait', 'memory.import_janitor', 'memory.share_tag_sweep', 'memory.reason_sweep', 'memory.source_ingest',
      'memory.boot.session_batches', 'memory.boot.stranded_sources', 'memory.boot.entity_summaries', 'memory.boot.embed_backlog',
    ]);
    const j = byName(jobs);
    expect(j['memory.nightly'].schedule).toBe('0 3 * * *');
    expect(j['memory.weekly'].schedule).toBe('0 4 * * 1');
    expect(j['memory.quarterly'].schedule).toBe('0 5 1 1,4,7,10 *');
    expect(j['memory.portrait'].schedule).toBe('20 * * * *');
    expect(j['memory.import_janitor'].schedule).toBe('30 3 * * *');
    expect(j['memory.share_tag_sweep'].schedule).toBe('*/15 * * * *');
    expect(j['memory.reason_sweep'].schedule).toBe('*/15 * * * *');
    expect(j['memory.source_ingest'].schedule).toEqual({ queue: true });
    expect(typeof j['memory.source_ingest'].onFail).toBe('function');
    expect(j['memory.boot.embed_backlog'].schedule).toEqual({ atBoot: true, delayMs: 45_000, role: 'api' });
    expect((await manifest.jobs()).createJobs).toBe(createJobs);
    expect(() => createJobs()).toThrow(/host is required/);
  });

  it('cron 与时区跟环境变量走（旧名字）', async () => {
    vi.stubEnv('MEMORY_NIGHTLY_CRON', '15 2 * * *');
    vi.stubEnv('SCHEDULER_TZ', 'Asia/Singapore');
    t = await createRealTestHost();
    const j = byName(createJobs(t.host));
    expect(j['memory.nightly']).toMatchObject({ schedule: '15 2 * * *', timezone: 'Asia/Singapore' });
  });

  it('import janitor：只让 90 天前的导入候选过期；共享标签扫描封顶为 0 时不跑', async () => {
    t = await createRealTestHost();
    const j = byName(createJobs(t.host));
    const col = t.host.kernel.store.col('pendingCaptures');
    const old = new Date(Date.now() - 91 * 86_400_000).toISOString();
    col.insert({ id: 'imp_old', user_id: 'jb-u', kind: 'memory', status: 'pending', source_id: 's1', payload: {}, created_at: old });
    col.insert({ id: 'imp_new', user_id: 'jb-u', kind: 'memory', status: 'pending', source_id: 's1', payload: {}, created_at: new Date().toISOString() });
    col.insert({ id: 'chat_old', user_id: 'jb-u', kind: 'memory', status: 'pending', payload: {}, created_at: old });
    expect(await j['memory.import_janitor'].run()).toEqual({ captures: 1 });
    expect(col.get('imp_old').status).toBe('expired');
    expect(col.get('imp_new').status).toBe('pending');
    expect(col.get('chat_old').status).not.toBe('expired'); // 不是导入来的，归 14 天的机会式过期管
    vi.stubEnv('MEMORY_SHARE_TAG_MAX_CALLS', '0');
    expect(await j['memory.share_tag_sweep'].run()).toBeNull();
    // 找原因的证据（G10）：开关缺省关＝不跑；开了但封顶 0 也不跑
    expect(await j['memory.reason_sweep'].run()).toBeNull();
    vi.stubEnv('MEMORY_REASONS', 'on');
    vi.stubEnv('MEMORY_REASONS_MAX_CALLS', '0');
    expect(await j['memory.reason_sweep'].run()).toBeNull();
  });

  it('source_ingest：内核按名字送回任务行，经 runQueuedJob 跑管线（来源已删＝静默结束）', async () => {
    t = await createRealTestHost();
    const j = byName(createJobs(t.host));
    const job = enqueueJob({ type: 'source_ingest', user_id: 'jb-u', source_id: 'gone' });
    const queued = t.kernel._records.queued.at(-1);
    expect(queued.name).toBe('memory.source_ingest');
    const r = await j['memory.source_ingest'].run({ payload: queued.payload });
    expect(r.state).toBe('done');
    expect(job.id).toBe(queued.payload.id);
  });

  it('memory.nightly 叫到 tasks 登记的 ingestHooks.nightly（每个用户一次，带块预算）；夹在向量清扫之后、巩固之前（旧 memory-cron 顺序，引擎原样）', async () => {
    const calls = [];
    const ports = createFakePorts({ plugins: { ingestHooks: [{ name: 'tasks', budget: () => 7, nightly: async (userId, o) => { calls.push([userId, o.budget?.left]); return { segments: 0, windows: 0, candidates: 0, saved: 0 }; } }] } });
    ports.seed.setUser('jb-n1', { email: 'n1@example.com' });
    ports.seed.setUser('jb-n2', { email: 'n2@example.com' });
    t = await createRealTestHost({ ports });
    const j = byName(createJobs(t.host));
    await j['memory.nightly'].run();
    expect(calls.map(([u]) => u).sort()).toEqual(['jb-n1', 'jb-n2']);
    expect(calls.every(([, left]) => left === 7)).toBe(true);
    const src = (await import('node:fs')).readFileSync(new URL('../src/memory/engines/scheduled-jobs.mjs', import.meta.url), 'utf8');
    const at = (needle) => src.indexOf(needle);
    expect(at('reconcileAllVectors(await')).toBeLessThan(at('runReviewSweepForUser(u.id'));
    expect(at('runReviewSweepForUser(u.id')).toBeLessThan(at("consolidate(u.id, { level: 'nightly' })"));
  });

  it('起动那四件在空库上跑完，一件都没走到「失败只记日志」那条路', async () => {
    t = await createRealTestHost();
    const jobs = createJobs(t.host).filter((x) => x.name.startsWith('memory.boot.'));
    for (const x of jobs) await x.run();
    const failed = t.kernel._records.log.filter((l) => String(l.a?.[0] ?? '').includes('boot'));
    expect(failed).toEqual([]);
  });
});
