// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * notifications 域路由（架构升级方案 v2 B2 试点批：8 条）。
 *
 * 从 server.mjs 注册表块逐字搬出；只改了依赖来源（ctx）与 CareAgent 的加载方式
 * （经 ctx.agents.loadCareAgent，深路径 import 留在组合根）。搬迁纪律见 ../README.md。
 */
import { serializeNotification } from './notification.service.mjs';
import { enqueuePush } from './push-delivery.service.mjs';
import {
  resolveNotificationPrefs, applyNotificationPrefsPatch, availableNotificationCategories,
} from './notification-prefs.mjs';

/** @param {import('../http/route-context.mjs').RouteContext} ctx */
export function createRoutes(ctx) {
  const { store, sendJson, corsHeaders, readJsonBody, agents } = ctx;
  return [
  // ── 通知偏好（PUSH plan §5.3）──────────────────────────────────────────────
  {
    method: 'GET', path: '/v1/notifications/prefs',
    // available_categories：设置页只给这些类目露开关（生产者已停掉的不露，偏好照存）。
    handler: (req, res, { user }) => sendJson(res, 200, {
      prefs: resolveNotificationPrefs(user.id),
      available_categories: availableNotificationCategories(process.env, { userId: user.id }),
    }, corsHeaders()),
  },
  {
    method: 'PATCH', path: '/v1/notifications/prefs',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const prefs = applyNotificationPrefsPatch(user.id, body);
      return sendJson(res, 200, { ok: true, prefs }, corsHeaders());
    },
  },

  // ── 通知域（Notifications, 系统消息统一收件箱）见 PUSH plan §5.1 ────────────
  {
    method: 'GET', path: '/v1/notifications',
    handler: (req, res, { u, user }) => {
      const rawFilter = u.searchParams.get('filter');
      const filter   = rawFilter === 'unread' ? 'unread' : rawFilter === 'handled' ? 'handled' : 'all';
      const days     = Number(u.searchParams.get('days')) || 7;
      const category = u.searchParams.get('category') || null;
      const cursor   = u.searchParams.get('cursor') || null;
      const limit    = Number(u.searchParams.get('limit')) || 20;
      const { items, next_cursor, unread_count } =
        store.listNotifications(user.id, { filter, category, cursor, limit, days });
      return sendJson(res, 200, {
        items: items.map(serializeNotification), next_cursor, unread_count,
      }, corsHeaders());
    },
  },
  {
    method: 'GET', path: '/v1/notifications/unread-count',
    handler: (req, res, { user }) => sendJson(res, 200, { count: store.countUnreadNotifications(user.id) }, corsHeaders()),
  },
  {
    method: 'POST', path: '/v1/notifications/read-all',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      const category = body && !body.__parse_error ? (body.category || null) : null;
      const { count } = store.markAllNotificationsRead(user.id, { category });
      return sendJson(res, 200, { ok: true, count }, corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/notifications/:id/read',
    handler: (req, res, { params, user }) => {
      const updated = store.markNotificationRead(user.id, params.id);
      if (!updated) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      return sendJson(res, 200, { ok: true, notification: serializeNotification(updated) }, corsHeaders());
    },
  },
  {
    // 通知动作条的「推迟」：服务端延时重投同一条推送。
    // 为什么不让客户端排本地通知：手机此刻可能正要熄屏/掉线，而服务端重投在
    // 表/手机任一端离线时都还在。已读态不动——用户推迟的是提醒，不是读过了。
    method: 'POST', path: '/v1/notifications/:id/snooze',
    handler: async (req, res, { params, user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      // 上限 24h：更久的「推迟」实质是改期，该去任务里改 remind_at。
      const minutes = Math.min(Math.max(Math.round(Number(body.minutes) || 15), 1), 24 * 60);
      const ntf = store.getNotification(user.id, params.id);
      if (!ntf) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      const until = new Date(Date.now() + minutes * 60_000).toISOString();
      // snoozed_until 让它暂时离开收件箱与未读数，到点自动重现（既有语义）。
      const updated = store.updateNotificationFeedback(user.id, ntf.id, { snoozed_until: until });
      // 重投：enqueuePush 的同步前缀把 push_status 拨回 pending，绕开
      // deliverNotification 的 already_sent 幂等闸。失败只降级为"到点在收件箱里"。
      enqueuePush({ ...ntf, snoozed_until: until }, { startAfter: new Date(until) })
        .catch(e => console.warn(`[notify] snooze re-enqueue failed for ${ntf.id}:`, e?.message));
      return sendJson(res, 200, {
        ok: true, snoozed_until: until, notification: serializeNotification(updated),
      }, corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/notifications/:id/feedback',
    handler: async (req, res, { params, user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const allowed = ['accepted', 'dismissed', 'snoozed'];
      if (!allowed.includes(body.feedback)) {
        return sendJson(res, 400, { error: `feedback must be one of: ${allowed.join(', ')}` }, corsHeaders());
      }
      // snooze 只设 snoozed_until（到期后重现为未读）；accepted/dismissed 记 feedback 并置读。
      const patch = body.feedback === 'snoozed'
        ? { snoozed_until: new Date(Date.now() + (body.snooze_minutes ?? 60) * 60_000).toISOString() }
        : { feedback: body.feedback };
      const updated = store.updateNotificationFeedback(user.id, params.id, patch);
      if (!updated) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      // 被 dismiss 时通知 CareAgent 记录 procedural_rule（与旧 /v1/proactive 反馈一致）。
      if (body.feedback === 'dismissed' && updated.type?.startsWith('care_')) {
        const { recordCareDismiss } = await agents.loadCareAgent();
        await recordCareDismiss(user.id, updated.type.replace('care_', ''), store).catch(() => {});
      }
      return sendJson(res, 200, { ok: true, notification: serializeNotification(updated) }, corsHeaders());
    },
  },
  ];
}
