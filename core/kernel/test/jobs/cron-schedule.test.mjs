// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * cron 求值器。搬自旧树 test/cron-schedule.test.mjs（vitest → node:test，断言一条没少）。
 *
 * 它修的是一个现存缺陷：改造前 `on:'scheduled'` **只是单次**——`runScheduledForAllUsers` 扫 `scheduled_date === today`、
 * 执行后不推进，所以「每周五自动发周报」建一条**只会跑一次**。委托要长出周期表达，就得先能算「下次触发是什么时候」，
 * 而仓里的 node-cron 算不了。纯函数：只 import 本文件与 platform/timezone，不碰数据根。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCron, isValidCron, nextCronOccurrence, nextRunAt } from '../../jobs/cron-schedule.mjs';

const FROM = new Date('2026-08-30T12:00:00Z');   // 周日
const next = (e, tz = 'UTC', from = FROM) => nextCronOccurrence(e, from, tz);

test('① 字段解析：五段之外非法；* / n / a,b / a-b / */n / a-b/n；越界与坏步长拒绝；周日 0 与 7 归一', () => {
  for (const e of ['', '* * * *', '* * * * * *', 'bogus']) assert.equal(isValidCron(e), false, e);
  for (const e of ['* * * * *', '0 9 * * *', '0 9,18 * * *', '0 9-17 * * *', '*/15 * * * *', '0 9-17/2 * * *']) assert.equal(isValidCron(e), true, e);
  for (const e of ['60 * * * *', '* 24 * * *', '* * * 13 *', '* * 0 * *']) assert.equal(isValidCron(e), false, e);        // 分钟 60、小时 24、月 13、日 0
  for (const e of ['*/0 * * * *', '*/-1 * * * *', '*/x * * * *']) assert.equal(isValidCron(e), false, e);
  assert.deepEqual([...parseCron('0 9 * * 0').dow], [0]);   // 否则 0 与 7 会被当成两个日子
  assert.deepEqual([...parseCron('0 9 * * 7').dow], [0]);
});

test('② 下次触发：每天 / 每周五 / 每月 1 号 / 步长；严格晚于起点；无解与非法回 null', () => {
  assert.equal(next('30 8 * * *'), '2026-08-31T08:30:00.000Z');   // 起点 12:00Z 已过 → 明天
  assert.equal(next('0 18 * * *'), '2026-08-30T18:00:00.000Z');   // 今天还没到
  const fri = next('0 9 * * 5');
  assert.equal(fri, '2026-09-04T09:00:00.000Z');
  assert.equal(new Date(fri).getUTCDay(), 5);
  assert.equal(next('0 9 1 * *'), '2026-09-01T09:00:00.000Z');
  const at9 = new Date('2026-08-30T09:00:00Z');
  const strictly = next('0 9 * * *', 'UTC', at9);
  assert.ok(new Date(strictly).getTime() > at9.getTime());        // 否则推进 next_run_at 时原地踏步、同一分钟反复触发
  assert.equal(strictly, '2026-08-31T09:00:00.000Z');
  assert.equal(next('*/15 * * * *'), '2026-08-30T12:15:00.000Z');
  assert.equal(next('0 0 30 2 *'), null);                         // 2 月 30 号：无解，诚实回 null 不空转
  assert.equal(next('bogus'), null);
  assert.equal(next(''), null);
});

test('③ 日与星期都限定时取「或」不是「与」（crontab 经典语义）', () => {
  // `0 9 1 * 1` ＝ 每月 1 号**或**每周一。取「与」的话，非周一的月初会静默不触发。
  assert.equal(next('0 9 1 * 1'), '2026-08-31T09:00:00.000Z');                                        // 8/31 是周一
  assert.equal(next('0 9 1 * 1', 'UTC', new Date('2026-09-01T10:00:00Z')), '2026-09-07T09:00:00.000Z'); // 下一个周一
  assert.equal(next('0 9 * * 1'), '2026-08-31T09:00:00.000Z');                                        // 单独限定星期不受日影响
});

test('④ 时区：cron 说的是用户墙钟；跨 DST 仍是当地 9 点', () => {
  assert.equal(next('0 9 * * 5', 'Asia/Shanghai'), '2026-09-04T01:00:00.000Z');   // 上海的周五 9 点 ＝ UTC 01:00
  assert.notEqual(next('0 9 * * *', 'UTC'), next('0 9 * * *', 'Asia/Shanghai'));
  // 2026-03-08 美东进入夏令时；前后两天的「9 点」绝对时刻各自正确
  assert.equal(nextCronOccurrence('0 9 * * *', new Date('2026-03-06T20:00:00Z'), 'America/New_York'), '2026-03-07T14:00:00.000Z'); // EST = UTC-5
  assert.equal(nextCronOccurrence('0 9 * * *', new Date('2026-03-09T20:00:00Z'), 'America/New_York'), '2026-03-10T13:00:00.000Z'); // EDT = UTC-4
});

test('⑤ nextRunAt：cron 型走求值器；once 型未来直接回、过期回 null（让调用方收尾）；形状不对一律 null', () => {
  assert.equal(nextRunAt({ type: 'cron', cron_expr: '0 9 * * 5', timezone: 'UTC' }, FROM), '2026-09-04T09:00:00.000Z');
  assert.equal(nextRunAt({ type: 'once', once_at: '2026-09-01T10:00:00Z' }, FROM), '2026-09-01T10:00:00.000Z');
  assert.equal(nextRunAt({ type: 'once', once_at: '2026-08-01T10:00:00Z' }, FROM), null);
  for (const s of [null, undefined, {}, { type: 'weekly' }, { type: 'cron' }]) assert.equal(nextRunAt(s, FROM), null, JSON.stringify(s));
});
