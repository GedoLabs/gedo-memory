// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 定时任务单轨门面（架构升级方案 v2 B3）。
 *
 * 一个 API，两条实现，按队列实际模式选路：
 *   · queue_mode === 'pgboss'（有 DATABASE_URL 且连上）→ pg-boss `schedule(name, cron, {}, { tz })` + `work(name, runner)`：
 *     多实例只跑一次、持久化、可在库里看 schedule 表；这是拆 worker（D7′）与多实例的前提。
 *   · 其它（memory / uninitialized，即本地开发与自托管 OSS）→ node-cron（agent/scheduler.mjs）：
 *     完整 cron 语义。**不能**把这些任务放到内存版 pg-boss 上——InMemoryBoss 把任何 cron 都当成
 *     「每 24h 一次」，周/季任务会被跑成日任务。
 *   · ENABLE_SCHEDULER=false（测试）→ 两条都不注册。
 *
 * 依赖全部注入，本模块不 import （边界 ratchet 不新增；组合根 server.mjs 负责把
 * registerJob / getBoss / getQueueMode 递进来）。
 *
 * 时区：node-cron 无 timezone 时用进程本地时区；pg-boss 无 tz 时用 UTC。容器里 TZ 缺省就是 UTC，
 * 两者一致；本地开发若机器不是 UTC，切到 pg-boss 前设 SCHEDULER_TZ。
 *
 * register() 从不 reject：注册失败只记日志并返回 { mode: 'error' }，与原先 try/catch 包住
 * registerScheduledJob 的行为等价（一个任务注册失败不能拖垮启动）。
 *
 * 内核注册表：机制在这里，内容在各块的 jobs.mjs——本文件零 import、不认识任何具体任务。
 * 同名重复 register 同步抛（重名即炸）：这是第 1 轮搬入唯一加的一条语义，其余与旧树一字不差。
 */

/** pg-boss 上周期任务的过期时长（秒）。pg-boss 上限是 24 小时以内；见 registerOnBoss 里的说明。 */
const RECURRING_EXPIRE_SECONDS = 4 * 60 * 60;

export function schedulerEnabled(env) {
  const flag = env.ENABLE_SCHEDULER;
  if (flag === undefined || flag === null || flag === '') return true;
  return !['false', '0', 'no', 'off'].includes(String(flag).toLowerCase());
}

export function createRecurringScheduler({ registerNodeCron, getBoss, getQueueMode, env = process.env, log = console }) {
  if (typeof registerNodeCron !== 'function' || typeof getBoss !== 'function' || typeof getQueueMode !== 'function') {
    throw new Error('[recurring] createRecurringScheduler needs registerNodeCron / getBoss / getQueueMode');
  }
  const registered = new Map(); // name → { mode, cron, timezone }
  const claimed = new Set();    // register() 一进来就占的名：registered 要等异步登记落地才有，挡不住连着两次同步调用
  const pending = [];
  // pg-boss 这条注册路径**整体串行化**。register() 是并发发出的（server.mjs 那 8 处都不 await），
  // 而 v10 的 createQueue 要建分区表 —— 并发 DDL 互相抢锁，抢输的抛错，随后 schedule() 就报
  // `Queue <name> not found`，任务静默地一次都不跑。2026-09-04 生产实测：8 个任务只有先到的
  // daily-plan 注册成功，另外 7 个（记忆整理三档 / 通知裁剪 / task-actions / 两个清道夫）自
  // pg-boss 上线起从未运行。注册只在启动时发生一次，串行的代价可以忽略。
  let pgChain = Promise.resolve();

  async function registerOnBoss(boss, name, cron, runner, timezone) {
    // v10：send/schedule 前队列须存在；createQueue 幂等，重复注册无害。
    try {
      await boss.createQueue?.(name);
    } catch (error) {
      // 「已存在」是预期的，其余一律说出来 —— 无条件吞掉它，正是上面那个缺陷能潜伏三天的原因。
      const msg = String(error?.message || error);
      if (!/already exists|duplicate key/i.test(msg)) {
        log.error(`[recurring] ${name} createQueue 失败（仍尝试 schedule）:`, msg);
      }
    }
    const tz = timezone || env.SCHEDULER_TZ || undefined;
    // 周期任务不重试、过期放到 4 小时（12-16）。pg-boss v10 缺省「15 分钟过期 + 重试 2 次」，而 worker 用
    // resolveWithinSeconds 给处理函数限时：超时只是不再等它，原来那份照跑，worker 转头领走重试——同一个
    // 任务三份并行。生产 memory-nightly 自 12-02 起每晚都这样跑三遍（archive 里每晚一条 failed、retry_count=2），
    // 每份走到对全体账号的同步循环就把主线程占住几分钟，12-14～12-16 每天 03:00Z 起后端整段无响应。
    // 周期任务错过了等下一轮，不需要队列替它重跑；进程中途挂了，这一轮也只会在 4 小时后记成 failed。
    const opts = { retryLimit: 0, expireInSeconds: RECURRING_EXPIRE_SECONDS, ...(tz ? { tz } : {}) };
    await boss.schedule(name, cron, {}, opts);
    await boss.work(name, async () => {
      const startedAt = Date.now();
      try {
        await runner();
        log.log(`[recurring] ${name} ok (${Date.now() - startedAt}ms, pg-boss)`);
      } catch (error) {
        // 与 node-cron 路径同样吞掉：任务自己的失败不该让 pg-boss 把它记成 failed 反复重试
        log.error(`[recurring] ${name} failed:`, error?.stack || error);
      }
    });
    registered.set(name, { mode: 'pgboss', cron, timezone: tz || 'UTC' });
    log.log(`[recurring] ${name} registered on pg-boss (${cron}${tz ? ` TZ=${tz}` : ''})`);
    return { mode: 'pgboss' };
  }

  async function doRegister(name, cron, runner, { timezone } = {}) {
    if (!schedulerEnabled(env)) {
      log.log(`[recurring] ${name} not started (ENABLE_SCHEDULER=false)`);
      registered.set(name, { mode: 'disabled', cron, timezone: timezone || null });
      return { mode: 'disabled' };
    }
    const boss = await getBoss();
    if (getQueueMode() === 'pgboss') {
      const run = pgChain.then(() => registerOnBoss(boss, name, cron, runner, timezone));
      // 链子不能被单个失败折断：后面的任务还要接着注册（失败本身由 register() 记日志）。
      pgChain = run.catch(() => {});
      return run;
    }
    const handle = registerNodeCron(name, cron, runner, { timezone });
    registered.set(name, { mode: 'node-cron', cron, timezone: timezone || null });
    return { mode: 'node-cron', stop: handle?.stop };
  }

  function register(name, cron, runner, options = {}) {
    if (typeof runner !== 'function') throw new Error(`[recurring] register(${name}): runner must be a function`);
    if (typeof cron !== 'string' || !cron.trim()) throw new Error(`[recurring] register(${name}): cron expression required`);
    // 注册表重名即炸：同名第二次登记在 node-cron 下会起第二个 timer 把任务
    // 跑两遍，在 pg-boss 下悄悄覆盖前一个的 schedule。与上面两条一样是编程错误：同步抛，不走 { mode: 'error' }。
    // ⟨11-03 第 1 轮搬入时加的唯一一条语义；旧树 jobs/recurring.mjs 没有它⟩
    if (claimed.has(name)) throw new Error(`[recurring] register(${name}): duplicate job name`);
    claimed.add(name);
    const p = doRegister(name, cron, runner, options).catch((error) => {
      log.error(`[recurring] ${name} registration failed:`, error?.message || error);
      registered.set(name, { mode: 'error', cron, timezone: options.timezone || null });
      return { mode: 'error' };
    });
    pending.push(p);
    return p;
  }

  /** 已登记任务清单（/healthz、测试用）。 */
  function list() {
    return Array.from(registered.entries()).map(([name, meta]) => ({ name, ...meta }));
  }

  /** 等全部登记结束（测试用；生产启动不等待，避免 PG 慢连拖住 listen）。 */
  function ready() { return Promise.all(pending); }

  return { register, list, ready };
}
