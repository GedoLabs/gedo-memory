// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * job-queue 最小用例（core/kernel/AGENTS.md 规矩 6）。延后 / 重启语义的完整版在旧树 test/job-queue-{defer,crash-wake}.test.mjs，
 * 换装时整体移植；这里钉的是搬入时切掉的那条反向引用：取钥匙改走 vault 门面 unlock.ensureJobUnlocked——
 *   · off 门面放行（useOffVaultPort），任务照常跑；
 *   · 要不到钥匙 → 延后十分钟、不判死；传给门面的签名与旧 lib/vault-jobs.mjs 一致：(userId, 'ingest', { jobId: type })；
 *   · 没有 user_id 的任务根本不去要。
 * 外加入队 / 执行 / 失败 / 延后重试 / 取消 / 清扫各一条。节奏全靠轮询（泵是异步的，固定 sleep 要么慢要么脆——旧树 09-12 的教训）。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 数据根与并发度要在 import job-queue 之前定下：store/data-dir 在 import 期解析数据根，JOBS_DIR / CONCURRENCY 随之定死
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-job-queue-'));
process.env.GEDO_DATA_DIR = DATA_DIR;
process.env.IMPORT_QUEUE_CONCURRENCY = '1';
const { useOffVaultPort, registerVaultPort, createOffVaultPort } = await import('../../contract/vault-port.mjs');
const { initJobQueue, registerJobHandler, enqueueJob, getJob, getQueuePosition, deferJob, cancelJobsBySource, sweepFinishedJobs } = await import('../../jobs/job-queue.mjs');
const { currentUserId } = await import('../../identity/request-user.mjs');

const JOBS_DIR = path.join(DATA_DIR, 'jobs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** 轮询到条件成立或超时。 */
async function until(fn, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (fn()) return true; await wait(20); }
  return false;
}
const onDisk = (id) => JSON.parse(fs.readFileSync(path.join(JOBS_DIR, `${id}.json`), 'utf8'));

await useOffVaultPort();
initJobQueue();
after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

test('入队 → 以任务主人身份执行 → done，并落盘', async () => {
  const seen = [];
  registerJobHandler('t_ok', async (job, ctx) => { seen.push({ who: currentUserId(), payload: job.payload, canceled: ctx.isCanceled() }); });
  const job = enqueueJob({ type: 't_ok', user_id: 'u_ok', source_id: 'src_1', payload: { n: 1 }, priority: 5 });
  assert.equal(job.state, 'queued');
  assert.ok(getQueuePosition(job.id) >= 1);
  assert.ok(await until(() => getJob(job.id)?.state === 'done'));
  assert.deepEqual(seen, [{ who: 'u_ok', payload: { n: 1 }, canceled: false }]);   // runAsUser：出站口认的是任务主人
  const done = getJob(job.id);
  assert.equal(done.attempts, 1);
  assert.ok(done.started_at && done.finished_at);
  assert.equal(getQueuePosition(job.id), null);
  assert.equal(onDisk(job.id).state, 'done');
});

test('handler 抛错 → failed 并记下原因；没登记 handler 的类型 → failed(no handler)，不空转', async () => {
  registerJobHandler('t_boom', async () => { throw new Error('boom'); });
  const bad = enqueueJob({ type: 't_boom', user_id: 'u_boom' });
  const orphan = enqueueJob({ type: 't_nobody', user_id: 'u_nobody' });
  assert.ok(await until(() => getJob(bad.id)?.state === 'failed' && getJob(orphan.id)?.state === 'failed'));
  assert.equal(getJob(bad.id).error, 'boom');
  assert.equal(getJob(orphan.id).error, 'no handler for t_nobody');
  assert.equal(onDisk(bad.id).state, 'failed');
});

test('失败重试走延后：handler 请求 deferJob → 回 queued 等 not_before → 到点自己醒再跑一次 → done', async () => {
  const runs = [];
  registerJobHandler('t_retry', async (job) => {
    runs.push(Date.now());
    if (runs.length === 1) deferJob(job.id, 800, 'test_rate_limited');   // 800ms：留足观察窗
  });
  const job = enqueueJob({ type: 't_retry', user_id: 'u_retry' });
  assert.ok(await until(() => runs.length === 1));
  assert.ok(await until(() => getJob(job.id)?.state === 'queued', 1500));   // 延后 ≠ done
  const mid = getJob(job.id);
  assert.ok(mid.not_before);
  assert.equal(mid.defer_reason, 'test_rate_limited');
  assert.equal(mid.deferred_count, 1);
  assert.equal(mid.finished_at, null);              // 延后没有「完成时刻」，否则 sweep 会误判它已终结
  assert.ok(getQueuePosition(job.id) >= 1);         // 延后中对用户仍是「排队中」
  assert.ok(await until(() => getJob(job.id)?.state === 'done', 5000));   // 没有别的触发源：锁的是叫醒定时器
  assert.equal(runs.length, 2);
  assert.ok(runs[1] - runs[0] >= 700, `两次间隔 ${runs[1] - runs[0]}ms`);
  assert.equal(deferJob('nope', 100), false);
});

test('钥匙经 vault 门面要：签名 (userId, "ingest", { jobId: type })；要不到 → 延后十分钟不判死；没有 user_id 的任务不去要', async () => {
  const calls = [];
  const off = await createOffVaultPort();
  registerVaultPort({ ...off, unlock: { ...off.unlock, ensureJobUnlocked: async (...a) => { calls.push(a); return { ok: false, acquired: false, code: 'breaker_open' }; } } }, { by: 'sovereignty' });
  try {
    let ran = 0;
    registerJobHandler('t_vault', async () => { ran += 1; });
    const locked = enqueueJob({ type: 't_vault', user_id: 'u_vault', source_id: 'src_vault' });
    const anon = enqueueJob({ type: 't_vault' });
    assert.ok(await until(() => getJob(anon.id)?.state === 'done'));
    assert.ok(await until(() => getJob(locked.id)?.state === 'queued' && getJob(locked.id)?.deferred_count === 1));
    assert.equal(ran, 1);                                                   // 只有没 user_id 的那条跑了
    assert.deepEqual(calls, [['u_vault', 'ingest', { jobId: 't_vault' }]]);  // 与旧 lib/vault-jobs.mjs 的签名一致
    const j = getJob(locked.id);
    assert.equal(j.defer_reason, 'vault:breaker_open');
    const inMs = Date.parse(j.not_before) - Date.now();
    assert.ok(inMs > 9 * 60_000 && inMs <= 10 * 60_000, `not_before 应在十分钟后，实际 ${inMs}ms`);
    assert.equal(j.started_at, null);
    // 收尾：按来源取消排队中的任务 → canceled；再取消没有可取消的 → false
    assert.equal(cancelJobsBySource('u_vault', 'src_vault'), true);
    assert.equal(getJob(locked.id).state, 'canceled');
    assert.equal(cancelJobsBySource('u_vault', 'src_vault'), false);
  } finally {
    await useOffVaultPort();
  }
});

test('sweepFinishedJobs 清掉已终结的任务文件（done / failed / canceled），内存镜像一起删', async () => {
  await wait(5);   // 让所有 finished_at 都严格早于 cutoff
  const before = fs.readdirSync(JOBS_DIR).length;
  const removed = sweepFinishedJobs(0);
  assert.equal(removed, 6, `t_ok · t_boom · t_nobody · t_retry · t_vault×2，实际 removed=${removed}`);
  assert.equal(fs.readdirSync(JOBS_DIR).length, before - removed);
  assert.equal(getJob('job_nope'), null);
});
