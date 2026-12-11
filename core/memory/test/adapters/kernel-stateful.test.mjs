// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * kernel-stateful 组的适配器（migration/adapters.json）：metrics、job-queue、live-bus、cloud-hooks、idempotency、
 * email.service、http/body。真引擎宿主 = 假内核 + 假端口 + 临时数据根（test/helpers/real-host.mjs）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import { Readable } from 'node:stream';
import { createRealTestHost } from '../helpers/real-host.mjs';
import { bindHost, unbindHost, MemoryHostUnbound } from '../../src/_host/binding.mjs';
import * as Metrics from '../../src/lib/metrics.mjs';
import { enqueueJob, cancelJobsBySource, getQueuePosition, deferJob, runQueuedJob, getJob } from '../../src/lib/job-queue.mjs';
import { noticeChanged } from '../../src/lib/live-bus.mjs';
import { getCloudHook } from '../../src/lib/cloud-hooks.mjs';
import { normalizeRequestId, beginIdempotent, settleIdempotent, abortIdempotent } from '../../src/lib/idempotency.mjs';
import * as EmailService from '../../src/services/email.service.mjs';
import { MAX_GMP_BYTES, GMP_PACK_MAX_BYTES, readBodyBuffer, readBodyToTempFile } from '../../src/http/body.mjs';

let t;
async function bind(opts) {
  t = await createRealTestHost(opts);
  bindHost(t.host);
  return t;
}
afterEach(() => { unbindHost(); t?.cleanup(); t = null; vi.restoreAllMocks(); });

describe('lib/metrics.mjs → host.kernel.platform.metrics', () => {
  it('没绑宿主时什么都不做，不抛', () => {
    expect(() => Metrics.incr('x')).not.toThrow();
    expect(() => Metrics.observeNamed('x', 3)).not.toThrow();
  });

  it('incr → inc(name, n)，observeNamed → observe(name, ms)', async () => {
    const { kernel } = await bind();
    const calls = [];
    kernel.platform.metrics = { inc: (...a) => calls.push(['inc', ...a]), observe: (...a) => calls.push(['observe', ...a]), gauge() {} };
    Metrics.incr('memory_secret_scrubbed', 3);
    Metrics.incr('memory_forgotten_hit');
    Metrics.observeNamed('memory_pgvector_search', 12.5);
    expect(calls).toEqual([['inc', 'memory_secret_scrubbed', 3], ['inc', 'memory_forgotten_hit', 1], ['observe', 'memory_pgvector_search', 12.5]]);
  });

  it('宿主的度量面抛错也不往外抛', async () => {
    const { kernel } = await bind();
    kernel.platform.metrics = { inc() { throw new Error('boom'); }, observe() { throw new Error('boom'); } };
    expect(() => Metrics.incr('a')).not.toThrow();
    expect(() => Metrics.observeNamed('a', 1)).not.toThrow();
  });

  it('startTimer 返回 done()，done() 是毫秒数', () => {
    const done = Metrics.startTimer();
    const ms = done();
    expect(typeof ms).toBe('number');
    expect(ms).toBeGreaterThanOrEqual(0);
  });
});

describe('lib/job-queue.mjs → host.kernel.jobs', () => {
  it('没绑宿主时入队即抛 MemoryHostUnbound', () => {
    expect(() => enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 's1' })).toThrow(MemoryHostUnbound);
  });

  it('enqueueJob 回旧形状的任务行，并把它交给内核队列', async () => {
    const { kernel } = await bind();
    const job = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 's1', priority: 2 });
    expect(job).toMatchObject({ type: 'source_ingest', user_id: 'u1', source_id: 's1', payload: {}, priority: 2, state: 'queued', attempts: 0, error: null, started_at: null, finished_at: null });
    expect(job.id).toMatch(/^job_/);
    expect(typeof job.enqueued_at).toBe('string');
    const queued = kernel._records.queued;
    expect(queued).toHaveLength(1);
    expect(queued[0].name).toBe('memory.source_ingest'); // 内核队列里带模块前缀；任务行的 type 照旧
    expect(queued[0].payload.id).toBe(job.id);
    expect(queued[0].opts).toMatchObject({ priority: 2, user_id: 'u1', source_id: 's1', job_id: job.id });
    expect(job.kernel_job_id).toBe(queued[0].id);
    expect(getJob(job.id)).toBe(job);
  });

  it('位次：优先级高的在前，同优先级按入队先后；非排队状态回 null', async () => {
    await bind();
    const a = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'a', priority: 0 });
    const b = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'b', priority: 5 });
    const c = enqueueJob({ type: 'source_ingest', user_id: 'u2', source_id: 'c', priority: 0 });
    expect(getQueuePosition(b.id)).toBe(1);
    expect(getQueuePosition(a.id)).toBe(2);
    expect(getQueuePosition(c.id)).toBe(3);
    expect(getQueuePosition('job_nope')).toBe(null);
  });

  it('cancelJobsBySource：排队中的直接取消、位次让出；再取消一次回 false', async () => {
    await bind();
    const a = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'a' });
    const b = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'b' });
    expect(cancelJobsBySource('u1', 'a')).toBe(true);
    expect(a.state).toBe('canceled');
    expect(a.finished_at).toBeTruthy();
    expect(getQueuePosition(a.id)).toBe(null);
    expect(getQueuePosition(b.id)).toBe(1);
    expect(cancelJobsBySource('u1', 'a')).toBe(false);
    expect(cancelJobsBySource('u2', 'b')).toBe(false); // 别人的来源不动
  });

  it('门面有 cancel / defer 时转给内核', async () => {
    const { kernel } = await bind();
    const cancels = []; const defers = [];
    kernel.jobs.cancel = (id) => cancels.push(id);
    kernel.jobs.defer = (id, ms, reason) => defers.push([id, ms, reason]);
    const a = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'a' });
    deferJob(a.id, 5000, 'extract_rate_limited');
    expect(defers).toEqual([[a.kernel_job_id, 5000, 'extract_rate_limited']]);
    cancelJobsBySource('u1', 'a');
    expect(cancels).toEqual([a.kernel_job_id]);
  });

  it('内核跑任务：runQueuedJob 维持状态机，handler 拿到旧形状的 job 与 ctx.isCanceled', async () => {
    const { kernel } = await bind();
    const job = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 's1' });
    const seen = [];
    await kernel.jobs.runAll(async (kjob) => {
      const r = await runQueuedJob(kjob.payload, async (j, ctx) => { seen.push({ id: j.id, state: j.state, canceled: ctx.isCanceled() }); });
      expect(r).toEqual({ state: 'done', not_before: null, error: null });
    });
    expect(seen).toEqual([{ id: job.id, state: 'running', canceled: false }]);
    expect(job.state).toBe('done');
    expect(job.attempts).toBe(1);
    expect(getQueuePosition(job.id)).toBe(null);
  });

  it('handler 里 deferJob → 回 queued、带 not_before，位次照算；到点才重新交给内核（不空转），之后能跑完', async () => {
    vi.useFakeTimers();
    try {
      const { kernel } = await bind();
      const job = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 's1' });
      const [first] = kernel._records.queued.splice(0);
      const r = await runQueuedJob(first.payload, async (j) => { expect(deferJob(j.id, 60_000, 'extract_rate_limited')).toBe(true); });
      expect(r.state).toBe('queued');
      expect(Date.parse(r.not_before)).toBe(Date.now() + 60_000);
      expect(job).toMatchObject({ state: 'queued', defer_reason: 'extract_rate_limited', deferred_count: 1, started_at: null, finished_at: null });
      expect(getQueuePosition(job.id)).toBe(1);
      // 内核今天的 enqueue 不认 delayMs：立刻交回去它就立刻送回来，空转一小时。所以没到点不交
      expect(kernel._records.queued).toHaveLength(0);
      vi.advanceTimersByTime(30_000);
      expect(kernel._records.queued).toHaveLength(0);
      vi.advanceTimersByTime(30_100);
      const again = kernel._records.queued.splice(0);
      expect(again).toHaveLength(1);
      expect(again[0].payload.id).toBe(job.id);
      expect(again[0].opts.not_before).toBe(job.not_before);
      expect(again[0].opts.delayMs).toBe(0);
      expect(job.kernel_job_id).toBe(again[0].id);
      // 到点：跑完
      expect((await runQueuedJob(again[0].payload, async () => {})).state).toBe('done');
      expect(job.attempts).toBe(2);
      vi.advanceTimersByTime(10 * 60_000);
      expect(kernel._records.queued).toHaveLength(0);   // 跑完的不会再被交
    } finally { vi.useRealTimers(); }
  });

  it('内核提前把没到点的任务送来：不跑 handler，到点只交一次（重复送来也只挂一个叫醒）', async () => {
    vi.useFakeTimers();
    try {
      const { kernel } = await bind();
      const job = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 's1' });
      const [k1] = kernel._records.queued.splice(0);
      expect(deferJob(job.id, 5_000, 'ocr_rate_limited')).toBe(true);   // 排队中被延后：门面没有 defer，只记 not_before
      expect(job.state).toBe('queued');
      const early = vi.fn();
      expect((await runQueuedJob(k1.payload, early)).state).toBe('queued');
      expect((await runQueuedJob(k1.payload, early)).state).toBe('queued');
      expect(early).not.toHaveBeenCalled();
      expect(kernel._records.queued).toHaveLength(0);
      vi.advanceTimersByTime(5_100);
      expect(kernel._records.queued).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it('等叫醒的时候被取消：到点不再交给内核', async () => {
    vi.useFakeTimers();
    try {
      const { kernel } = await bind();
      const job = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 's1' });
      const [k1] = kernel._records.queued.splice(0);
      await runQueuedJob(k1.payload, async (j) => { deferJob(j.id, 60_000, 'extract_rate_limited'); });
      expect(cancelJobsBySource('u1', 's1')).toBe(true);
      expect(job.state).toBe('canceled');
      vi.advanceTimersByTime(120_000);
      expect(kernel._records.queued).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('拿不到钥匙（host.kernel.vault.unlock）：不跑 handler、不算失败，延后十分钟回 queued；钥匙在就带着 user_id 去要', async () => {
    const { kernel } = await bind();
    const asks = [];
    let unlocked = false;
    kernel.vault.unlock = { ensureJobUnlocked: async (userId, purpose, opts) => { asks.push([userId, purpose, opts]); return unlocked ? { ok: true, acquired: true } : { ok: false, code: 'broker_down' }; } };
    const job = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 's1' });
    const handler = vi.fn(async () => {});
    const r = await runQueuedJob({ ...job }, handler);
    expect(handler).not.toHaveBeenCalled();
    expect(r.state).toBe('queued');
    expect(job.defer_reason).toBe('vault:broker_down');
    expect(Date.parse(job.not_before) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(asks).toEqual([['u1', 'ingest', { jobId: 'source_ingest' }]]);
    // 到点、钥匙拿到了：跑
    unlocked = true;
    job.not_before = new Date(Date.now() - 1).toISOString();
    expect((await runQueuedJob({ ...job }, handler)).state).toBe('done');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('同一条任务还在跑时被内核重复送来：不并发跑第二趟', async () => {
    await bind();
    const job = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 's1' });
    let release;
    const gate = new Promise((r) => { release = r; });
    const handler = vi.fn(() => gate);
    const first = runQueuedJob({ ...job }, handler);
    await Promise.resolve(); await Promise.resolve();
    expect(job.state).toBe('running');
    expect((await runQueuedJob({ ...job }, handler)).state).toBe('running');
    release();
    expect((await first).state).toBe('done');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('终结超过一天的任务行在入队时清掉（旧 sweepFinishedJobs）；没过一天的、排队中的留着', async () => {
    vi.useFakeTimers();
    try {
      await bind();
      const old = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'old' });
      await runQueuedJob({ ...old }, async () => {});
      const waiting = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'waiting' });
      vi.advanceTimersByTime(24 * 60 * 60 * 1000 - 120_000);
      const recent = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'recent' });
      await runQueuedJob({ ...recent }, async () => {});
      expect(getJob(old.id)).toBe(old);                     // 还没满一天
      vi.advanceTimersByTime(180_000);
      enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'trigger' });
      expect(getJob(old.id)).toBe(null);
      expect(getJob(recent.id)).toBe(recent);
      expect(getJob(waiting.id)).toBe(waiting);
    } finally { vi.useRealTimers(); }
  });

  it('跑的时候取消：ctx.isCanceled() 变 true，收尾记 canceled；handler 抛错记 failed 不外抛', async () => {
    await bind();
    const a = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'a' });
    const r1 = await runQueuedJob({ ...a }, async (j, ctx) => {
      expect(cancelJobsBySource('u1', 'a')).toBe(true);
      expect(ctx.isCanceled()).toBe(true);
    });
    expect(r1.state).toBe('canceled');
    // 已取消的任务内核再送来也不跑
    const never = vi.fn();
    expect((await runQueuedJob({ ...a }, never)).state).toBe('canceled');
    expect(never).not.toHaveBeenCalled();

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 'b' });
    const r2 = await runQueuedJob({ ...b }, async () => { throw new Error('pipeline broke'); });
    expect(r2).toEqual({ state: 'failed', not_before: null, error: 'pipeline broke' });
    expect(b.state).toBe('failed');
  });

  it('重启后内核送来的任务行会被认领回来；状态按宿主分开', async () => {
    await bind();
    const job = enqueueJob({ type: 'source_ingest', user_id: 'u1', source_id: 's1' });
    const snapshot = { ...job };
    unbindHost(); t.cleanup();
    await bind();
    expect(getQueuePosition(job.id)).toBe(null);     // 新宿主＝新表
    expect(getJob(job.id)).toBe(null);
    const r = await runQueuedJob(snapshot, async () => {});
    expect(r.state).toBe('done');
    expect(getJob(job.id)).toMatchObject({ id: job.id, state: 'done' });
  });
});

describe('lib/live-bus.mjs → memory.sources_changed', () => {
  it('sources → 发 memory.sources_changed { user_id }', async () => {
    const { events, kernel } = await bind();
    noticeChanged('u1', 'sources');
    expect(events).toEqual([{ name: 'memory.sources_changed', payload: { user_id: 'u1' } }]);
    expect(kernel.events._log.at(-1)).toEqual({ name: 'memory.sources_changed', payload: { user_id: 'u1' } });
  });

  it('inbox → 发 memory.inbox_changed { user_id }（建候选、改候选状态时）', async () => {
    const { events } = await bind();
    noticeChanged('u1', 'inbox');
    expect(events).toEqual([{ name: 'memory.inbox_changed', payload: { user_id: 'u1' } }]);
  });

  it('别的提示种类、空 userId、没绑宿主：不发、不抛', async () => {
    expect(() => noticeChanged('u1', 'sources')).not.toThrow();
    const { events } = await bind();
    noticeChanged('u1', 'notification');
    noticeChanged('u1', 'world', { world_id: 'w1' });
    noticeChanged('', 'sources');
    noticeChanged('u1', 'bogus');
    expect(events).toEqual([]);
  });
});

describe('lib/cloud-hooks.mjs → host.config.cloudHooks', () => {
  it('没绑宿主 / 没给 / 给的不是函数：null', async () => {
    expect(getCloudHook('worlds.redactEpisodes')).toBe(null);
    await bind();
    expect(getCloudHook('worlds.redactEpisodes')).toBe(null);
    unbindHost(); t.cleanup();
    await bind({ config: { cloudHooks: { 'worlds.redactEpisodes': 'nope' } } });
    expect(getCloudHook('worlds.redactEpisodes')).toBe(null);
  });

  it('对象或 Map 里登记的函数原样给出', async () => {
    const fn = vi.fn(() => 2);
    await bind({ config: { cloudHooks: { 'worlds.redactEpisodes': fn } } });
    expect(getCloudHook('worlds.redactEpisodes')).toBe(fn);
    unbindHost(); t.cleanup();
    await bind({ config: { cloudHooks: new Map([['worlds.redactEpisodes', fn]]) } });
    expect(getCloudHook('worlds.redactEpisodes')).toBe(fn);
  });

  it('未登记的名字即抛（名字打错不能静默降级）', () => {
    expect(() => getCloudHook('worlds.redactepisodes')).toThrow(/未登记的 hook 名/);
  });
});

describe('lib/idempotency.mjs（引擎内存）', () => {
  const uid = () => `u_${Math.random().toString(36).slice(2)}`;

  it('normalizeRequestId：8–64 位、限定字符，否则 null', () => {
    expect(normalizeRequestId('abcd1234')).toBe('abcd1234');
    expect(normalizeRequestId('  watch:req-01.x_y  ')).toBe('watch:req-01.x_y');
    expect(normalizeRequestId('short')).toBe(null);
    expect(normalizeRequestId('x'.repeat(65))).toBe(null);
    expect(normalizeRequestId('has space 123')).toBe(null);
    expect(normalizeRequestId(12345678)).toBe(null);
  });

  it('fresh → in_flight → settle → replay（第一次的结果原样）', () => {
    const u = uid();
    expect(beginIdempotent(u, 'req-00001')).toEqual({ state: 'fresh' });
    expect(beginIdempotent(u, 'req-00001')).toEqual({ state: 'in_flight' });
    settleIdempotent(u, 'req-00001', 200, { id: 'ep1' });
    expect(beginIdempotent(u, 'req-00001')).toEqual({ state: 'replay', status: 200, body: { id: 'ep1' } });
    expect(beginIdempotent(uid(), 'req-00001')).toEqual({ state: 'fresh' }); // 按用户分开
  });

  it('abort 撤掉占位（失败不记）；已经 settle 的不撤', () => {
    const u = uid();
    beginIdempotent(u, 'req-00002');
    abortIdempotent(u, 'req-00002');
    expect(beginIdempotent(u, 'req-00002')).toEqual({ state: 'fresh' });
    settleIdempotent(u, 'req-00002', 201, { ok: true });
    abortIdempotent(u, 'req-00002');
    expect(beginIdempotent(u, 'req-00002').state).toBe('replay');
  });

  it('TTL：占位 30 秒过期、结果一天过期', () => {
    const u = uid(); const t0 = Date.now();
    expect(beginIdempotent(u, 'req-00003', t0).state).toBe('fresh');
    expect(beginIdempotent(u, 'req-00003', t0 + 29_000).state).toBe('in_flight');
    expect(beginIdempotent(u, 'req-00003', t0 + 30_001).state).toBe('fresh');
    settleIdempotent(u, 'req-00003', 200, 'x', t0 + 31_000);
    expect(beginIdempotent(u, 'req-00003', t0 + 31_000 + 24 * 3600_000 - 1).state).toBe('replay');
    expect(beginIdempotent(u, 'req-00003', t0 + 31_000 + 24 * 3600_000).state).toBe('fresh');
  });
});

describe('services/email.service.mjs → host.kernel.comms.email', () => {
  it('导入完成信进内核 comms：地址、模板、语言（显式设置）与数据', async () => {
    const { kernel, ports } = await bind();
    ports.seed.setSettings('u1', { language: 'ja' });
    const r = await EmailService.sendImportComplete({ id: 'u1', email: 'u1@example.com', display_name: 'Mika' }, { kind: 'source', candidatesCreated: 4 });
    expect(r).toEqual({ ok: true });
    expect(kernel._records.mails).toHaveLength(1);
    const mail = kernel._records.mails[0];
    expect(mail.to).toBe('u1@example.com');
    expect(mail.template).toBe('import_complete');
    expect(mail.data).toMatchObject({ lang: 'ja', name: 'Mika', kind: 'source', candidatesCreated: 4, user_id: 'u1', category: 'updates' });
    expect(mail.data.openUrl).toMatch(/\/app$/);
  });

  it('user 行没带地址时问 port(identity).user；没有 settings 行时不认合成缺省，按漏斗 locale 再 en', async () => {
    const { kernel, ports } = await bind();
    ports.seed.setUser('u2', { email: 'u2@example.com', created_at: '2026-01-01T00:00:00Z' });
    await EmailService.sendImportComplete({ id: 'u2', locale: 'zh-CN' }, { kind: 'source', candidatesCreated: 0 });
    await EmailService.sendImportComplete({ id: 'u2' }, { kind: 'memory' });
    expect(kernel._records.mails.map((m) => [m.to, m.data.lang])).toEqual([['u2@example.com', 'zh'], ['u2@example.com', 'en']]);
  });

  it('退订了更新类邮件：不发，回 opted_out', async () => {
    const { kernel, ports } = await bind();
    ports.seed.setSettings('u3', { email_prefs: { updates: false } });
    expect(await EmailService.sendImportComplete({ id: 'u3', email: 'u3@example.com' }, { kind: 'source' }))
      .toEqual({ ok: false, skipped: true, reason: 'opted_out' });
    expect(kernel._records.mails).toEqual([]);
  });

  it('内核 comms 抛错：不外抛，回 { ok:false, error }', async () => {
    const { kernel } = await bind();
    kernel.comms.email = async () => { throw new Error('smtp down'); };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await EmailService.sendImportComplete({ id: 'u4', email: 'u4@example.com' }, {})).toEqual({ ok: false, error: 'smtp down' });
  });
});

describe('http/body.mjs', () => {
  const req = (chunks) => Readable.from(chunks.map((c) => Buffer.from(c)));

  it('上限常量', () => {
    expect(MAX_GMP_BYTES).toBe(32 * 1024 * 1024);
    expect(GMP_PACK_MAX_BYTES).toBeGreaterThan(0);
  });

  it('readBodyBuffer：拼回原始字节；超限抛 PAYLOAD_TOO_LARGE', async () => {
    expect((await readBodyBuffer(req(['ab', 'cd']))).toString()).toBe('abcd');
    await expect(readBodyBuffer(req(['abc', 'def']), { limit: 4 })).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('readBodyToTempFile：落临时文件、cleanup 删掉；超限时目录已删', async () => {
    const up = await readBodyToTempFile(req(['hello ', 'world']), { prefix: 'gmp-test-' });
    expect(up.bytes).toBe(11);
    expect(fs.readFileSync(up.path, 'utf8')).toBe('hello world');
    up.cleanup();
    expect(fs.existsSync(up.path)).toBe(false);
    const prefix = `gmp-kst-${process.pid}-`;
    const mine = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(prefix));
    await expect(readBodyToTempFile(req(['abc', 'def']), { limit: 4, prefix })).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    expect(mine()).toEqual([]);
  });
});

describe('改动记录 → memory.change_recorded（旧 onChangeRecorded 的跨模块形态，PR #135）', () => {
  it('写一行改动记录就发一个事件；载荷只带 id 与枚举，范围变窄的几个值带上，正文不出去', async () => {
    const { events } = await bind();
    await import('../../src/_host/events.mjs'); // 桥在这个模块装载时登记（createApi / 路由 / 引擎写入都会带上它）
    const { recordChange } = await import('../../src/memory/change-log.mjs');
    recordChange('u1', { op: 'flag', episodeId: 'ep_1', actor: 'user', fields: { ai_excluded: true, persona_audience: 'never', life_event: null, content_raw: '不该出去的正文' } });
    recordChange('u1', { op: 'supersede', episodeId: 'ep_2', supersededBy: 'ep_3' });
    const got = events.filter((e) => e.name === 'memory.change_recorded').map((e) => e.payload);
    expect(got[0]).toEqual({ user_id: 'u1', op: 'flag', episode_id: 'ep_1', changed: ['ai_excluded', 'persona_audience', 'life_event', 'content_raw'], ai_excluded: true, persona_audience: 'never', life_event_cleared: true });
    expect(JSON.stringify(got)).not.toContain('不该出去的正文');
    expect(got[1]).toEqual({ user_id: 'u1', op: 'supersede', episode_id: 'ep_2', superseded_by: 'ep_3' });
  });
});
