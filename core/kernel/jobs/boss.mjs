// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * pg-boss 队列封装 (P2-A)
 *
 * 两种运行模式：
 *   - 有 DATABASE_URL → 使用真实 pg-boss（生产/staging）
 *   - 无 DATABASE_URL → 降级为内存队列（本地开发/测试）
 *
 * 导出统一 API：
 *   getBoss()               — 获取初始化好的实例
 *   scheduleRecurring()     — 注册 cron 触发的循环任务
 *   sendOnce()              — 发送单次任务
 *   work()                  — 注册 worker 处理函数
 */

let _boss = null;      // 起好的实例；getQueueMode() 同步读它
let _init = null;      // 初始化的 single-flight：第一个 getBoss() 起的那一次，之后（含并发到的）都等它
let _inMemory = null;  // 进程内唯一的内存队列；无 DATABASE_URL 与真 pg-boss 起不来两条路共用

// ─── 内存降级实现 ───────────────────────────────────────────────────────────

// pg-boss 的 startAfter 支持 number(秒)/Date/ISO 字符串三种形状，这里统一换算毫秒。
function startAfterToMs(startAfter) {
  if (startAfter == null) return 0;
  if (typeof startAfter === 'number') return startAfter * 1000;
  const at = new Date(startAfter).getTime();
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

class InMemoryBoss {
  constructor() {
    this._workers   = new Map();   // jobName → handler
    this._schedules = new Map();   // jobName → { cron, timer }
    this._queue     = [];
    console.log('[pgboss] DATABASE_URL not set — using in-memory queue (dev mode)');
  }

  async start() { return this; }
  async stop()  {}

  async schedule(name, cron, data = {}) {
    // Parse minimal cron: handle "0 H * * *" pattern → fire once per day
    const existing = this._schedules.get(name);
    if (existing) clearInterval(existing.timer);
    // In dev, fire after 5 s delay so server starts before first tick
    const timer = setInterval(async () => {
      await this._dispatch(name, data);
    }, 24 * 60 * 60 * 1000); // once/day in dev
    this._schedules.set(name, { cron, timer });
    console.log(`[pgboss:mem] scheduled "${name}" (${cron})`);
  }

  async work(name, handler) {
    this._workers.set(name, handler);
    console.log(`[pgboss:mem] worker registered for "${name}"`);
  }

  async send(name, data = {}, opts = {}) {
    // 尊重 startAfter（秒 | Date | ISO 字符串），供推送 receipts +15min 复查等
    // 延时任务。进程重启丢失可接受（PUSH plan §6.3）；unref 不阻塞退出。
    const delayMs = startAfterToMs(opts.startAfter);
    if (delayMs > 0) {
      const timer = setTimeout(() => { this._dispatch(name, data); }, delayMs);
      timer.unref?.();
      return;
    }
    await this._dispatch(name, data);
  }

  // v10 真 pg-boss send 前必须 createQueue；内存实现无队列概念，给个 no-op 对齐接口。
  async createQueue() {}

  async _dispatch(name, data) {
    const handler = this._workers.get(name);
    if (!handler) return;
    try {
      await handler({ name, data, id: `mem-${Date.now()}` });
    } catch (err) {
      console.error(`[pgboss:mem] job "${name}" failed:`, err?.message);
    }
  }

  async getSchedules() {
    return Array.from(this._schedules.entries()).map(([name, m]) => ({ name, cron: m.cron }));
  }
}

// ─── 真实 pg-boss ───────────────────────────────────────────────────────────

async function createRealBoss(connectionString, extra = {}) {
  // Dynamic import so the module loads fine even without pg-boss installed
  const { default: PgBoss } = await import('pg-boss');
  const boss = new PgBoss({
    connectionString,
    retentionDays: 7,
    archiveCompletedAfterSeconds: 3600,
    deleteAfterDays: 14,
    ...extra,
  });
  boss.on('error', err => console.error('[pgboss] error', err?.message));
  await boss.start();
  console.log('[pgboss] started (real pg-boss)');
  return boss;
}

// ─── 初始化 ─────────────────────────────────────────────────────────────────

// 进程内只此一个。InMemoryBoss._dispatch 找不到 handler 时静默返回，所以 worker 登记在哪个实例、
// 任务就得发到哪个实例 —— 分到两个实例上，活儿就丢了，一行日志都没有。
async function sharedInMemoryBoss() {
  if (!_inMemory) {
    _inMemory = new InMemoryBoss();
    await _inMemory.start();
  }
  return _inMemory;
}

// 一次完整的初始化。只经 getBoss() 的 single-flight 调用，别处不要直接调。
async function startBoss() {
  const db = process.env.DATABASE_URL;
  if (db) {
    try {
      return await createRealBoss(db);
    } catch (err) {
      console.warn('[pgboss] real pg-boss failed, falling back to in-memory:', err?.message);
    }
  }
  return sharedInMemoryBoss();
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * 当前队列实际运行模式（backend /healthz 暴露用）：
 *   'pgboss'        — 真 pg-boss（cron/重试/持久化语义完整）
 *   'memory'        — 降级内存队列（cron 表达式被忽略、重启即丢，见 InMemoryBoss）
 *   'uninitialized' — 尚未有人调用 getBoss()，或第一次初始化还没起完
 * 只读不触发初始化——健康检查必须廉价且无副作用。
 */
export function getQueueMode() {
  if (!_boss) return 'uninitialized';
  return _boss instanceof InMemoryBoss ? 'memory' : 'pgboss';
}

/**
 * Returns the initialized boss instance (singleton).
 *
 * 初始化是 single-flight 的：记的是「正在起的那一次」，不只是「起好的实例」。backend 启动时
 * `recurring.register()` 十来处、`registerPushWorkers()`、`registerCronTriggers()` 彼此不 await，
 * 全赶在第一次初始化起完之前到这儿 —— 只记实例的话，先到的还在 `await import('pg-boss')` /
 * `await boss.start()`，后到的看到的都是「还没有」、各起一个：N 个调用者 N 套连接池与维护 /
 * 轮询定时器，每处注册握着自己等到的那个，`_boss` 最后是谁只看谁最晚起完。
 */
export async function getBoss() {
  if (!_init) {
    const init = startBoss().then(
      (boss) => {
        // stopBoss() 半路把这一次作废了就别再写回去：那个实例马上要被停掉。
        if (_init === init) _boss = boss;
        return boss;
      },
      (err) => {
        // 失败不留底 —— 否则一个 rejected 的 Promise 会被记一辈子，之后谁来都领到同一个错。
        if (_init === init) _init = null;
        throw err;
      },
    );
    _init = init;
  }
  return _init;
}

/**
 * Register a cron-based recurring job.
 * @param {string} name      — stable job name
 * @param {string} cron      — cron expression, e.g. '0 7 * * *'
 * @param {object} [data]    — static data passed to each job invocation
 */
export async function scheduleRecurring(name, cron, data = {}) {
  const boss = await getBoss();
  await ensureQueue(boss, name);
  await boss.schedule(name, cron, data);
}

/**
 * pg-boss v10：schedule / send 之前队列必须先存在，否则报 `Queue <name> not found`。
 *
 * 这条碑 2026-09-04 在 `backend-api/src/jobs/recurring.mjs` 立过一次（那批 8 个周期任务
 * 只活了先到的 1 个），但同一个坑在 agent 这侧没修：2026-09-07 生产实测，
 * `registerCronTriggers()` 在第一个 `scheduleRecurring('stuck-detector', …)` 就抛错整条中断，
 * stuck-detector / care-agent / balance-agent / reflector-week / reflector-month **自
 * pg-boss 上线起一次都没注册过**（pgboss.schedule 表里只有另一条链注册的 8 条）。
 *
 * createQueue 幂等，「已存在」是预期。失败重试一次是因为它要建分区表：本进程里这条链与
 * recurring.mjs 那条链**并发**跑，两边同时 DDL 会互相抢锁，抢输的那个抛错。两次都不成也不
 * 在这里抛 —— 让后面的 schedule() 去报它自己的真错，错得更像现场。
 */
async function ensureQueue(boss, name) {
  if (typeof boss.createQueue !== 'function') return;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await boss.createQueue(name);
      return;
    } catch (error) {
      const msg = String(error?.message || error);
      if (/already exists|duplicate key/i.test(msg)) return;
      if (attempt === 2) {
        // 无条件吞掉它，正是上一个同类缺陷能潜伏三天的原因。
        console.error(`[pgboss] ${name} createQueue 失败（仍尝试 schedule）:`, msg);
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/**
 * Register a handler for a job type.
 * @param {string}   name
 * @param {Function} handler  — async fn({ id, name, data }) → void
 */
export async function work(name, handler) {
  const boss = await getBoss();
  await boss.work(name, handler);
}

/**
 * Enqueue a single one-shot job immediately.
 * @param {string} name
 * @param {object} [data]
 * @param {object} [opts]   — pg-boss send options (startAfter, retryLimit…)
 */
export async function sendOnce(name, data = {}, opts = {}) {
  const boss = await getBoss();
  await boss.send(name, data, opts);
}

/**
 * 另起一个真 pg-boss 实例连别的库——不是上面那个进程内单例，调用方自己持有、自己 stop()。
 * 起不来就抛（不降级成内存队列：调用方要的就是「持久」，退不退回由它自己决定）。
 * @param {string} connectionString
 * @param {object} [opts]  pg-boss 构造参数（如 max：连接池大小）
 */
export async function createBoss(connectionString, opts = {}) {
  if (!connectionString) throw new Error('[pgboss] createBoss needs a connection string');
  return createRealBoss(connectionString, opts);
}

export async function stopBoss() {
  const init = _init;
  // 先清再停：停的这段时间里再来的 getBoss() 该重新起一个，而不是领到正在被停的那个。
  _boss = null;
  _init = null;
  if (!init) return;
  // 还在起的也等它落地再停 —— 不等的话，晚一步起来的真 pg-boss 没人持有，连接池与定时器就漏了。
  const boss = await init.catch(() => null);
  await boss?.stop?.();
}
