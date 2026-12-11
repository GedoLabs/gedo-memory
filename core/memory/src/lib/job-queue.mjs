// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：入队转给 host.kernel.jobs.enqueue(type, 任务行, opts)；内核队列门面今天只有 enqueue，所以取消 / 位次 / 延后按引擎自己入队的那些任务在引擎内存里记账（同一套状态机、优先级 + 等待老化排位），门面将来给了 cancel / defer 就顺手转过去。*/
/*
 * 旧树是单进程的文件队列（data/jobs/*.json + 进程内泵）。持久与调度现在归内核：引擎只把旧形状的任务行
 *（id、type、user_id、source_id、payload、priority、state、attempts、enqueued_at …）当 payload 交给内核，内核跑它的时候
 * 由组合根把 handler 包一层 runQueuedJob(payload, handler)——它维持这里的状态（running / done / failed / canceled / 延后回 queued），
 * 给 handler 旧树那个 ctx = { isCanceled }，所以引擎文件里的 deferJob(job.id, …) / cancelJobsBySource 都还认得这条任务。
 * 旧 runOne 跑 handler 之前的两步也在 runQueuedJob 里照做：先要钥匙（lib/vault-jobs.mjs → host.kernel.vault.unlock；
 * 要不到延后十分钟，不算失败），再以任务所属用户的身份跑（lib/request-user.mjs 的 runAsUser）。
 *
 * 延后（handler 里 deferJob、或内核提前把没到点的任务送来）：门面有 defer 就交给它；没有的话到点（not_before）才把任务行
 * 重新交给内核——不立刻交：内核今天的 enqueue 不认 delayMs，立刻交会被立刻送回来，空转到 not_before（限速窗口可以是一小时）。
 * 这个叫醒定时器只在内存里（与旧树 scheduleWake 同）；进程在这期间重启，来源停在「排队中」而任务不在，
 * 由启动对账 recoverStrandedSources(users, { getJob, enqueueJob }) 重新排。
 *
 * 状态按宿主分开（WeakMap<host, …>）：一个宿主一个引擎实例，测试换宿主就是一张新表。进程重启后这张表是空的：
 * 位次回 null（路由显示「排队中」不带位次），getJob 先问内核门面的 get（有的话），runQueuedJob 拿到 payload 时把任务认领回来。
 * 终结超过一天的任务行在入队时顺手清掉（旧树 janitor 的 sweepFinishedJobs，同一个缺省 24 小时）。
 * 旧树的崩溃熔断（同一任务带崩进程三次判 failed、onFail 回调）要能跨重启数次数，归内核的持久队列，不在这里。
 *
 * 除了引擎要的四个（enqueueJob / cancelJobsBySource / getQueuePosition / deferJob），多给两个给组合根：
 *   runQueuedJob(job, handler)  内核跑任务时调；返回 { state, not_before, error }
 *   getJob(id)                  旧树同名（server.mjs 启动对账 recoverStrandedSources 要它）
 */
import { randomUUID } from 'node:crypto';
import { host, kernel } from '../_host/binding.mjs';
import { ensureJobUnlocked } from './vault-jobs.mjs';
import { runAsUser } from './request-user.mjs';

const AGING_PER_MINUTE = 0.5; // 每等待 1 分钟 +0.5 优先级（free 追平 pro 需 20 分钟）
/** 拿不到钥匙时延后多久再来（旧 runOne 同值）。 */
const VAULT_RETRY_MS = 10 * 60 * 1000;
/** 终结的任务行留多久（旧 sweepFinishedJobs 缺省）。 */
const FINISHED_TTL_MS = 24 * 60 * 60 * 1000;
/** 清理最多多久扫一次（入队时顺手）。 */
const SWEEP_EVERY_MS = 60 * 1000;

/** host → { jobs: Map<id, job>, cancelFlags: Set<id>, deferFlags: Set<id>, wakes: Map<id, Timeout>, lastSweep: number } */
const states = new WeakMap();

function state() {
  const h = host('lib/job-queue');
  let s = states.get(h);
  if (!s) { s = { jobs: new Map(), cancelFlags: new Set(), deferFlags: new Set(), wakes: new Map(), lastSweep: 0 }; states.set(h, s); }
  return s;
}

function facade() {
  const j = kernel()?.jobs;
  if (!j || typeof j.enqueue !== 'function') throw new Error('[job-queue] host.kernel.jobs.enqueue is not provided');
  return j;
}

const nowIso = () => new Date().toISOString();
const isFinished = (j) => j.state === 'done' || j.state === 'failed' || j.state === 'canceled';

/** 内核门面可选方法（cancel / defer / get）：有就调，没有就当这件事只在引擎这边记账。永不因为它们抛。 */
function tryFacade(method, ...args) {
  try {
    const j = kernel()?.jobs;
    if (j && typeof j[method] === 'function') return { called: true, value: j[method](...args) };
  } catch (e) { console.warn(`[job-queue] kernel jobs.${method} failed:`, e?.message || e); return { called: true, value: undefined }; }
  return { called: false, value: undefined };
}

/** 内核队列里的任务名：记忆的任务一律带模块前缀（memory.source_ingest），与 jobs.mjs 登记的 { queue: true } 任务同名。任务行上的 type 照旧。 */
export const queueName = (type) => `memory.${type}`;

/** 把任务行交给内核队列；内核回执的 id 记在 kernel_job_id 上（同步异步都收）。jobs 缺省取当前宿主的门面。 */
function handOff(job, extra = {}, jobs = facade()) {
  const opts = { priority: job.priority, user_id: job.user_id, source_id: job.source_id, job_id: job.id, ...extra };
  let ref;
  try { ref = jobs.enqueue(queueName(job.type), { ...job }, opts); } catch (e) {
    console.error('[job-queue] enqueue to kernel failed:', e?.message || e);
    throw e;
  }
  const take = (r) => { if (r && typeof r === 'object' && r.id != null) job.kernel_job_id = String(r.id); };
  if (ref && typeof ref.then === 'function') {
    ref.then(take, (e) => console.error('[job-queue] enqueue to kernel failed:', e?.message || e));
  } else take(ref);
}

function clearWake(s, jobId) {
  const t = s.wakes.get(jobId);
  if (t) { clearTimeout(t); s.wakes.delete(jobId); }
}

/** 终结超过 FINISHED_TTL_MS 的任务行从内存表里清掉（旧 sweepFinishedJobs）；最多一分钟扫一次。 */
function sweepFinished(s, now = Date.now()) {
  if (now - s.lastSweep < SWEEP_EVERY_MS) return;
  s.lastSweep = now;
  const cutoff = now - FINISHED_TTL_MS;
  for (const [id, j] of s.jobs) {
    if (isFinished(j) && new Date(j.finished_at || j.enqueued_at).getTime() < cutoff) s.jobs.delete(id);
  }
}

/**
 * @param {{ type: string, user_id: string, source_id?: string, priority?: number, payload?: object }} spec
 */
export function enqueueJob(spec) {
  const s = state();
  sweepFinished(s);
  const job = {
    id: `job_${randomUUID()}`,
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
  s.jobs.set(job.id, job);
  try { handOff(job); } catch (e) { s.jobs.delete(job.id); throw e; }
  return job;
}

function effectivePriority(job) {
  const waitedMin = (Date.now() - new Date(job.enqueued_at).getTime()) / 60_000;
  return job.priority + Math.max(0, waitedMin) * AGING_PER_MINUTE;
}

/** 含延后在内的全部排队任务（位次展示用——延后的任务对用户仍是"排队中"）。 */
function allQueuedJobs(s) {
  return [...s.jobs.values()].filter((j) => j.state === 'queued');
}

/**
 * 把正在跑的任务放回队列并延后 delayMs 再取。handler 调用后应立即返回
 * （不要抛错——那会被记成 failed）。
 */
export function deferJob(jobId, delayMs, reason = null) {
  const s = state();
  const job = s.jobs.get(jobId);
  if (!job) return false;
  // 没有这个标记，runQueuedJob 的收尾会把它标成 done，延后当场失效。只给正在跑的任务打（旧树的调用方都在 handler 里）：
  // 排队中的任务打上它，下回真跑完会被误放回队列
  if (job.state === 'running') s.deferFlags.add(jobId);
  job.not_before = new Date(Date.now() + Math.max(0, delayMs)).toISOString();
  job.defer_reason = reason;
  job.deferred_count = (job.deferred_count || 0) + 1;
  // 不在跑的任务（排队中被延后）：门面有 defer 就告诉内核；没有的话 runQueuedJob 到时会看 not_before 再推迟一次
  if (job.state !== 'running' && job.kernel_job_id) tryFacade('defer', job.kernel_job_id, Math.max(0, delayMs), reason);
  return true;
}

/** 1-based 排队位次（含正在跑的算第 0 位之前，即 queued 中的序）；非排队状态返回 null。 */
export function getQueuePosition(jobId) {
  const s = state();
  const job = s.jobs.get(jobId);
  if (!job || job.state !== 'queued') return null;
  const sorted = allQueuedJobs(s).sort((a, b) => effectivePriority(b) - effectivePriority(a)
    || new Date(a.enqueued_at) - new Date(b.enqueued_at));
  return sorted.findIndex((j) => j.id === jobId) + 1;
}

function cancelJob(s, jobId) {
  const job = s.jobs.get(jobId);
  if (!job) return false;
  if (job.state === 'queued') {
    job.state = 'canceled';
    job.finished_at = nowIso();
    clearWake(s, jobId);
    if (job.kernel_job_id) tryFacade('cancel', job.kernel_job_id);
    return true;
  }
  if (job.state === 'running') {
    s.cancelFlags.add(jobId); // handler 在块间检查后自行收尾
    return true;
  }
  return false;
}

export function cancelJobsBySource(userId, sourceId) {
  const s = state();
  let hit = false;
  for (const job of s.jobs.values()) {
    if (job.user_id === userId && job.source_id === sourceId
      && (job.state === 'queued' || job.state === 'running')) {
      hit = cancelJob(s, job.id) || hit;
    }
  }
  return hit;
}

/** 旧树同名：引擎记着的任务行；记不着（进程重启过）再问内核门面的 get（有的话，取它 payload 里的任务行）。 */
export function getJob(id) {
  const s = state();
  const local = s.jobs.get(id);
  if (local) return local;
  const { value } = tryFacade('get', id);
  if (value && typeof value === 'object' && typeof value.then !== 'function') {
    const row = value.payload && typeof value.payload === 'object' ? value.payload : value;
    return row?.id === id ? { ...row, ...(value.state ? { state: value.state } : {}) } : null;
  }
  return null;
}

/**
 * 内核跑到这条任务时由组合根调（相当于旧 runOne 的状态机那一半）：
 *   registerKernelHandler('source_ingest', (kjob) => runQueuedJob(kjob.payload, runSourceIngest))
 * 已取消 / 已终结的不跑；not_before 没到的再推迟（门面有 defer 交给它，没有就到点再交给内核）；
 * 先要钥匙（要不到延后十分钟），再以任务所属用户的身份跑 handler；handler 里 deferJob 了就回 queued。
 * handler 抛错记 failed、不往外抛（与旧 runOne 同：错误已落在任务行上，来源由 handler 自己标失败）。
 * @returns {Promise<{ state: 'done'|'failed'|'canceled'|'queued', not_before: string|null, error: string|null }>}
 */
export async function runQueuedJob(jobRow, handler) {
  const s = state();
  if (!jobRow?.id) throw new Error('[job-queue] runQueuedJob: job row without id');
  let job = s.jobs.get(jobRow.id);
  if (!job) { job = { ...jobRow }; s.jobs.set(job.id, job); }   // 重启后认领
  const out = () => ({ state: job.state, not_before: job.state === 'queued' ? job.not_before || null : null, error: job.error || null });
  // running：同一条任务被内核重复送来、上一趟还没收尾——不并发跑第二趟
  if (job.state === 'running' || isFinished(job)) return out();
  clearWake(s, job.id);
  if (job.not_before && Date.parse(job.not_before) > Date.now()) {
    requeueLater(s, job);
    return out();
  }
  if (typeof handler !== 'function') {
    job.state = 'failed';
    job.error = `no handler for ${job.type}`;
    job.finished_at = nowIso();
    return out();
  }
  job.state = 'running';
  job.attempts = (job.attempts || 0) + 1;
  job.started_at = nowIso();
  const ctx = { isCanceled: () => s.cancelFlags.has(job.id) };
  try {
    // 旧 runOne：导入 / 归集要读写这个人的档案层与情节层，先要钥匙。要不到不算失败，延后十分钟再来；
    // 延后走与 handler 自己 deferJob 同一条路（收尾按 deferFlags 回队列），不抛——抛了会被记成 failed。vault 关着时零成本。
    const v = job.user_id ? await ensureJobUnlocked(job.user_id, 'ingest', { jobId: job.type }) : { ok: true };
    if (v.ok) await runAsUser(job.user_id || null, () => handler(job, ctx));
    else deferJob(job.id, VAULT_RETRY_MS, `vault:${v.code || 'locked'}`);
    job.state = s.cancelFlags.has(job.id) ? 'canceled'
      : s.deferFlags.has(job.id) ? 'queued'   // handler 请求延后 → 回队列等 not_before
      : 'done';
  } catch (e) {
    job.state = s.cancelFlags.has(job.id) ? 'canceled' : 'failed';
    job.error = e?.message || String(e);
    if (job.state === 'failed') console.error(`[job-queue] ${job.type} ${job.id} failed:`, job.error);
  } finally {
    const deferred = s.deferFlags.has(job.id) && job.state === 'queued';
    s.cancelFlags.delete(job.id);
    s.deferFlags.delete(job.id);
    // 延后的任务没有"完成时刻"；留着旧值会让清理误判它已终结
    if (deferred) { job.started_at = null; job.finished_at = null; requeueLater(s, job); }
    else job.finished_at = nowIso();
  }
  return out();
}

/**
 * 延后中的任务交回内核：门面有 defer 用它；没有就到 not_before 那一刻再把任务行交给内核（任务行的 id 不变），
 * opts 照样带 not_before / delayMs 给认得它们的内核。一条任务只挂一个叫醒；到点时任务已不在排队（取消了、换了宿主）就不交。
 */
function requeueLater(s, job) {
  job.state = 'queued';
  const remaining = () => Math.max(0, (Date.parse(job.not_before || '') || 0) - Date.now());
  const delayMs = remaining();
  if (job.kernel_job_id && tryFacade('defer', job.kernel_job_id, delayMs, job.defer_reason ?? null).called) return;
  let jobs;
  try { jobs = facade(); } catch (e) { console.error('[job-queue] requeue:', e?.message || e); return; }
  const hand = () => {
    s.wakes.delete(job.id);
    if (job.state !== 'queued' || s.jobs.get(job.id) !== job) return;
    try { handOff(job, { not_before: job.not_before || null, delayMs: remaining() }, jobs); } catch { /* handOff 已记日志；任务行仍是 queued，启动对账会再排 */ }
  };
  clearWake(s, job.id);
  if (delayMs <= 0) { hand(); return; }
  const timer = setTimeout(hand, delayMs + 50);
  timer.unref?.();
  s.wakes.set(job.id, timer);
}
