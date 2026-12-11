// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 定时任务绑定器（jobs/binder.mjs）：四种 schedule 形状各绑到哪、isBound 说的是不是真话、run 抛了不连累别的、
 * ENABLE_SCHEDULER=false 时什么不起、进程角色、重名与坏形状同步抛。调度器、队列、定时器都是注入的假件。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJobBinder, createDefaultScheduler, jobScheduleKind, JOB_BOUND_MODES } from '../../jobs/binder.mjs';
import { assertJobs, JOB_SCHEDULE_SHAPES } from '../../contract/host.mjs';

function rig({ env = {}, role = 'all', scheduler: sch } = {}) {
  const crons = new Map(); const handlers = new Map(); const intervals = []; const timeouts = []; const logged = [];
  const scheduler = sch === null ? null : (sch ?? { register: async (name, expr, runner, opts) => { crons.set(name, { expr, runner, opts }); return { mode: 'node-cron', stop: () => crons.delete(name) }; } });
  const timers = {
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false, unref() { t.unref_ = true; } }; intervals.push(t); return t; },
    clearInterval: (t) => { t.cleared = true; },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timeouts.push(t); return t; },
    clearTimeout: (t) => { t.cleared = true; },
  };
  const log = { error: (ev, f) => logged.push([ev, f.job]), warn: () => {}, info: () => {} };
  const binder = createJobBinder({ scheduler, registerHandler: (name, fn) => handlers.set(name, fn), env, role, log, timers });
  return { binder, crons, handlers, intervals, timeouts, logged };
}

test('形状判定：cron 字符串 / everyMs / queue / atBoot；认不出回 null；合同的 assertJobs 也拦坏形状', () => {
  assert.deepEqual(JOB_SCHEDULE_SHAPES, ['cron', 'interval', 'queue', 'boot']);
  assert.deepEqual(['10 0 * * *', { everyMs: 1000 }, { queue: true }, { atBoot: true, delayMs: 5 }].map(jobScheduleKind), JOB_SCHEDULE_SHAPES);
  for (const bad of ['', '  ', null, undefined, {}, { everyMs: 0 }, { everyMs: 'soon' }, { queue: 'yes' }, 42]) assert.equal(jobScheduleKind(bad), null, JSON.stringify(bad));
  assert.throws(() => assertJobs([{ name: 'x', schedule: { every: 5 }, run() {} }]), /unknown schedule shape/);
  assert.doesNotThrow(() => assertJobs([{ name: 'x', schedule: { queue: true }, run() {} }, { name: 'y', schedule: '* * * * *', run() {} }]));
});

test('四种形状各绑各的：cron 进调度器（带时区）、间隔起定时器、队列登记处理器、开机排一次；isBound 都答 true', async () => {
  const r = rig(); const ran = [];
  const out = r.binder.bind([
    { name: 'a.cron', schedule: '10 0 * * *', timezone: 'Asia/Singapore', module: 'account', run: (ctx) => { ran.push(['cron', ctx]); } },
    { name: 'a.every', schedule: { everyMs: 15_000 }, run: (ctx) => { ran.push(['every', ctx]); } },
    { name: 'a.queue', schedule: { queue: true }, run: (job) => { ran.push(['queue', job]); return 'done'; } },
    { name: 'a.boot', schedule: { atBoot: true, delayMs: 45_000 }, run: (ctx) => { ran.push(['boot', ctx]); } },
  ]);
  assert.deepEqual(out.map((e) => e.kind), ['cron', 'interval', 'queue', 'boot']);
  await r.binder.ready();
  assert.deepEqual(r.binder.list().map((e) => [e.name, e.mode]), [['a.cron', 'node-cron'], ['a.every', 'interval'], ['a.queue', 'queue'], ['a.boot', 'boot']]);
  assert.equal(r.binder.list()[0].module, 'account');
  for (const n of ['a.cron', 'a.every', 'a.queue', 'a.boot']) assert.equal(r.binder.isBound(n), true, n);
  assert.equal(r.binder.isBound('nope'), false);
  assert.deepEqual([r.crons.get('a.cron').expr, r.crons.get('a.cron').opts], ['10 0 * * *', { timezone: 'Asia/Singapore' }]);
  assert.deepEqual([r.intervals[0].ms, r.intervals[0].unref_, r.timeouts[0].ms], [15_000, true, 45_000]);

  await r.crons.get('a.cron').runner();
  await r.intervals[0].fn();
  assert.equal(await r.handlers.get('a.queue')({ id: 'j1', payload: { user_id: 'u1' } }), 'done');
  r.timeouts[0].fn();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(ran, [
    ['cron', { trigger: 'cron', name: 'a.cron' }], ['every', { trigger: 'interval', name: 'a.every' }],
    ['queue', { id: 'j1', payload: { user_id: 'u1' } }], ['boot', { trigger: 'boot', name: 'a.boot' }],
  ]);
  for (const m of r.binder.list().map((e) => e.mode)) assert.ok(JOB_BOUND_MODES.includes(m), m);
});

test('run 抛了只记日志：定时器还在、下一轮照跑；队列任务的失败原样抛给队列', async () => {
  const r = rig(); let n = 0;
  r.binder.bind([
    { name: 'flaky', schedule: { everyMs: 10 }, run: () => { n += 1; if (n === 1) throw new Error('first tick'); } },
    { name: 'q', schedule: { queue: true }, run: () => { throw new Error('queue job failed'); } },
    { name: 'c', schedule: '* * * * *', run: async () => { throw new Error('cron failed'); } },
  ]);
  await r.binder.ready();
  await r.intervals[0].fn(); await r.intervals[0].fn();
  assert.equal(n, 2);
  await r.crons.get('c').runner();
  assert.deepEqual(r.logged, [['jobs.run_failed', 'flaky'], ['jobs.run_failed', 'c']]);
  assert.throws(() => r.handlers.get('q')({}), /queue job failed/);
});

test('上一轮没跑完：这一轮跳过，不叠着跑', async () => {
  const r = rig(); let started = 0; let release;
  r.binder.bind([{ name: 'slow', schedule: { everyMs: 10 }, run: () => { started += 1; return new Promise((res) => { release = res; }); } }]);
  const first = r.intervals[0].fn();
  await r.intervals[0].fn();
  assert.equal(started, 1);
  release(); await first;
  const third = r.intervals[0].fn(); release(); await third;
  assert.equal(started, 2);
});

test('ENABLE_SCHEDULER=false：cron / 间隔 / 开机都不起、isBound 为 false；队列处理器照登记', async () => {
  const r = rig({ env: { ENABLE_SCHEDULER: 'false' } });
  r.binder.bind([
    { name: 'c', schedule: '* * * * *', run() {} }, { name: 'i', schedule: { everyMs: 5 }, run() {} },
    { name: 'b', schedule: { atBoot: true }, run() {} }, { name: 'q', schedule: { queue: true }, run() {} },
  ]);
  await r.binder.ready();
  assert.deepEqual(r.binder.list().map((e) => e.mode), ['disabled', 'disabled', 'disabled', 'queue']);
  assert.deepEqual([r.crons.size, r.intervals.length, r.timeouts.length, r.handlers.size], [0, 0, 0, 1]);
  assert.deepEqual(['c', 'i', 'b', 'q'].map((n) => r.binder.isBound(n)), [false, false, false, true]);
});

test('开机任务看进程角色：all 都跑；分进程时只跑点了自己名字的', () => {
  const jobs = () => [{ name: 'any', schedule: { atBoot: true }, run() {} }, { name: 'worker-only', schedule: { atBoot: true, role: 'worker' }, run() {} }];
  const all = rig(); all.binder.bind(jobs());
  assert.deepEqual(all.binder.list().map((e) => e.mode), ['boot', 'boot']);
  const worker = rig({ role: 'worker' }); worker.binder.bind(jobs());
  assert.deepEqual(worker.binder.list().map((e) => e.mode), ['disabled', 'boot']);
  const api = rig({ role: 'api' }); api.binder.bind(jobs());
  assert.deepEqual(api.binder.list().map((e) => e.mode), ['disabled', 'disabled']);
});

test('没有调度器 / 没有队列：记成 unbound、isBound 为 false；调度器登记失败记 error', async () => {
  const none = rig({ scheduler: null });
  none.binder.bind([{ name: 'c', schedule: '* * * * *', run() {} }]);
  assert.deepEqual([none.binder.list()[0].mode, none.binder.list()[0].detail, none.binder.isBound('c')], ['unbound', 'no scheduler', false]);
  const noQueue = createJobBinder({ scheduler: null, env: {} });
  noQueue.bind([{ name: 'q', schedule: { queue: true }, run() {} }]);
  assert.equal(noQueue.list()[0].mode, 'unbound');
  const broken = rig({ scheduler: { register: async () => { throw new Error('boss down'); } } });
  broken.binder.bind([{ name: 'c', schedule: '* * * * *', run() {} }]);
  await broken.binder.ready();
  assert.deepEqual([broken.binder.list()[0].mode, broken.binder.isBound('c'), broken.logged], ['error', false, [['jobs.bind_failed', 'c']]]);
});

test('重名、坏形状、没有 run：同步抛；stop 收掉定时器与 cron', async () => {
  const r = rig();
  r.binder.bind([{ name: 'a', schedule: { everyMs: 5 }, run() {} }, { name: 'c', schedule: '* * * * *', run() {} }, { name: 'b', schedule: { atBoot: true }, run() {} }]);
  assert.throws(() => r.binder.bind([{ name: 'a', schedule: { everyMs: 5 }, run() {} }]), /duplicate job name/);
  assert.throws(() => r.binder.bind([{ name: 'x', schedule: { hourly: true }, run() {} }]), /unknown schedule shape/);
  assert.throws(() => r.binder.bind([{ name: 'y', schedule: '* * * * *' }]), /run must be a function/);
  assert.throws(() => r.binder.bind('nope'), /must be an array/);
  await r.binder.ready();
  r.binder.stop();
  assert.deepEqual([r.intervals[0].cleared, r.timeouts[0].cleared, r.crons.size], [true, true, 0]);
});

test('缺省调度器 + 真的 node-cron：每秒一次的任务真的被触发；带时区的也登记得上；stop 之后不再跑', async () => {
  const scheduler = createDefaultScheduler({ env: {}, getBoss: async () => null, getQueueMode: () => 'memory' });
  const binder = createJobBinder({ scheduler, env: {} });
  let ticks = 0;
  binder.bind([
    { name: 'tick', schedule: '* * * * * *', run: () => { ticks += 1; } },
    { name: 'nightly', schedule: '10 0 * * *', timezone: 'Asia/Singapore', run() {} },
  ]);
  await binder.ready();
  assert.deepEqual(binder.list().map((e) => [e.name, e.mode]), [['tick', 'node-cron'], ['nightly', 'node-cron']]);
  assert.deepEqual(scheduler.list().map((e) => [e.name, e.timezone]), [['tick', null], ['nightly', 'Asia/Singapore']]);
  await new Promise((done) => setTimeout(done, 2300));
  assert.ok(ticks >= 1, `ticks ${ticks}`);
  binder.stop();
  const at = ticks;
  await new Promise((done) => setTimeout(done, 1300));
  assert.equal(ticks, at, 'stop 之后不再触发');
});
