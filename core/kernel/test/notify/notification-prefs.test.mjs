// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 这里全是纯函数：resolveNotificationPrefs / applyNotificationPrefsPatch 只是在 normalize / merge 外面包一层 store，
// 本测试不碰 Store()（引擎提纯中）。但 notification-prefs → store/index.mjs → data-dir.mjs 在 import 期要 GEDO_DATA_DIR
//（store 车道有意为之），所以先给一个空的临时目录再动态 import，结束时断言没往里写东西。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-notify-prefs-'));
process.env.GEDO_DATA_DIR = DATA_DIR;
after(() => { assert.deepEqual(fs.readdirSync(DATA_DIR), []); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });
const {
  DEFAULT_NOTIFICATION_PREFS, NOTIFICATION_PREF_CATEGORIES,
  normalizeNotificationPrefs, mergeNotificationPrefsPatch, availableNotificationCategories,
  quietHoursStatus, minutesOfDayInTz,
} = await import('../../notify/notification-prefs.mjs');
const { registerCloudHook, _resetCloudHooks } = await import('../../platform/cloud-hooks.mjs');

test('归一：空存量 / 非对象 → 完整默认形状（care / memory 默认关、account 恒推、静默 22:00–08:00 开）', () => {
  for (const stored of [undefined, null, {}, 'junk', 7, []]) {
    const p = normalizeNotificationPrefs(stored);
    assert.equal(p.push_enabled, true, String(stored));
    assert.deepEqual(Object.keys(p.categories), NOTIFICATION_PREF_CATEGORIES);
    assert.equal(p.categories.brief.push, true);
    assert.equal(p.categories.task.push, true);
    assert.equal(p.categories.care.push, false);
    assert.equal(p.categories.memory.push, false);
    assert.equal(p.categories.account.push, true);
    assert.equal(p.categories.world.push, true);
    assert.deepEqual(p.quiet_hours, { enabled: true, start: '22:00', end: '08:00' });
  }
  // 默认值表是冻结的；归一出来的是新对象，改它不会碰到默认表
  assert.ok(Object.isFrozen(DEFAULT_NOTIFICATION_PREFS) && Object.isFrozen(DEFAULT_NOTIFICATION_PREFS.categories.brief));
  const p = normalizeNotificationPrefs({});
  p.categories.brief.push = false;
  assert.equal(DEFAULT_NOTIFICATION_PREFS.categories.brief.push, true);
});

test('归一：旧桩 {morning,checkin,evening} 与未知键忽略；非法 HH:MM 回默认；account 存了 false 也恒推；非布尔值回默认', () => {
  const p = normalizeNotificationPrefs({
    morning: true, checkin: false, evening: true, hack: 1,
    push_enabled: 'no',
    categories: { brief: { push: false }, account: { push: false }, care: { push: 'yes' }, bogus: { push: false } },
    quiet_hours: { enabled: false, start: '25:99', end: '7:30' },
  });
  assert.equal(p.morning, undefined);
  assert.equal(p.hack, undefined);
  assert.equal(p.push_enabled, true);                 // 非布尔 → 默认
  assert.equal(p.categories.brief.push, false);       // 合法存量生效
  assert.equal(p.categories.account.push, true);      // 恒推，忽略存量改写
  assert.equal(p.categories.care.push, false);        // 非布尔 → 默认
  assert.equal(p.categories.bogus, undefined);
  assert.deepEqual(p.quiet_hours, { enabled: false, start: '22:00', end: '08:00' }); // '7:30' 不是 HH:MM
  assert.deepEqual(normalizeNotificationPrefs({ push_enabled: false, quiet_hours: { start: '23:30', end: '06:45' } }).quiet_hours,
    { enabled: true, start: '23:30', end: '06:45' });
});

test('PATCH 深合并：改一个类目不动其他；未知键 / 非法值丢弃；account 改不动；current 不被改；空 patch 原样', () => {
  const current = normalizeNotificationPrefs({});
  const snapshot = JSON.stringify(current);
  const p1 = mergeNotificationPrefsPatch(current, { categories: { brief: { push: false } } });
  assert.equal(p1.categories.brief.push, false);
  assert.equal(p1.categories.stuck.push, true);        // 未提及的保持
  const p2 = mergeNotificationPrefsPatch(p1, {
    push_enabled: false,
    categories: { account: { push: false }, bogus: { push: false }, task: { push: 'off' } },
    quiet_hours: { start: '25:99', end: '07:30', enabled: 'maybe' },
    hack: true,
  });
  assert.equal(p2.push_enabled, false);
  assert.equal(p2.categories.account.push, true);      // 恒推
  assert.equal(p2.categories.bogus, undefined);
  assert.equal(p2.categories.task.push, true);         // 非布尔丢弃
  assert.equal(p2.quiet_hours.start, '22:00');         // 非法丢弃
  assert.equal(p2.quiet_hours.end, '07:30');           // 合法生效
  assert.equal(p2.quiet_hours.enabled, true);          // 非布尔丢弃
  assert.equal(p2.hack, undefined);
  assert.equal(p2.categories.brief.push, false);       // 上一笔保持
  assert.equal(JSON.stringify(current), snapshot);     // 纯函数：入参不动
  assert.equal(JSON.stringify(p1.categories.account), JSON.stringify({ push: true }));
  for (const empty of [undefined, null, 'x', 0]) assert.deepEqual(mergeNotificationPrefsPatch(current, empty), current, String(empty));
  // categories / quiet_hours 不是对象 → 忽略
  assert.deepEqual(mergeNotificationPrefsPatch(current, { categories: 'all', quiet_hours: 7 }), current);
});

test('静默时段（跨午夜 22:00–08:00，上海）：23:00 命中、resumeAt 到 08:00；07:30 命中、30 分钟后恢复；12:00 不命中；关掉 / 没有不命中', () => {
  const q = { enabled: true, start: '22:00', end: '08:00' };
  const tz = 'Asia/Shanghai';
  const night = quietHoursStatus(q, tz, new Date('2026-07-14T15:00:00Z'));  // 上海 23:00
  assert.equal(night.active, true);
  assert.equal(night.resumeAt.toISOString(), '2026-07-15T00:00:00.000Z');    // 上海 08:00
  const dawn = quietHoursStatus(q, tz, new Date('2026-07-14T23:30:00Z'));   // 上海 07:30
  assert.equal(dawn.active, true);
  assert.equal(dawn.resumeAt.toISOString(), '2026-07-15T00:00:00.000Z');
  assert.deepEqual(quietHoursStatus(q, tz, new Date('2026-07-14T04:00:00Z')), { active: false });  // 上海 12:00
  assert.deepEqual(quietHoursStatus({ ...q, enabled: false }, tz, new Date('2026-07-14T15:00:00Z')), { active: false });
  assert.deepEqual(quietHoursStatus(null, tz), { active: false });
  assert.deepEqual(quietHoursStatus(undefined, tz), { active: false });
});

test('静默时段：不跨午夜的窗口按常规判（含开始、不含结束）；start === end 与非法 HH:MM 视为没有窗口；时区缺省 UTC', () => {
  const day = { enabled: true, start: '13:00', end: '14:00' };
  const mid = quietHoursStatus(day, 'UTC', new Date('2026-07-14T13:30:00Z'));
  assert.equal(mid.active, true);
  assert.equal(mid.resumeAt.toISOString(), '2026-07-14T14:00:00.000Z');
  assert.equal(quietHoursStatus(day, 'UTC', new Date('2026-07-14T13:00:00Z')).active, true);
  assert.equal(quietHoursStatus(day, 'UTC', new Date('2026-07-14T14:00:00Z')).active, false);
  assert.deepEqual(quietHoursStatus({ enabled: true, start: '09:00', end: '09:00' }, 'UTC', new Date('2026-07-14T09:00:00Z')), { active: false });
  assert.deepEqual(quietHoursStatus({ enabled: true, start: '9:00', end: '10:00' }, 'UTC', new Date('2026-07-14T09:30:00Z')), { active: false });
  // 没传时区 → UTC（只防调用方漏传）；传了别的时区就按那个时区算
  assert.equal(quietHoursStatus(day, undefined, new Date('2026-07-14T13:30:00Z')).active, true);
  assert.equal(quietHoursStatus(day, 'Asia/Shanghai', new Date('2026-07-14T13:30:00Z')).active, false); // 上海 21:30
  assert.equal(quietHoursStatus(day, 'Asia/Shanghai', new Date('2026-07-14T05:30:00Z')).active, true);  // 上海 13:30
});

test('minutesOfDayInTz：按时区取当日分钟；非法时区回落 UTC；午夜归零', () => {
  const t = new Date('2026-07-14T15:05:00Z');
  assert.equal(minutesOfDayInTz(t, 'UTC'), 15 * 60 + 5);
  assert.equal(minutesOfDayInTz(t, 'Asia/Shanghai'), 23 * 60 + 5);
  assert.equal(minutesOfDayInTz(t, 'Asia/Tokyo'), 0 * 60 + 5);                  // 跨到次日 00:05
  assert.equal(minutesOfDayInTz(t, 'Not/AZone'), 15 * 60 + 5);
  assert.equal(minutesOfDayInTz(new Date('2026-07-14T00:00:00Z'), 'UTC'), 0);   // en-GB 的 24:00 归零防御
});

test('设置页露哪些开关：卡点 / 关怀 / 记忆的生产者停了不露；智伴先开口的开关跟着「智伴主动找你」走、不在这张单子里；DAILY_BRIEF_ENABLED=false 藏简报；世界只在云端 hook 说这个人能进时露；hook 抛不露', () => {
  _resetCloudHooks();
  try {
    assert.deepEqual(availableNotificationCategories({}), ['brief', 'task', 'reflection', 'visitor', 'account']);
    assert.deepEqual(availableNotificationCategories({ DAILY_BRIEF_ENABLED: 'false' }), ['task', 'reflection', 'visitor', 'account']);
    assert.deepEqual(availableNotificationCategories({ DAILY_BRIEF_ENABLED: 'true' }), ['brief', 'task', 'reflection', 'visitor', 'account']);
    registerCloudHook('worlds.notificationsOpen', (userId) => userId === 'u_in');
    assert.deepEqual(availableNotificationCategories({}, { userId: 'u_in' }), ['brief', 'task', 'reflection', 'visitor', 'account', 'world']);
    assert.deepEqual(availableNotificationCategories({}, { userId: 'u_out' }), ['brief', 'task', 'reflection', 'visitor', 'account']);
    assert.deepEqual(availableNotificationCategories({}), ['brief', 'task', 'reflection', 'visitor', 'account']);          // userId 缺省 null
    registerCloudHook('worlds.notificationsOpen', () => 'yes');                                                              // 不是 === true 不算
    assert.deepEqual(availableNotificationCategories({}, { userId: 'u_in' }), ['brief', 'task', 'reflection', 'visitor', 'account']);
    registerCloudHook('worlds.notificationsOpen', () => { throw new Error('boom'); });
    assert.deepEqual(availableNotificationCategories({}, { userId: 'u_in' }), ['brief', 'task', 'reflection', 'visitor', 'account']);
  } finally { _resetCloudHooks(); }
});
