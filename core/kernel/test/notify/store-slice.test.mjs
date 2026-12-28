// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 内核通知切片在真引擎上：去重（tasks 车道点名）、收件箱分页与红点、推送设备、投递审计、删号级联。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-notify-slice-'));
process.env.GEDO_DATA_DIR = tmp;
process.env.STORE_BACKEND = 'json';
const store = await import('../../store/index.mjs');
const { registerNotifyStoreSlice } = await import('../../notify/store.slice.mjs');
const events = await import('../../events/live-bus.mjs');

store.resetStoreEngine();
assert.equal(registerNotifyStoreSlice(store), true);
assert.equal(registerNotifyStoreSlice(store), false, '重复登记幂等');
const S = store.Store();

test('createNotification：按 (user, dedup_key) 去重，命中回既有记录 + _deduped；铃铛事件只在新建时发', () => {
  const seen = [];
  const off = events.on('kernel.notice_changed', (p) => seen.push(p));
  const a = S.createNotification({ userId: 'u1', type: 'task_remind', title: '提醒', body: '…', dedupKey: 'wo:1:interrupted' });
  const b = S.createNotification({ userId: 'u1', type: 'task_remind', title: '提醒（重发）', dedupKey: 'wo:1:interrupted' });
  const c = S.createNotification({ userId: 'u2', type: 'task_remind', title: '别人的', dedupKey: 'wo:1:interrupted' });
  off();
  assert.equal(a.category, 'task');
  assert.equal(b.id, a.id); assert.equal(b._deduped, true); assert.equal(b.title, '提醒', '命中回既有记录');
  assert.notEqual(c.id, a.id, '去重按人');
  assert.deepEqual(S.findNotificationByDedupKey('u1', 'wo:1:interrupted').id, a.id);
  assert.equal(seen.filter((p) => p.user_id === 'u1').length, 1, '重发不再发铃铛事件');
  assert.equal(seen[0].kind, 'notification');
  assert.equal(S.markNotificationReadByDedupKey('u1', 'nope'), null);
  assert.ok(S.markNotificationReadByDedupKey('u1', 'wo:1:interrupted').read_at, '按去重键标已读');
  assert.equal(S.markNotificationReadByDedupKey('u2', 'wo:1:interrupted').id, c.id, '按人');
});

test('收件箱：分页、未读只数 needs_you、读 / 全读 / 反馈 / snooze、过期不显示', () => {
  const u = 'u_inbox';
  const ids = [];
  for (let i = 0; i < 25; i++) ids.push(S.createNotification({ userId: u, type: i % 2 ? 'task_remind' : 'care_emotion', title: `n${i}` }).id);
  const expired = S.createNotification({ userId: u, type: 'care_emotion', title: 'old', expiresAt: '2000-01-01T00:00:00.000Z' });
  const page1 = S.listNotifications(u, { limit: 20 });
  assert.equal(page1.items.length, 20); assert.ok(page1.next_cursor);
  const page2 = S.listNotifications(u, { cursor: page1.next_cursor, limit: 20 });
  assert.equal(page2.items.length, 5); assert.equal(page2.next_cursor, null);
  assert.ok(!page1.items.concat(page2.items).some((n) => n.id === expired.id), '过期的不显示');
  assert.equal(S.listNotifications(u, { category: 'task' }).items.length, 12);
  const unread0 = S.countUnreadNotifications(u);
  assert.ok(unread0 >= 0 && unread0 <= 25);
  const read = S.markNotificationRead(u, ids[0]);
  assert.ok(read.read_at);
  assert.equal(S.markNotificationRead('someone', ids[1]), null, '别人读不了');
  assert.equal(S.listNotifications(u, { filter: 'unread' }).items.some((n) => n.id === ids[0]), false);
  const fb = S.updateNotificationFeedback(u, ids[1], { feedback: 'dismissed' });
  assert.ok(fb.read_at && fb.feedback === 'dismissed');
  const sn = S.updateNotificationFeedback(u, ids[2], { snoozed_until: new Date(Date.now() + 3600_000).toISOString() });
  assert.equal(sn.read_at, null);
  assert.equal(S.listNotifications(u).items.some((n) => n.id === ids[2]), false, 'snooze 到期前不显示');
  assert.equal(S.listNotifications(u, { filter: 'handled' }).items.length, 2);
  const all = S.markAllNotificationsRead(u, { category: 'care' });
  assert.ok(all.count >= 1);
  assert.equal(S.countConsecutiveUnreadInCategory(u, 'care'), 0);
  assert.equal(S.countPushedToday(u), 0);
  assert.equal(S.lastPushedAtInCategory(u, 'task'), null);
  const sent = S.setNotificationPushState(ids[3], { push_status: 'sent', pushed_at: new Date().toISOString() });
  assert.equal(sent.push_status, 'sent');
  assert.equal(S.countPushedToday(u), 1);
  assert.equal(S.countPushedToday(u, { excludeCategories: ['task'] }), 0);
});

test('放着的、忽略了的：各读得到各的；忽略能撤回来，每一下都推一声', () => {
  const u = 'u_put_away';
  const make = (title, more = {}) => S.createNotification({ userId: u, type: 'task_remind', title, ...more }).id;
  const [later, gone, plain, expired] = [make('稍后'), make('忽略'), make('没动过'), make('过期了', { expiresAt: '2000-01-01T00:00:00.000Z' })];
  const seen = [];
  const off = events.on('kernel.notice_changed', (p) => seen.push(p));
  const inHour = new Date(Date.now() + 3600_000).toISOString();
  S.updateNotificationFeedback(u, later, { snoozed_until: inHour });
  S.updateNotificationFeedback(u, expired, { snoozed_until: inHour });
  S.updateNotificationFeedback(u, gone, { feedback: 'dismissed' });
  assert.equal(seen.filter((p) => p.user_id === u && p.kind === 'notification').length, 3);

  const idsOf = (filter) => S.listNotifications(u, { filter }).items.map((n) => n.id);
  assert.deepEqual(idsOf('snoozed'), [later], '过期的不算，没动过的不算');
  assert.deepEqual(idsOf('handled'), [gone]);
  assert.deepEqual(idsOf('unread'), [plain]);

  const back = S.updateNotificationFeedback(u, gone, { feedback: null });
  assert.deepEqual([back.feedback, back.feedback_at, back.read_at], [null, null, null]);
  S.updateNotificationFeedback(u, later, { feedback: null, snoozed_until: null });
  off();
  assert.deepEqual(idsOf('unread').sort(), [later, gone, plain].sort());
  assert.deepEqual([idsOf('snoozed'), idsOf('handled')], [[], []]);
  S.updateNotificationFeedback(u, later, { snoozed_until: new Date(Date.now() - 1000).toISOString() });
  assert.deepEqual(idsOf('snoozed'), [], '到点了就不算放着');
});

test('推送设备：upsert 幂等、换账号防串号、连续失败 5 次自动禁用、成功归零', () => {
  const d1 = S.upsertPushDevice({ userId: 'ua', channel: 'expo', credentials: { token: 'ExponentPushToken[x]' }, deviceId: 'dev-1', platform: 'ios' });
  const d1b = S.upsertPushDevice({ userId: 'ua', channel: 'expo', credentials: { token: 'ExponentPushToken[y]' }, deviceId: 'dev-1', platform: 'ios' });
  assert.equal(d1b.id, d1.id);
  assert.equal(S.listActivePushDevices('ua').length, 1);
  assert.equal(S.disablePushDevicesOfOtherUsers('dev-1', 'ub').count, 1, 'B 登录同一台手机，A 的行禁用');
  assert.equal(S.listActivePushDevices('ua').length, 0);
  const d2 = S.upsertPushDevice({ userId: 'ub', channel: 'expo', credentials: {}, deviceId: 'dev-1' });
  for (let i = 0; i < 4; i++) assert.equal(S.recordPushDeviceFailure(d2.id).disabled_at, null);
  assert.equal(S.recordPushDeviceFailure(d2.id).disable_reason, 'fail_threshold');
  const d3 = S.upsertPushDevice({ userId: 'ub', channel: 'desktop', credentials: {}, deviceId: 'mac-1' });
  S.recordPushDeviceFailure(d3.id);
  assert.equal(S.recordPushDeviceSuccess(d3.id).fail_count, 0);
  assert.deepEqual(S.findActivePushDevice('ub', 'mac-1', 'desktop').id, d3.id);
  assert.equal(S.disablePushDevicesByDeviceId('ub', 'mac-1', 'logout').count, 1);
  assert.equal(S.findActivePushDevice('ub', 'mac-1', 'desktop'), null);
});

test('投递审计与桌面拉取：pending_pull → 携通知本体；已读 skipped_read、孤儿 orphaned；ack 幂等并双校验归属', () => {
  const u = 'u_desk';
  const dev = S.upsertPushDevice({ userId: u, channel: 'desktop', credentials: {}, deviceId: 'mac-9' });
  const n1 = S.createNotification({ userId: u, type: 'task_remind', title: 'one' });
  const n2 = S.createNotification({ userId: u, type: 'task_remind', title: 'two' });
  const n3 = S.createNotification({ userId: 'other', type: 'task_remind', title: 'not mine' });
  const r1 = S.createNotificationDelivery({ notificationId: n1.id, deviceId: dev.id, channel: 'desktop', status: 'pending_pull' });
  const r2 = S.createNotificationDelivery({ notificationId: n2.id, deviceId: dev.id, channel: 'desktop', status: 'pending_pull' });
  const r3 = S.createNotificationDelivery({ notificationId: n3.id, deviceId: dev.id, channel: 'desktop', status: 'pending_pull' });
  S.markNotificationRead(u, n2.id);
  const pending = S.listPendingDesktopDeliveries(u, dev.id);
  assert.deepEqual(pending.map((p) => p.delivery.id), [r1.id]);
  assert.equal(S.updateNotificationDelivery(r2.id, {}).status, 'skipped_read');
  assert.equal(S.updateNotificationDelivery(r3.id, {}).status, 'orphaned');
  assert.equal(S.ackDesktopDeliveries(u, dev.id, [r1.id, r2.id, 'nope']).count, 1);
  assert.equal(S.ackDesktopDeliveries(u, dev.id, [r1.id]).count, 0, '重复 ack 计 0');
  assert.equal(S.updateNotificationDelivery(r1.id, { status: 'delivered' }).status, 'delivered');
});

test('删号：先经 wipe 级联清投递行，再按 ownerKey 删通知与设备；别人的不动', async () => {
  const u = 'u_wipe';
  const dev = S.upsertPushDevice({ userId: u, channel: 'desktop', credentials: {}, deviceId: 'mac-w' });
  const n = S.createNotification({ userId: u, type: 'task_remind', title: 'bye' });
  S.createNotificationDelivery({ notificationId: n.id, deviceId: dev.id, channel: 'desktop', status: 'pending_pull' });
  const keep = S.createNotification({ userId: 'u_keep', type: 'task_remind', title: 'stay' });
  const removed = await S.wipeUser(u);
  assert.deepEqual(removed.modules.notify, { notificationDeliveries: 1 });
  assert.equal(removed.notifications, 1);
  assert.equal(removed.pushDevices, 1);
  assert.equal(S.getNotification(u, n.id), null);
  assert.equal(S.getNotification('u_keep', keep.id)?.id, keep.id);
  const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'store.json'), 'utf8'));
  assert.equal(raw.notificationDeliveries.filter((d) => d.notification_id === n.id).length, 0);
});

test('工单取证（ops，11-17）：listPushDevicesOf 按人列全部设备（含已停用）、不带 credentials；门面 notify.listFor / devicesOf 回数组', async () => {
  S.upsertPushDevice({ userId: 'ev1', channel: 'expo', credentials: { token: 'ExponentPushToken[x]' }, deviceId: 'd1', platform: 'ios', appVersion: '1.9.0', locale: 'zh' });
  S.upsertPushDevice({ userId: 'ev1', channel: 'expo', credentials: { token: 'ExponentPushToken[y]' }, deviceId: 'd2', platform: 'android' });
  S.upsertPushDevice({ userId: 'ev2', channel: 'expo', credentials: { token: 'ExponentPushToken[z]' }, deviceId: 'd3' });
  S.disablePushDevicesByDeviceId('ev1', 'd2', 'logout');
  const rows = S.listPushDevicesOf('ev1');
  assert.deepEqual(rows.map((d) => d.platform).sort(), ['android', 'ios']);
  assert.ok(rows.every((d) => !('credentials' in d)), '不带推送令牌');
  assert.equal(rows.find((d) => d.platform === 'android').disable_reason, 'logout', '已停用的也列出来');
  assert.deepEqual(S.listPushDevicesOf('nobody'), []);
  S.createNotification({ userId: 'ev1', type: 'task_remind', title: 't' });
  const { createKernel } = await import('../../index.mjs');
  const k = await createKernel({ requireDataDir: false });
  assert.equal(k.notify.listFor('ev1', { limit: 5 }).length >= 1, true);
  assert.deepEqual(k.notify.devicesOf('nobody'), []);
  assert.equal(k.notify.devicesOf('ev1').length, 2);
});
