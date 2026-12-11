// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 轻量文件持久化任务队列（导入管线专用，单进程）。
 *
 * 设计取舍（方案已定）：不引入 Redis/Postgres——每个任务一个 JSON 文件落
 * data/jobs/，重启扫描恢复（running → 重新排队，管线阶段幂等：candidates 经
 * captures 去重，重跑不重复）。全局并发默认 1（保护本机 Ollama），会员按
 * tier 权重插队 + 等待时间老化防饿死。
 *
 * 用法：
 *   registerJobHandler('source_ingest', async (job, ctx) => {...});
 *   initJobQueue();                          // server 启动时调一次
 *   enqueueJob({ type, user_id, source_id, priority });
 *   getQueuePosition(jobId) / cancelJob / cancelJobsBySource
 *
 * handler ctx: { isCanceled(): boolean } —— 长任务应在块间检查，及时退出。
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store/fs-atomic.mjs';
import { randomId, nowIso } from '../identity/crypto.mjs';
import { dataPath } from '../store/data-dir.mjs';
import { runAsUser } from '../identity/request-user.mjs';
// 钥匙走 vault 门面（§2.2 第⑤类）：密封机制在 sovereignty，内核只认 contract/vault-port.mjs 的四组函数名。
// 只在调用时取 vaultPort()，绝不在 import 期取——实现要到组合根起动时才登记（VAULT_MODE=off 与测试用 useOffVaultPort）。
import { vaultPort } from '../contract/vault-port.mjs';

const JOBS_DIR = dataPath('jobs');
const CONCURRENCY = Math.max(1, Number(process.env.IMPORT_QUEUE_CONCURRENCY || 1));
const AGING_PER_MINUTE = 0.5; // 每等待 1 分钟 +0.5 优先级（free 追平 pro 需 20 分钟）
/** 同一任务带崩进程几次就判 failed（毒任务熔断）。 */
const MAX_CRASHES = 3;

/** @type {Map<string, any>} 内存镜像（文件是持久层，内存是工作集） */
const jobs = new Map();
/** @type {Map<string, Function>} */
const handlers = new Map();
/** @type {Map<string, Function>} 任务在 handler 之外被判失败时的回调（目前只有崩溃熔断）。 */
const failureHooks = new Map();
const cancelFlags = new Set();
/** 本轮 handler 请求了延后的任务 id —— runOne 的收尾据此把状态放回 queued 而非 done。 */
const deferFlags = new Set();
let running = 0;
let initialized = false;
/** 下一次叫醒泵的定时器（只留一个：最早到期的那个延后任务）。 */
let wakeTimer = null;
let wakeAt = Infinity;

function jobPath(id) {
  return path.join(JOBS_DIR, `${id}.json`);
}

function persist(job) {
  try {
    // 目录按需建：`initJobQueue()` 在 server 启动时建它，但**入队不一定发生在
    // 那之后** —— 测试、脚本、以及任何在队列泵起来之前就排任务的路径都会落进
    // 这里。原来的表现是每次入队打一行 ENOENT，然后这条任务**没有持久层**：
    // 进程一重启就没了，而调用方以为它排上了。
    fs.mkdirSync(JOBS_DIR, { recursive: true });
    writeJsonAtomic(jobPath(job.id), job);
  } catch (e) {
    console.error('[job-queue] persist failed:', e?.message);
  }
}

/**
 * @param {string} type
 * @param {Function} fn  (job, ctx) => Promise
 * @param {{ onFail?: (job: object, reason: string) => void }} [opts]
 *   onFail：任务**不经 handler** 就被判失败时调用（崩溃熔断）。handler 自己抛的错
 *   由 handler 自己收尾，不走这里——否则同一个失败会被记两遍。
 */
export function registerJobHandler(type, fn, opts = {}) {
  handlers.set(type, fn);
  if (typeof opts.onFail === 'function') failureHooks.set(type, opts.onFail);
  else failureHooks.delete(type);
}

function notifyFailure(job, reason) {
  const hook = failureHooks.get(job.type);
  if (!hook) return;
  try { hook(job, reason); } catch (e) { console.error(`[job-queue] onFail hook for ${job.type} threw:`, e?.message); }
}

/** 启动：建目录、加载存量任务、把中断的 running 拉回队列，然后开泵。 */
export function initJobQueue() {
  if (initialized) return;
  initialized = true;
  fs.mkdirSync(JOBS_DIR, { recursive: true });
  const crashed = [];
  for (const name of fs.readdirSync(JOBS_DIR)) {
    if (!name.endsWith('.json')) continue;
    try {
      const job = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, name), 'utf8'));
      if (job.state === 'running') { // 进程中断的遗留任务 → 重新排队
        // 毒任务熔断（P0-A5，架构文档 H17）：普通抛错在 runOne 的 catch 里走终态，
        // 走到这里说明任务以「进程死亡」告终。同一任务三次带崩进程即判 failed，
        // 否则 restart:unless-stopped + 无上限重排 = 无人值守的崩溃循环。
        //
        // ⟨09-30 I0⟩ 数的是**崩溃次数**，不是运行次数。原来用 `attempts`，而分批
        // 提取的任务每个限速窗口都会被延后再跑一次——跑过三个窗口的任务，进程随便
        // 重启一次就被当成毒任务判死。
        job.crashes = (job.crashes || 0) + 1;
        if (job.crashes >= MAX_CRASHES) {
          job.state = 'failed';
          job.error = 'crash_loop_suspect';
          job.finished_at = nowIso();
          crashed.push(job);
        } else {
          job.state = 'queued';
        }
        persist(job);
      }
      jobs.set(job.id, job);
    } catch { /* 坏文件跳过 */ }
  }
  // 熔断判死的任务，它背后的业务对象（来源）还停在「处理中」——不告诉它，用户那边
  // 就是一个永远在转的进度条，而且重试按钮也不会出现（重试只认失败态）。
  for (const job of crashed) notifyFailure(job, 'crash_loop_suspect');
  setTimeout(pump, 50);
}

/**
 * @param {{ type: string, user_id: string, source_id?: string, priority?: number, payload?: object }} spec
 */
export function enqueueJob(spec) {
  const job = {
    id: `job_${randomId()}`,
    type: spec.type,
    user_id: spec.user_id,
    source_id: spec.source_id || null,
    payload: spec.payload || {},
    priority: Number(spec.priority || 0),
    state: 'queued',
    attempts: 0,
    error: null,
    enqueued_at: nowIso(),
    started_at: null,
    finished_at: null,
  };
  jobs.set(job.id, job);
  persist(job);
  setTimeout(pump, 10);
  return job;
}

export function getJob(id) {
  return jobs.get(id) || null;
}

function effectivePriority(job) {
  const waitedMin = (Date.now() - new Date(job.enqueued_at).getTime()) / 60_000;
  return job.priority + Math.max(0, waitedMin) * AGING_PER_MINUTE;
}

/**
 * 可取的排队任务：排除**延后中**的（not_before 未到）。
 *
 * 延后是 T1 摄取限速的落地形态——超速率窗口的任务回队列等下一个窗口，而不是
 * 失败或让用户付费（「限速 ≠ 限量」）。not_before 过期即自然重新可取。
 */
function queuedJobs(now = Date.now()) {
  return [...jobs.values()].filter((j) => j.state === 'queued'
    && !(j.not_before && Date.parse(j.not_before) > now));
}

/** 含延后在内的全部排队任务（位次展示用——延后的任务对用户仍是"排队中"）。 */
function allQueuedJobs() {
  return [...jobs.values()].filter((j) => j.state === 'queued');
}

/**
 * 把正在跑的任务放回队列并延后 delayMs 再取。handler 调用后应立即返回
 * （不要抛错——那会被记成 failed）。
 */
export function deferJob(jobId, delayMs, reason = null) {
  const job = jobs.get(jobId);
  if (!job) return false;
  deferFlags.add(jobId);   // 没有这个标记，runOne 的收尾会把它标成 done，延后当场失效
  job.not_before = new Date(Date.now() + Math.max(0, delayMs)).toISOString();
  job.defer_reason = reason;
  job.deferred_count = (job.deferred_count || 0) + 1;
  persist(job);
  // 到点叫醒泵：没有这个定时器，队列空闲时不会有人再来看它
  scheduleWake(Date.parse(job.not_before));
  return true;
}

/**
 * 在 `at` 时刻叫醒泵。只保留最早的一个定时器。
 *
 * 延后任务的叫醒以前只挂在 deferJob 的一次性定时器上，而定时器活在内存里——进程
 * 一重启，队列里那些「一小时后再跑」的任务就没人叫了，要等到下一个不相干的任务入队
 * 才会被捎带上。pump 每次空转时按剩余延后任务重挂，重启后 initJobQueue 的第一次
 * pump 也会挂上。
 */
function scheduleWake(at) {
  if (!Number.isFinite(at) || at >= wakeAt) return;
  if (wakeTimer) clearTimeout(wakeTimer);
  wakeAt = at;
  wakeTimer = setTimeout(() => {
    wakeTimer = null;
    wakeAt = Infinity;
    pump();
  }, Math.max(0, at - Date.now()) + 50);
  wakeTimer.unref?.();
}

/** 1-based 排队位次（含正在跑的算第 0 位之前，即 queued 中的序）；非排队状态返回 null。 */
export function getQueuePosition(jobId) {
  const job = jobs.get(jobId);
  if (!job || job.state !== 'queued') return null;
  const sorted = allQueuedJobs().sort((a, b) => effectivePriority(b) - effectivePriority(a)
    || new Date(a.enqueued_at) - new Date(b.enqueued_at));
  return sorted.findIndex((j) => j.id === jobId) + 1;
}

export function cancelJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return false;
  if (job.state === 'queued') {
    job.state = 'canceled';
    job.finished_at = nowIso();
    persist(job);
    return true;
  }
  if (job.state === 'running') {
    cancelFlags.add(jobId); // handler 在块间检查后自行收尾
    return true;
  }
  return false;
}

export function cancelJobsBySource(userId, sourceId) {
  let hit = false;
  for (const job of jobs.values()) {
    if (job.user_id === userId && job.source_id === sourceId
      && (job.state === 'queued' || job.state === 'running')) {
      hit = cancelJob(job.id) || hit;
    }
  }
  return hit;
}

/** 供 janitor 清理：已终结且超过 maxAgeMs 的任务文件。 */
export function sweepFinishedJobs(maxAgeMs = 24 * 60 * 60 * 1000) {
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const job of [...jobs.values()]) {
    const done = job.state === 'done' || job.state === 'failed' || job.state === 'canceled';
    if (done && new Date(job.finished_at || job.enqueued_at).getTime() < cutoff) {
      jobs.delete(job.id);
      try { fs.unlinkSync(jobPath(job.id)); removed += 1; } catch { /* 已无文件 */ }
    }
  }
  return removed;
}

async function runOne(job) {
  const handler = handlers.get(job.type);
  if (!handler) { // handler 未注册（比如功能下线）→ 失败落盘，不空转
    job.state = 'failed';
    job.error = `no handler for ${job.type}`;
    job.finished_at = nowIso();
    persist(job);
    return;
  }
  job.state = 'running';
  job.attempts += 1;
  job.started_at = nowIso();
  persist(job);
  const ctx = { isCanceled: () => cancelFlags.has(job.id) };
  try {
    // ⟨09-30 I0-9⟩ 以任务所属用户的身份跑。出站口（模型、转写、合成）靠请求级上下文
    // 认人来执行「拒绝第三方 AI 共享」（lib/ai-consent.mjs）；而泵是被**入队那个请求**
    // 的定时器叫起来的，不包这一层，整条任务链认的都是第一个入队的人——拒绝过的人
    // 的导入照样被送去提取，别人的任务反而因为他的拒绝而失败。
    // 导入 / 归集要读写这个人的档案层与情节层：先要钥匙（门面 unlock.ensureJobUnlocked；实现在 sovereignty 的 keys/jobs.mjs，
    // 旧树 lib/vault-jobs.mjs）。要不到不算失败，延后十分钟再来——broker 熔断或短暂不可达时，任务不该被判死。vault 关着时零成本
    // （off 门面直接回 { ok: true, acquired: false }）。门面没登记会抛，落进下面的 catch 记成 failed：那是组合根漏了登记，该响。
    // 延后走与 handler 自己 deferJob 同一条路（收尾按 deferFlags 回队列），不抛——抛了会被记成 failed。
    const v = job.user_id ? await vaultPort().unlock.ensureJobUnlocked(job.user_id, 'ingest', { jobId: job.type }) : { ok: true };
    if (v.ok) await runAsUser(job.user_id || null, () => handler(job, ctx));
    else deferJob(job.id, 10 * 60 * 1000, `vault:${v.code || 'locked'}`);
    job.state = cancelFlags.has(job.id) ? 'canceled'
      : deferFlags.has(job.id) ? 'queued'   // handler 请求延后 → 回队列等 not_before
      : 'done';
  } catch (e) {
    job.state = cancelFlags.has(job.id) ? 'canceled' : 'failed';
    job.error = e?.message || String(e);
    if (job.state === 'failed') console.error(`[job-queue] ${job.type} ${job.id} failed:`, job.error);
  } finally {
    const deferred = deferFlags.has(job.id) && job.state === 'queued';
    cancelFlags.delete(job.id);
    deferFlags.delete(job.id);
    // 延后的任务没有"完成时刻"；留着旧值会让 sweepFinishedJobs 误判它已终结
    if (deferred) { job.started_at = null; job.finished_at = null; }
    else job.finished_at = nowIso();
    persist(job);
  }
}

function pump() {
  if (!initialized) return;
  while (running < CONCURRENCY) {
    const next = queuedJobs().sort((a, b) => effectivePriority(b) - effectivePriority(a)
      || new Date(a.enqueued_at) - new Date(b.enqueued_at))[0];
    if (!next) {
      // 没有能跑的，但可能有延后中的：按最早到期的那个挂一个叫醒
      const nextAt = Math.min(...allQueuedJobs().map((j) => Date.parse(j.not_before || '') || Infinity));
      scheduleWake(nextAt);
      return;
    }
    running += 1;
    void runOne(next).finally(() => {
      running -= 1;
      setTimeout(pump, 10);
    });
  }
}
