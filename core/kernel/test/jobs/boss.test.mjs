// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * jobs/boss.mjs的内存模式：没有 DATABASE_URL 就是进程内队列。
 * single-flight 对真 pg-boss / 起不来回落 / stopBoss 撞起动的完整版在旧树 test/pgboss-single-flight.test.mjs（要 vi.doMock
 * 换掉 pg-boss），换装时随测试台一起移植。这里钉内存模式的四件事：sendOnce → work 收到、startAfter 延后、scheduleRecurring
 * 登记、stopBoss 收尾；外加搬入约束（来处一行、零静态 import）。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

delete process.env.DATABASE_URL;   // 内存模式：这份测试不连库
const queue = await import('../../jobs/boss.mjs');
const SRC = new URL('../../jobs/boss.mjs', import.meta.url);

test('搬入约束：第一行写来处；静态 import 为零，pg-boss 只在 getBoss() 时动态 import', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  // 开源导出会剥掉来处行、换成许可头：导出的副本只查后两条
  if (!src.startsWith('// SPDX-License-Identifier:')) assert.match(src.split('\n')[0], /^\/\/ 搬自 services\/agent\/src\/queue\/pgboss\.mjs/);
  assert.equal(src.match(/^import\s/mg), null);
  assert.ok(src.includes("await import('pg-boss')"));
});

test('getBoss() single-flight：起动前 uninitialized；并发 12 个拿到同一个内存实例；之后 memory', async () => {
  assert.equal(queue.getQueueMode(), 'uninitialized');   // 健康检查只读，不触发初始化
  const bosses = await Promise.all(Array.from({ length: 12 }, () => queue.getBoss()));
  assert.equal(new Set(bosses).size, 1);
  assert.equal(queue.getQueueMode(), 'memory');
  assert.equal(await queue.getBoss(), bosses[0]);
});

test('work 登记后 sendOnce 当场送达 { name, data, id }；handler 抛错被吞，不让 sendOnce reject', async () => {
  const got = [];
  await queue.work('push-deliver', async (job) => { got.push(job); if (job.data.boom) throw new Error('boom'); });
  await queue.sendOnce('push-deliver', { notificationId: 'ntf_1' });
  await queue.sendOnce('push-deliver', { boom: true });
  assert.equal(got.length, 2);
  assert.equal(got[0].name, 'push-deliver');
  assert.deepEqual(got[0].data, { notificationId: 'ntf_1' });
  assert.match(got[0].id, /^mem-/);
  // 没登记 worker 的队列：静默丢（内存实现的既定行为——single-flight 守的就是别把 worker 与任务分到两个实例上）
  await queue.sendOnce('nobody-listens', { x: 1 });
});

test('sendOnce startAfter：秒数 / Date / ISO 三种形状都延后送达，调用方不等', async () => {
  const got = [];
  await queue.work('receipts', async (job) => { got.push(job.data.k); });
  // 延迟给足（300ms）：整包并行跑时事件循环会被别的测试占住几十毫秒，50ms 的点会在三个 await 之间就到（11-03 全量跑抖过一次）
  await queue.sendOnce('receipts', { k: 'sec' }, { startAfter: 0.3 });
  await queue.sendOnce('receipts', { k: 'date' }, { startAfter: new Date(Date.now() + 300) });
  await queue.sendOnce('receipts', { k: 'iso' }, { startAfter: new Date(Date.now() + 300).toISOString() });
  assert.deepEqual(got, []);                    // 三个 sendOnce 都已返回，还没到点
  const until = Date.now() + 3000;
  while (got.length < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual([...got].sort(), ['date', 'iso', 'sec']);
});

test('scheduleRecurring 登记进 getSchedules()；同名再登记是替换不是叠加', async () => {
  await queue.scheduleRecurring('memory-nightly', '0 3 * * *');
  await queue.scheduleRecurring('memory-nightly', '30 3 * * *');
  await queue.scheduleRecurring('memory-weekly', '0 4 * * 1', { scope: 'week' });
  const boss = await queue.getBoss();
  assert.deepEqual(await boss.getSchedules(), [
    { name: 'memory-nightly', cron: '30 3 * * *' },
    { name: 'memory-weekly', cron: '0 4 * * 1' },
  ]);
});

test('stopBoss：模式回 uninitialized；内存模式下再 getBoss() 还是进程里唯一的那个实例（worker 登记不丢）；幂等', async () => {
  const before = await queue.getBoss();
  await queue.stopBoss();
  assert.equal(queue.getQueueMode(), 'uninitialized');
  const again = await queue.getBoss();
  assert.equal(again, before);
  assert.equal(queue.getQueueMode(), 'memory');
  const got = [];
  await queue.work('after-stop', async (job) => { got.push(job.data); });
  await queue.sendOnce('after-stop', { ok: 1 });
  assert.deepEqual(got, [{ ok: 1 }]);
  await queue.stopBoss();
  await queue.stopBoss();
  assert.equal(queue.getQueueMode(), 'uninitialized');
});

test('createBoss 没有连接串就抛（它不回落内存：调用方要的就是「持久」）', async () => {
  await assert.rejects(queue.createBoss(''), /needs a connection string/);
});

after(async () => {
  // InMemoryBoss.schedule 挂的是 24h 的 setInterval（没 unref）：测试进程得自己清掉，否则挂一天
  const boss = await queue.getBoss();
  for (const { timer } of boss._schedules.values()) clearInterval(timer);
  await queue.stopBoss();
});
