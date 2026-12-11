// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 定时任务绑定器：各模块的 jobs.mjs 交出 [{ name, schedule, run, timezone? }]，
 * 组合根收齐后交到这里按 schedule 的形状绑上。旧树里这些是 server.mjs 与 jobs/cron-triggers.mjs 里一条条手写的
 * recurring.register / setInterval / registerJobHandler / 开机 setTimeout；机制收到这里，内容留在各模块。
 *
 * schedule 的四种形状（合同见 ../contract/host.mjs 的 JOB_SCHEDULE_SHAPES）：
 *   'm h dom mon dow'                       cron 表达式 → 周期调度器（pg-boss 或 node-cron，见 ./recurring.mjs）；job.timezone 可选，缺省 SCHEDULER_TZ
 *   { everyMs }                             固定间隔 → 进程内定时器（unref）；上一轮没跑完时这一轮跳过，不叠着跑
 *   { queue: true }                         队列触发 → 登记成同名任务的处理器（jobs.enqueue(name, payload) 时调 run(job)）
 *   { atBoot: true, delayMs?, role? }       进程起来跑一次（可错峰）；只在本进程的角色是 'all' 或等于 role 时跑
 *
 * run 收到的参数：cron / 间隔 / 开机是 `{ trigger: 'cron' | 'interval' | 'boot', name }`；队列触发是队列交来的 job 原样。
 * **run 抛了只记日志**：一个任务的失败不该停掉定时器、也不该让别的任务不跑（与旧 recurring 同口径）。
 * ENABLE_SCHEDULER=false（测试）时 cron / 间隔 / 开机都不起，记成 disabled；队列处理器照登记（队列自己有开关）。
 * 同名绑两次同步抛（重名即炸）。
 */
import { schedulerEnabled, createRecurringScheduler } from './recurring.mjs';
import { jobScheduleKind } from '../contract/host.mjs';

export { jobScheduleKind };

export const JOB_BOUND_MODES = Object.freeze(['pgboss', 'node-cron', 'interval', 'queue', 'boot']);

const errOf = (e) => (e instanceof Error ? e : new Error(String(e)));

/**
 * @param {object} deps
 * @param {{ register(name, cron, runner, opts): Promise<{ mode: string }> } | null} deps.scheduler  周期调度器（createRecurringScheduler）；没有＝cron 任务绑不上
 * @param {(name: string, fn: Function) => void} [deps.registerHandler]  队列处理器登记（job-queue 的 registerJobHandler）
 * @param {object} [deps.env]        读 ENABLE_SCHEDULER
 * @param {string} [deps.role]       本进程的角色：'all'（缺省）| 分进程角色名
 * @param {object} [deps.log]        内核日志（warn / error / info(event, fields)）
 * @param {{ setInterval, clearInterval, setTimeout, clearTimeout }} [deps.timers]  测试注入
 */
export function createJobBinder({ scheduler = null, registerHandler = null, env = process.env, role = 'all', log = null, timers = globalThis } = {}) {
  const bound = new Map();     // name → { name, kind, mode, module?, detail? }
  const handles = [];          // 要在 stop() 里收的定时器
  const pending = [];
  const say = (level, event, fields) => { try { log?.[level]?.(event, fields); } catch { /* 日志不该拦任务 */ } };

  /** 跑一轮：抛了只记日志。回 run 的返回值或 undefined。 */
  async function runOnce(job, arg) {
    try { return await job.run(arg); }
    catch (e) { say('error', 'jobs.run_failed', { job: job.name, error: errOf(e) }); return undefined; }
  }

  function bindOne(job) {
    const name = job?.name;
    if (typeof name !== 'string' || !name) throw new Error('jobs.bind: job needs a name');
    if (typeof job.run !== 'function') throw new Error(`jobs.bind(${name}): run must be a function`);
    if (bound.has(name)) throw new Error(`jobs.bind(${name}): duplicate job name`);
    const kind = jobScheduleKind(job.schedule);
    if (!kind) throw new Error(`jobs.bind(${name}): unknown schedule shape ${JSON.stringify(job.schedule)}`);
    const entry = { name, kind, mode: 'pending', ...(job.module ? { module: job.module } : {}) };
    bound.set(name, entry);
    const enabled = schedulerEnabled(env);

    if (kind === 'queue') {
      if (typeof registerHandler !== 'function') { entry.mode = 'unbound'; entry.detail = 'no queue'; return entry; }
      registerHandler(name, (queued) => job.run(queued));   // 队列任务的失败要让队列知道（重试 / 记失败），不在这里吞
      entry.mode = 'queue';
      return entry;
    }
    if (!enabled) { entry.mode = 'disabled'; return entry; }

    if (kind === 'cron') {
      if (!scheduler) { entry.mode = 'unbound'; entry.detail = 'no scheduler'; return entry; }
      // 没写时区的 cron 一律按 SCHEDULER_TZ（旧树 server.mjs 登记周期任务时几乎都带 { timezone: SCHEDULER_TZ }；node-cron 不给就按进程时区）
      const tz = job.timezone || env.SCHEDULER_TZ || undefined;
      const p = Promise.resolve()
        .then(() => scheduler.register(name, job.schedule, () => runOnce(job, { trigger: 'cron', name }), tz ? { timezone: tz } : {}))
        .then((r) => { entry.mode = r?.mode || 'error'; if (typeof r?.stop === 'function') handles.push(() => r.stop()); })
        .catch((e) => { entry.mode = 'error'; entry.detail = String(e?.message || e); say('error', 'jobs.bind_failed', { job: name, error: errOf(e) }); });
      pending.push(p);
      return entry;
    }
    if (kind === 'interval') {
      let running = false;
      const t = timers.setInterval(async () => {
        if (running) return;   // 上一轮还没完：跳过这一轮
        running = true;
        try { await runOnce(job, { trigger: 'interval', name }); } finally { running = false; }
      }, Number(job.schedule.everyMs));
      t?.unref?.();
      handles.push(() => timers.clearInterval(t));
      entry.mode = 'interval';
      return entry;
    }
    // boot
    const want = job.schedule.role;
    if (role !== 'all' && want && want !== role) { entry.mode = 'disabled'; entry.detail = `role ${role}`; return entry; }
    if (role !== 'all' && !want) { entry.mode = 'disabled'; entry.detail = `role ${role}`; return entry; }
    const t = timers.setTimeout(() => { runOnce(job, { trigger: 'boot', name }); }, Math.max(0, Number(job.schedule.delayMs) || 0));
    t?.unref?.();
    handles.push(() => timers.clearTimeout(t));
    entry.mode = 'boot';
    return entry;
  }

  return {
    /** 绑一批。某一个形状不对 / 重名同步抛（编程错误）；之前已绑上的不回滚。回这一批的条目（cron 的 mode 要等 ready() 才定）。 */
    bind(list) {
      if (!Array.isArray(list)) throw new Error('jobs.bind: list must be an array');
      return list.map(bindOne);
    },
    /** 这个名字的任务真的会被触发（周期调度器收下了 / 定时器起了 / 队列处理器登记了 / 开机那一次排上了）。 */
    isBound: (name) => JOB_BOUND_MODES.includes(bound.get(name)?.mode),
    list: () => [...bound.values()].map((e) => ({ ...e })),
    /** 等 cron 的登记落定（测试与起动自检用；生产起动不必等）。 */
    ready: () => Promise.all(pending).then(() => undefined),
    /** 收掉本进程里的定时器（优雅停机、测试）。pg-boss 上的 schedule 是持久的，不在这里撤。 */
    stop() { for (const h of handles.splice(0)) { try { h(); } catch { /* 已经停了 */ } } },
  };
}

/**
 * 内核缺省的周期调度器：队列是 pg-boss 就上 pg-boss（多实例只跑一次），否则用 node-cron——**第一次登记 cron 时才 import**，
 * 不绑 cron 任务的进程（测试、只跑 API 的角色）不加载它。回 { register(name, cron, runner, { timezone? }) → Promise<{ mode, stop? }> }。
 */
export function createDefaultScheduler({ env = process.env, log = null, getBoss, getQueueMode }) {
  let nodeCron = null;
  const say = (event, e) => { try { log?.error?.(event, { error: errOf(e) }); } catch { /* 记不上也不拦 */ } };
  const recurring = createRecurringScheduler({
    registerNodeCron: (name, expr, runner, { timezone } = {}) => {
      const task = nodeCron.schedule(expr, () => { Promise.resolve().then(runner).catch((e) => say('jobs.cron_run_failed', e)); }, timezone ? { timezone } : {});
      return { stop: () => task.stop() };
    },
    getBoss, getQueueMode, env,
    log: { log: () => {}, error: (...a) => say('jobs.recurring_error', new Error(a.map(String).join(' '))) },
  });
  return {
    async register(name, expr, runner, opts = {}) {
      if (!nodeCron && getQueueMode() !== 'pgboss') nodeCron = (await import('node-cron')).default;
      return recurring.register(name, expr, runner, opts);
    },
    list: () => recurring.list(),
  };
}
