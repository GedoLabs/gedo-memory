// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * push 域路由（架构升级方案 v2 B2）：5 条，由 scripts/extract-domain-routes.mjs 从 server.mjs
 * 注册表块逐字搬出，只改依赖来源（ctx / 本包模块 import）。搬迁纪律见 ../README.md。
 */
import { isExpoPushToken } from './expo-push.client.mjs';
import { notify } from './notification.service.mjs';
import { collectDesktopPending } from './push-delivery.service.mjs';

/** @param {import('../http/route-context.mjs').RouteContext} ctx */
export function createRoutes(ctx) {
  const { store, sendJson, corsHeaders, readJsonBody } = ctx;
  return [
  // ── 推送设备注册（PUSH plan §5.2）──────────────────────────────────────────
  {
    method: 'PUT', path: '/v1/push/devices',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const { channel, credentials, device_id, platform, app_version, locale } = body;
      // webpush 渠道随 P0-D3 一并下线：投递环从未支持它，注册进来只会静默失联。
      if (!['expo', 'desktop'].includes(channel)) {
        return sendJson(res, 400, { error: 'channel must be expo|desktop (webpush not supported)' }, corsHeaders());
      }
      if (typeof device_id !== 'string' || device_id.length < 8 || device_id.length > 128) {
        return sendJson(res, 400, { error: 'device_id must be a stable install id (8-128 chars)' }, corsHeaders());
      }
      if (channel === 'expo' && !isExpoPushToken(credentials?.token)) {
        return sendJson(res, 400, { error: 'credentials.token must be an Expo push token' }, corsHeaders());
      }
      // 同设备换账号防串号（坑#12）：先禁用该 device_id 下其他账号的行。
      store.disablePushDevicesOfOtherUsers(device_id, user.id, 'account_switch');
      const device = store.upsertPushDevice({
        userId: user.id, channel, credentials, deviceId: device_id,
        platform: platform || null, appVersion: app_version || null, locale: locale || null,
        // 图标上写哪个数：'waiting'＝「等你确认」的数，别的一律当没说（没读的通知数，老 App 就是这样）
        badge: body.badge === 'waiting' ? 'waiting' : null,
      });
      return sendJson(res, 200, {
        ok: true,
        device: { id: device.id, device_id: device.device_id, channel: device.channel, last_seen_at: device.last_seen_at },
      }, corsHeaders());
    },
  },
  {
    method: 'DELETE', path: '/v1/push/devices/:deviceId',
    handler: (req, res, { u, params, user }) => {
      const reason = u.searchParams.get('reason') === 'user_disabled' ? 'user_disabled' : 'logout';
      const { count } = store.disablePushDevicesByDeviceId(user.id, params.deviceId, reason);
      return sendJson(res, 200, { ok: true, disabled: count }, corsHeaders());
    },
  },
  // ── 桌面拉取式投递────────────────────────────────
  // 偏好矩阵/静默 defer/日上限/敏感文案全在服务端投递环决策，客户端零重复实现；
  // 传输用拉取：worker 给 desktop 设备写 pending 行，壳的 webview 轮询取走并 ack。
  {
    method: 'GET', path: '/v1/push/desktop-pending',
    handler: (req, res, { u, user }) => {
      const device = store.findActivePushDevice(user.id, u.searchParams.get('device_id') || '', 'desktop');
      if (!device) return sendJson(res, 404, { error: 'device_not_registered' }, corsHeaders(req));
      return sendJson(res, 200, { items: collectDesktopPending(user.id, device.id) }, corsHeaders(req));
    },
  },
  {
    method: 'POST', path: '/v1/push/desktop-ack',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      const device = store.findActivePushDevice(user.id, String(body?.device_id || ''), 'desktop');
      if (!device) return sendJson(res, 404, { error: 'device_not_registered' }, corsHeaders(req));
      const ids = Array.isArray(body?.ids) ? body.ids.filter((x) => typeof x === 'string').slice(0, 100) : [];
      const { count } = store.ackDesktopDeliveries(user.id, device.id, ids);
      return sendJson(res, 200, { ok: true, acked: count }, corsHeaders(req));
    },
  },
  {
    method: 'POST', path: '/v1/push/test',
    handler: async (req, res, { user }) => {
      // dev 全开；生产仅白名单（提审演示：审核账号可即时触发一条推送，见坑#11）。
      const allowList = (process.env.PUSH_TEST_ALLOWED_EMAILS || '').split(',').map(s => s.trim()).filter(Boolean);
      if (process.env.NODE_ENV === 'production' && !allowList.includes(user.email)) {
        return sendJson(res, 403, { error: 'forbidden' }, corsHeaders());
      }
      const body = await readJsonBody(req);
      const ntf = notify(user.id, {
        category: 'system', type: 'push_test',
        title: (body && !body.__parse_error && body.title) || 'Test notification',
        body:  (body && !body.__parse_error && body.body)  || 'Push pipeline is working 🎉',
        payload: { route: '/pending' },
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      });
      return sendJson(res, 200, {
        ok: true,
        notification_id: ntf.id,
        push_status: ntf.push_status, // pending=已入队；skipped=被拦（看 devices 数）
        devices: store.listActivePushDevices(user.id, 'expo').length,
      }, corsHeaders());
    },
  },
  ];
}
