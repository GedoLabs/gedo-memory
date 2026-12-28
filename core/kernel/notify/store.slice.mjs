// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 内核自己的切片：通知收件箱、推送设备、投递审计。
 * 这是内核唯一一组自有数据——通知与投递是机制，谁发通知由模块决定（notification.service 的 notify()）。
 * createKernel() 起动时 registerStoreSlice('notify', …)；raw: true 是因为方法体按旧 readStore / writeStore 写法原样搬（内核自己的切片允许）。
 *
 * 去重纪律（tasks 车道 11-03 点名）：createNotification 按 (user_id, dedup_key) 去重、命中回既有记录 + _deduped:true——
 * 工作单的启动清扫靠它挡住「通知发了、状态没写回、进程又没了」的重发。改这里前先看 test/notify/store-slice.test.mjs。
 */
import { notificationGroup } from './notification-group.mjs';
import { noticeChanged } from '../events/live-bus.mjs';

export const collections = Object.freeze({
  notifications: { ownerKey: 'user_id', seal: 'sealed', tier: 'semantic', sealed: ['title', 'body', 'payload'] },
  pushDevices: { ownerKey: 'user_id', seal: 'plain', why: '设备凭据是推送通道的 token，不是用户内容；删号随 ownerKey 删' },
  // 投递行只有 notification_id，没有 user_id：删号时经 wipe 按通知 id 级联（旧 wipeUser 的 notificationDeliveries 一段）
  notificationDeliveries: { shared: true, why: '按 notification_id 级联，没有 user_id；wipe 钩子清孤儿', seal: 'plain' },
});

// 细粒度 type → 类目。类目决定推送默认与偏好开关。
const NOTIFICATION_CATEGORY_BY_TYPE = {
  daily_plan: 'brief',
  stuck_reflexion: 'stuck',
  care_date_reminder: 'care',
  care_emotion: 'care',
  care_silence: 'care',
  reflector_week: 'reflection',
  reflector_month: 'reflection',
  task_remind: 'task',
  task_cron_result: 'task',
  // 维度失衡提醒归 care：计入「每日 ≤2 条主动消息」的上限、出现在主动消息列表里；落进 system 就绕开了日上限
  balance_nudge: 'care',
};

export function categoryForType(type) {
  if (NOTIFICATION_CATEGORY_BY_TYPE[type]) return NOTIFICATION_CATEGORY_BY_TYPE[type];
  if (typeof type === 'string' && type.startsWith('care_')) return 'care';
  if (typeof type === 'string' && type.startsWith('reflector_')) return 'reflection';
  if (typeof type === 'string' && type.startsWith('task_')) return 'task';
  return 'system';
}

// 是否对用户隐藏：过期，或被 snooze 到未来。读状态另由 read_at 判定。
export function notificationHidden(n, now) {
  if (n.expires_at && new Date(n.expires_at) <= now) return true;
  if (n.snoozed_until && new Date(n.snoozed_until) > now) return true;
  return false;
}

/** 通知记录 → 旧 proactive 形状（user_id→userId），供 legacy 端点 / 客户端。 */
export function toLegacyProactive(n) {
  if (!n) return n;
  return { id: n.id, userId: n.user_id, type: n.type, title: n.title, body: n.body, payload: n.payload, feedback: n.feedback, snoozed_until: n.snoozed_until, created_at: n.created_at };
}

const rid = (p) => `${p}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

export function methods(s) {
  const readStore = s.read;
  const writeStore = s.write;

  // 写一条通知（可选 dedupKey 去重；命中返回既有记录 + _deduped:true）。
  function insertNotification(spec) {
    const uid = spec.userId || spec.user_id;
    const dedupKey = spec.dedupKey || spec.dedup_key || null;
    const st = readStore();
    if (!Array.isArray(st.notifications)) st.notifications = [];
    if (dedupKey) {
      const dup = st.notifications.find((n) => n.user_id === uid && n.dedup_key === dedupKey);
      if (dup) return { ...dup, _deduped: true };
    }
    const now = new Date().toISOString();
    const ntf = {
      id: rid('ntf'),
      user_id: uid,
      category: spec.category || categoryForType(spec.type),
      type: spec.type || 'generic',
      title: String(spec.title || '').slice(0, 100),
      body: String(spec.body || '').slice(0, 500),
      payload: spec.payload || {},
      language: spec.language || null,
      dedup_key: dedupKey,
      // 折叠键与动作条只管推送长什么样，不参与去重
      collapse_key: spec.collapseKey || spec.collapse_key || null,
      push_actions: spec.pushActions || spec.push_actions || null,
      sensitive: Boolean(spec.sensitive),
      read_at: null,
      feedback: null,
      feedback_at: null,
      snoozed_until: null,
      expires_at: spec.expiresAt || spec.expires_at || null,
      push_status: 'n/a',
      skip_reason: null,
      defer_reason: null,
      deferred_until: null,
      pushed_at: null,
      created_at: now,
    };
    st.notifications.push(ntf);
    writeStore(st);
    noticeChanged(uid, 'notification');
    return { ...ntf };
  }

  const unreadNeedsYou = (st, userId, now) => (st.notifications || []).filter((n) =>
    n.user_id === userId && !n.read_at && !notificationHidden(n, now) && notificationGroup(n) === 'needs_you').length;

  return {
    createNotification(spec) { return insertNotification(spec || {}); },

    findNotificationByDedupKey(userId, dedupKey) {
      if (!dedupKey) return null;
      const st = readStore();
      const n = (st.notifications || []).find((x) => x.user_id === userId && x.dedup_key === dedupKey);
      return n ? { ...n } : null;
    },

    getNotification(userId, id) {
      const st = readStore();
      const n = (st.notifications || []).find((x) => x.id === id && x.user_id === userId);
      return n ? { ...n } : null;
    },

    /** 铃铛红点 / 角标：只数 needs_you 且未读的。 */
    countUnreadNotifications(userId) { return unreadNeedsYou(readStore(), userId, new Date()); },

    listNotifications(userId, { filter = 'all', category = null, cursor = null, limit = 20, days = 7 } = {}) {
      const st = readStore();
      const now = new Date();
      const lim = Math.max(1, Math.min(100, Number(limit) || 20));
      const handledSince = filter === 'handled' ? now.getTime() - Math.max(1, Math.min(30, Number(days) || 7)) * 86400000 : 0;
      const rows = (st.notifications || []).filter((n) => {
        if (n.user_id !== userId) return false;
        if (filter === 'handled') {
          if (!n.read_at && !n.feedback) return false;
          return new Date(n.feedback_at || n.read_at || 0).getTime() >= handledSince;
        }
        // snoozed：放着、还没到点的（别的几种读法都看不见它）
        if (filter === 'snoozed') return !!n.snoozed_until && new Date(n.snoozed_until) > now && !(n.expires_at && new Date(n.expires_at) <= now);
        if (notificationHidden(n, now)) return false;
        if (category && n.category !== category) return false;
        if (filter === 'unread' && n.read_at) return false;
        return true;
      }).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
      let startIdx = 0;
      if (cursor) { const i = rows.findIndex((n) => n.id === cursor); if (i >= 0) startIdx = i + 1; }
      const page = rows.slice(startIdx, startIdx + lim);
      const hasMore = startIdx + lim < rows.length;
      return { items: page.map((n) => ({ ...n })), next_cursor: hasMore ? (page[page.length - 1]?.id ?? null) : null, unread_count: unreadNeedsYou(st, userId, now) };
    },

    markNotificationRead(userId, id) {
      const st = readStore();
      const n = (st.notifications || []).find((x) => x.id === id && x.user_id === userId);
      if (!n) return null;
      if (!n.read_at) { n.read_at = new Date().toISOString(); writeStore(st); noticeChanged(userId, 'notification'); }
      return { ...n };
    },

    /** 按去重键标已读（tasks 车道 11-03 点名：目标收尾问题答了之后把「等你」那条收掉）；没有回 null。 */
    markNotificationReadByDedupKey(userId, dedupKey) {
      if (!dedupKey) return null;
      const st = readStore();
      const n = (st.notifications || []).find((x) => x.user_id === userId && x.dedup_key === dedupKey);
      if (!n) return null;
      if (!n.read_at) { n.read_at = new Date().toISOString(); writeStore(st); noticeChanged(userId, 'notification'); }
      return { ...n };
    },

    markAllNotificationsRead(userId, { category = null } = {}) {
      const st = readStore();
      const now = new Date().toISOString();
      let count = 0;
      for (const n of (st.notifications || [])) {
        if (n.user_id !== userId || n.read_at) continue;
        if (category && n.category !== category) continue;
        n.read_at = now; count++;
      }
      if (count) { writeStore(st); noticeChanged(userId, 'notification'); }
      return { count };
    },

    // feedback: 'accepted'|'dismissed' 视为已读；snooze 只设 snoozed_until（到期后重现为未读）；
    // feedback: null 是把忽略撤回来，重新算没读过（12-24「等你确认」的「放回来」）。
    updateNotificationFeedback(userId, id, { feedback, snoozed_until } = {}) {
      const st = readStore();
      const n = (st.notifications || []).find((x) => x.id === id && x.user_id === userId);
      if (!n) return null;
      const now = new Date().toISOString();
      if (feedback !== undefined) { n.feedback = feedback; n.feedback_at = feedback === null ? null : now; }
      if (feedback === null) n.read_at = null;
      if (snoozed_until !== undefined) n.snoozed_until = snoozed_until;
      if ((feedback === 'accepted' || feedback === 'dismissed') && !n.read_at) n.read_at = now;
      writeStore(st);
      noticeChanged(userId, 'notification');
      return { ...n };
    },

    // 忽略退避：该类目从最新往回数、连续未读的条数（excludeId 排除正在决策的这条）。
    countConsecutiveUnreadInCategory(userId, category, { excludeId = null } = {}) {
      const st = readStore();
      const rows = (st.notifications || []).filter((n) => n.user_id === userId && n.category === category && n.id !== excludeId)
        .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      let n = 0;
      for (const row of rows) { if (row.read_at) break; n++; }
      return n;
    },

    lastPushedAtInCategory(userId, category) {
      const st = readStore();
      let latest = null;
      for (const n of (st.notifications || [])) {
        if (n.user_id !== userId || n.category !== category) continue;
        if (n.push_status !== 'sent' || !n.pushed_at) continue;
        if (!latest || n.pushed_at > latest) latest = n.pushed_at;
      }
      return latest;
    },

    countPushedToday(userId, { excludeCategories = [] } = {}) {
      const st = readStore();
      const today = new Date().toISOString().slice(0, 10);
      const excluded = new Set(excludeCategories);
      return (st.notifications || []).filter((n) => n.user_id === userId && n.push_status === 'sent' && (n.pushed_at || '').startsWith(today) && !excluded.has(n.category)).length;
    },

    // ── 推送设备 ──
    upsertPushDevice({ userId, channel, credentials, deviceId, platform, appVersion, locale, badge = null }) {
      const st = readStore();
      if (!Array.isArray(st.pushDevices)) st.pushDevices = [];
      const now = new Date().toISOString();
      let d = st.pushDevices.find((x) => x.user_id === userId && x.device_id === deviceId);
      if (!d) { d = { id: rid('pd'), user_id: userId, device_id: deviceId, created_at: now }; st.pushDevices.push(d); }
      Object.assign(d, { channel, credentials: credentials || {}, platform: platform || null, app_version: appVersion || null, locale: locale || null, badge: badge || null, last_seen_at: now, disabled_at: null, disable_reason: null, fail_count: 0, updated_at: now });
      writeStore(st);
      return { ...d };
    },

    /**
     * 某人的全部推送设备（含已停用），**不含 credentials**——形状同旧 store.listAllPushDevices 的一行（工单取证用；
     * 旧方法列全表再在调用方按人筛，这里直接按人筛）。
     */
    listPushDevicesOf(userId) {
      const st = readStore();
      return (st.pushDevices || []).filter((d) => d.user_id === userId).map((d) => ({
        id: d.id, user_id: d.user_id, channel: d.channel, platform: d.platform || null, app_version: d.app_version || null,
        locale: d.locale || null, last_seen_at: d.last_seen_at || null, disabled_at: d.disabled_at || null,
        disable_reason: d.disable_reason || null, fail_count: d.fail_count || 0, created_at: d.created_at,
      }));
    },

    listActivePushDevices(userId, channel = null) {
      const st = readStore();
      return (st.pushDevices || []).filter((d) => d.user_id === userId && !d.disabled_at && (!channel || d.channel === channel)).map((d) => ({ ...d }));
    },

    findActivePushDevice(userId, deviceId, channel) {
      const st = readStore();
      const d = (st.pushDevices || []).find((x) => x.user_id === userId && x.device_id === deviceId && x.channel === channel && !x.disabled_at);
      return d ? { ...d } : null;
    },

    disablePushDevice(deviceRowId, reason) {
      const st = readStore();
      const d = (st.pushDevices || []).find((x) => x.id === deviceRowId);
      if (!d) return null;
      d.disabled_at = new Date().toISOString(); d.disable_reason = reason || 'unknown'; d.updated_at = d.disabled_at;
      writeStore(st);
      return { ...d };
    },

    disablePushDevicesByDeviceId(userId, deviceId, reason) {
      const st = readStore();
      const now = new Date().toISOString();
      let count = 0;
      for (const d of (st.pushDevices || [])) if (d.user_id === userId && d.device_id === deviceId && !d.disabled_at) { d.disabled_at = now; d.disable_reason = reason || 'logout'; d.updated_at = now; count++; }
      if (count) writeStore(st);
      return { count };
    },

    // 同设备换账号防串号：注册前禁用该 device_id 下其他账号的行
    disablePushDevicesOfOtherUsers(deviceId, exceptUserId, reason = 'account_switch') {
      const st = readStore();
      const now = new Date().toISOString();
      let count = 0;
      for (const d of (st.pushDevices || [])) if (d.device_id === deviceId && d.user_id !== exceptUserId && !d.disabled_at) { d.disabled_at = now; d.disable_reason = reason; d.updated_at = now; count++; }
      if (count) writeStore(st);
      return { count };
    },

    // 连续失败计数：≥5 自动禁用；成功归零
    recordPushDeviceFailure(deviceRowId) {
      const st = readStore();
      const d = (st.pushDevices || []).find((x) => x.id === deviceRowId);
      if (!d) return null;
      const now = new Date().toISOString();
      d.fail_count = (d.fail_count || 0) + 1;
      if (d.fail_count >= 5 && !d.disabled_at) { d.disabled_at = now; d.disable_reason = 'fail_threshold'; }
      d.updated_at = now;
      writeStore(st);
      return { ...d };
    },

    recordPushDeviceSuccess(deviceRowId) {
      const st = readStore();
      const d = (st.pushDevices || []).find((x) => x.id === deviceRowId);
      if (!d || !d.fail_count) return d ? { ...d } : null;
      d.fail_count = 0; d.updated_at = new Date().toISOString();
      writeStore(st);
      return { ...d };
    },

    setNotificationPushState(notificationId, { push_status, pushed_at, skip_reason, defer_reason, deferred_until } = {}) {
      const st = readStore();
      const n = (st.notifications || []).find((x) => x.id === notificationId);
      if (!n) return null;
      if (push_status !== undefined) n.push_status = push_status;
      if (pushed_at !== undefined) n.pushed_at = pushed_at;
      if (skip_reason !== undefined) n.skip_reason = skip_reason;
      if (defer_reason !== undefined) n.defer_reason = defer_reason;
      if (deferred_until !== undefined) n.deferred_until = deferred_until;
      writeStore(st);
      return { ...n };
    },

    // ── 投递审计 ──
    createNotificationDelivery({ notificationId, deviceId, channel, status, ticketId = null, error = null }) {
      const st = readStore();
      if (!Array.isArray(st.notificationDeliveries)) st.notificationDeliveries = [];
      const row = { id: rid('nd'), notification_id: notificationId, device_id: deviceId, channel, status, ticket_id: ticketId, error, created_at: new Date().toISOString() };
      st.notificationDeliveries.push(row);
      writeStore(st);
      return { ...row };
    },

    updateNotificationDelivery(deliveryId, { status, error } = {}) {
      const st = readStore();
      const row = (st.notificationDeliveries || []).find((x) => x.id === deliveryId);
      if (!row) return null;
      if (status !== undefined) row.status = status;
      if (error !== undefined) row.error = error;
      writeStore(st);
      return { ...row };
    },

    /** 桌面拉取通道：取该设备的 pending_pull 行并携通知本体；已读置 skipped_read、孤儿置 orphaned。 */
    listPendingDesktopDeliveries(userId, deviceRowId, limit = 20) {
      const st = readStore();
      const out = [];
      let dirty = false;
      for (const row of (st.notificationDeliveries || [])) {
        if (row.device_id !== deviceRowId || row.channel !== 'desktop' || row.status !== 'pending_pull') continue;
        const ntf = (st.notifications || []).find((n) => n.id === row.notification_id && n.user_id === userId);
        if (!ntf) { row.status = 'orphaned'; dirty = true; continue; }
        if (ntf.read_at) { row.status = 'skipped_read'; dirty = true; continue; }
        out.push({ delivery: { ...row }, ntf: { ...ntf } });
        if (out.length >= limit) break;
      }
      if (dirty) writeStore(st);
      return out;
    },

    /** 拉取回执：置 delivered（设备行 + 通知归属双校验；幂等）。 */
    ackDesktopDeliveries(userId, deviceRowId, deliveryIds) {
      const st = readStore();
      const wanted = new Set(deliveryIds || []);
      const now = new Date().toISOString();
      let count = 0;
      for (const row of (st.notificationDeliveries || [])) {
        if (!wanted.has(row.id) || row.device_id !== deviceRowId || row.channel !== 'desktop') continue;
        if (row.status !== 'pending_pull') continue;
        const ntf = (st.notifications || []).find((n) => n.id === row.notification_id);
        if (!ntf || ntf.user_id !== userId) continue;
        row.status = 'delivered'; row.delivered_at = now; count++;
      }
      if (count) writeStore(st);
      return { count };
    },
  };
}

/** 删号：投递行按这个人的通知 id 级联清掉（引擎随后按 ownerKey 删 notifications / pushDevices）。 */
export function wipe(s) {
  return (userId) => {
    const st = s.read();
    const mine = new Set((st.notifications || []).filter((n) => n.user_id === userId).map((n) => n.id));
    const before = (st.notificationDeliveries || []).length;
    st.notificationDeliveries = (st.notificationDeliveries || []).filter((d) => !mine.has(d.notification_id));
    const removed = before - st.notificationDeliveries.length;
    if (removed) s.write(st);
    return { notificationDeliveries: removed };
  };
}

/** 装进引擎（createKernel 起动时调；重复调幂等）。 */
export function registerNotifyStoreSlice(engine) {
  if (engine.registeredSlices().includes('notify')) return false;
  let raw = null;
  engine.registerStoreSlice('notify', { raw: true, collections, methods: (s) => { raw = s; return methods(s); }, wipe: (userId) => wipe(raw ?? engine.scoped('notify'))(userId) });
  return true;
}
