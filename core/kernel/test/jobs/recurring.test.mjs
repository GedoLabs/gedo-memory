// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * jobs/recurring.mjs：定时任务注册表的机制。搬自旧树 test/recurring-scheduler.test.mjs
 *（vitest → node:test，断言一条没少），另加两条搬入约束：零 import（机制在内核、内容在各块的 jobs.mjs）；同名重复 register
 * 同步抛（重名即炸——第 1 轮搬入唯一加的一条语义）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRecurringScheduler, schedulerEnabled } from '../../jobs/recurring.mjs';

const quiet = { log() {}, error() {} };
function fakeBoss() {
  const calls = [];
  return {
    calls,
    boss: {
      createQueue: async (n) => calls.push(['createQueue', n]),
      schedule: async (n, cron, data, opts) => calls.push(['schedule', n, cron, opts]),
      work: async (n, handler) => calls.push(['work', n, handler]),
    },
  };
}

test('搬入约束：零 import、只导出两个机制函数——具体任务归各块的 jobs.mjs', () => {
  const src = fs.readFileSync(new URL('../../jobs/recurring.mjs', import.meta.url), 'utf8');
  assert.equal(src.match(/^import\s/mg), null);
  assert.deepEqual(src.match(/^export\s+(?:async\s+)?function\s+\w+/mg), ['export function schedulerEnabled', 'export function createRecurringScheduler']);
});

test('schedulerEnabled：缺省开；false / 0 / no / off（不分大小写）关', () => {
  assert.equal(schedulerEnabled({}), true);
  assert.equal(schedulerEnabled({ ENABLE_SCHEDULER: '' }), true);
  for (const v of ['false', '0', 'no', 'off', 'FALSE']) assert.equal(schedulerEnabled({ ENABLE_SCHEDULER: v }), false, v);
  assert.equal(schedulerEnabled({ ENABLE_SCHEDULER: 'true' }), true);
});

test('ENABLE_SCHEDULER=false：两条路都不注册', async () => {
  const fb = fakeBoss(); const cronCalls = [];
  const r = createRecurringScheduler({
    registerNodeCron: (...a) => { cronCalls.push(a); return { stop() {} }; },
    getBoss: async () => fb.boss, getQueueMode: () => 'pgboss', env: { ENABLE_SCHEDULER: 'false' }, log: quiet,
  });
  assert.deepEqual(await r.register('x', '0 3 * * *', async () => {}), { mode: 'disabled' });
  assert.deepEqual(cronCalls, []); assert.deepEqual(fb.calls, []);
  assert.deepEqual(r.list(), [{ name: 'x', mode: 'disabled', cron: '0 3 * * *', timezone: null }]);
});

test('内存队列（无 DATABASE_URL）→ node-cron，完整 cron 与 timezone 原样透传', async () => {
  const fb = fakeBoss(); const cronCalls = [];
  const r = createRecurringScheduler({
    registerNodeCron: (...a) => { cronCalls.push(a); return { stop() {} }; },
    getBoss: async () => fb.boss, getQueueMode: () => 'memory', env: {}, log: quiet,
  });
  const runner = async () => {};
  const out = await r.register('memory-weekly', '0 4 * * 1', runner, { timezone: 'Asia/Singapore' });
  assert.equal(out.mode, 'node-cron');
  assert.equal(typeof out.stop, 'function');
  assert.deepEqual(cronCalls, [['memory-weekly', '0 4 * * 1', runner, { timezone: 'Asia/Singapore' }]]);
  assert.deepEqual(fb.calls, []);   // 不能把这些任务放到内存版 pg-boss 上：它把任何 cron 都当成每 24h 一次
});

test('真 pg-boss → createQueue + schedule(tz) + work；runner 抛错被吞掉记日志', async () => {
  const fb = fakeBoss(); const errors = [];
  const r = createRecurringScheduler({
    registerNodeCron: () => { throw new Error('must not use node-cron here'); },
    getBoss: async () => fb.boss, getQueueMode: () => 'pgboss', env: { SCHEDULER_TZ: 'Asia/Tokyo' },
    log: { log() {}, error: (...a) => errors.push(a) },
  });
  const out = await r.register('memory-nightly', '0 3 * * *', async () => { throw new Error('boom'); });
  assert.equal(out.mode, 'pgboss');
  assert.deepEqual(fb.calls.map((c) => c[0]), ['createQueue', 'schedule', 'work']);
  assert.deepEqual(fb.calls[1], ['schedule', 'memory-nightly', '0 3 * * *', { retryLimit: 0, expireInSeconds: 4 * 60 * 60, tz: 'Asia/Tokyo' }]);
  // 12-16：缺省的「15 分钟过期 + 重试 2 次」让 memory-nightly 每晚三份并行、把主线程占住——周期任务一律不重试、过期放宽
  const handler = fb.calls[2][2];
  assert.equal(await handler(), undefined);   // 任务自己的失败不该让 pg-boss 记成 failed 反复重试
  assert.equal(errors.length, 1);
  const [m] = r.list();
  assert.equal(m.name, 'memory-nightly'); assert.equal(m.mode, 'pgboss'); assert.equal(m.timezone, 'Asia/Tokyo');
});

test('注册失败不 reject（与原 try/catch 等价）并记为 error；参数错同步抛；缺 deps 当场抛', async () => {
  const r = createRecurringScheduler({
    registerNodeCron: () => ({ stop() {} }),
    getBoss: async () => { throw new Error('pg down'); }, getQueueMode: () => 'pgboss', env: {}, log: quiet,
  });
  assert.deepEqual(await r.register('x', '0 1 * * *', async () => {}), { mode: 'error' });
  assert.throws(() => r.register('y', '0 1 * * *', 'not-a-fn'), /runner/);
  assert.throws(() => r.register('z', '', async () => {}), /cron expression/);
  await r.ready();
  assert.deepEqual(r.list().map((m) => [m.name, m.mode]), [['x', 'error']]);
  assert.throws(() => createRecurringScheduler({ registerNodeCron() {}, getBoss() {} }), /needs registerNodeCron/);
});

test('重名即炸（§2.4）：同名第二次 register 同步抛——哪怕第一次还没落地；第一次照常登记', async () => {
  const fb = fakeBoss();
  const r = createRecurringScheduler({
    registerNodeCron: () => ({ stop() {} }),
    getBoss: async () => fb.boss, getQueueMode: () => 'pgboss', env: {}, log: quiet,
  });
  const first = r.register('daily-plan', '0 7 * * *', async () => {});
  assert.throws(() => r.register('daily-plan', '0 8 * * *', async () => {}), /duplicate job name/);   // 第一次还在 await getBoss()
  assert.equal((await first).mode, 'pgboss');
  assert.throws(() => r.register('daily-plan', '0 8 * * *', async () => {}), /duplicate job name/);   // 落地之后也一样
  assert.deepEqual(r.list().map((m) => [m.name, m.cron]), [['daily-plan', '0 7 * * *']]);
  assert.equal(fb.calls.filter((c) => c[0] === 'schedule').length, 1);
});

// pg-boss v10 的 createQueue 是「建分区表」的 DDL：并发调用会互相抢锁，抢输的当场抛错。
// 这个桩忠实复现那个行为 —— 同一时刻只允许一个 createQueue 在飞，其余立刻抛；schedule 只认真的建出来了的队列
//（真库就是报 `Queue <name> not found`）。
function racingBoss() {
  const queues = new Set(); const attempts = []; let ddlBusy = false;
  return {
    queues, attempts,
    boss: {
      createQueue: async (n) => {
        attempts.push(n);
        if (ddlBusy) throw new Error('deadlock detected');
        ddlBusy = true;
        await Promise.resolve();   // 让出一轮微任务，给并发者制造窗口
        queues.add(n);
        ddlBusy = false;
      },
      schedule: async (n) => { if (!queues.has(n)) throw new Error(`Queue ${n} not found`); },
      work: async () => {},
    },
  };
}

test('并发注册不能互相打掉（2026-09-04 生产事故）：8 个任务连着 register 全部成功，而不是只有先到的那个', async () => {
  const rb = racingBoss(); const errors = [];
  const r = createRecurringScheduler({
    registerNodeCron: () => { throw new Error('must not use node-cron here'); },
    getBoss: async () => rb.boss, getQueueMode: () => 'pgboss', env: {}, log: { log() {}, error: (...a) => errors.push(a) },
  });
  const names = ['daily-plan', 'task-actions', 'memory-nightly', 'memory-weekly', 'memory-quarterly', 'notification-retention', 'import-janitor', 'dispatch-janitor'];
  for (const n of names) r.register(n, '0 3 * * *', async () => {});   // server.mjs 就是这样调的：连着发出、彼此不 await
  await r.ready();
  const list = r.list();
  assert.deepEqual(list.map((m) => m.name).sort(), [...names].sort());
  assert.deepEqual(list.filter((m) => m.mode !== 'pgboss'), []);        // 修复前这里会剩下 7 条 mode:'error'
  assert.equal(rb.queues.size, names.length);
  assert.deepEqual(errors, []);
});

test('createQueue 报「已存在」不吵，报别的必须记下来（此前无条件吞掉，缺陷因此潜伏三天）', async () => {
  const mk = (message) => {
    const errors = [];
    const boss = { createQueue: async () => { throw new Error(message); }, schedule: async () => {}, work: async () => {} };
    const r = createRecurringScheduler({
      registerNodeCron: () => { throw new Error('must not use node-cron here'); },
      getBoss: async () => boss, getQueueMode: () => 'pgboss', env: {}, log: { log() {}, error: (...a) => errors.push(a) },
    });
    return { r, errors };
  };
  const benign = mk('queue already exists');
  assert.equal((await benign.r.register('x', '0 3 * * *', async () => {})).mode, 'pgboss');
  assert.deepEqual(benign.errors, []);
  const real = mk('connection terminated unexpectedly');
  assert.equal((await real.r.register('y', '0 3 * * *', async () => {})).mode, 'pgboss');
  assert.equal(real.errors.length, 1);
  assert.match(String(real.errors[0][0]), /createQueue/);
});
