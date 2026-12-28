// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Notification domain service (通知域单入口)。。
 *
 * notify() 是所有"系统消息"的统一写入口：解析账号语言 → 落库（可去重）→
 * （P1 起）决定并入队推送。原则：收件箱恒写、推送尽力。
 *
 * 生成层四个 agent 因 DI 隔离仍通过注入的
 * store.createProactiveMessage 写入——那是本服务同一张 notifications 表的
 * back-compat shim。非 agent 事件（账户 / 访客 / 广播 / daily_plan 双写）走 notify()。
 */

import { Store } from '../store/index.mjs';
import { normalizeLang } from '../platform/language.mjs';
import { decidePush, enqueuePush } from './push-delivery.service.mjs';
import { notificationGroup } from './notification-group.mjs';

// 引擎按需取（内核规矩 3：import 期不碰有状态的东西；引擎提纯期间 Store() 还是占位，调用即抛）。
let _store = null;
const store = () => (_store ??= Store());

// 类目清单（与 store.categoryForType 输出、schema.sql、偏好矩阵保持一致）。
// world＝Gedo 分身世界（只有「停下等你」「走完了」两句，正文出自家里的模板；所有世界合计每人每天一条推送）
export const NOTIFICATION_CATEGORIES = [
  'brief', 'task', 'stuck', 'care', 'reflection', 'memory', 'visitor', 'account', 'system', 'world',
  'opening', // 智伴先开口
];

/** 账号语言（未设置/非法回落 en，见 i18n-default-en-principle）。*/
export function resolveLang(userId) {
  try { return normalizeLang(store().getSettings(userId)?.language); }
  catch { return 'en'; }
}

/**
 * 写一条通知（系统消息统一入口）。
 *
 * @param {string} userId
 * @param {object} spec
 * @param {string}  spec.category   brief|stuck|care|reflection|memory|visitor|account|system
 * @param {string}  spec.type       细粒度类型（daily_plan|care_emotion|…）
 * @param {string}  spec.title
 * @param {string}  [spec.body]
 * @param {object}  [spec.payload]  { route, params, ref:{type,id} } — 供 deeplink
 * @param {string}  [spec.payload.conversation_id] 通知指向的对话（深链两端只认这个键）
 * @param {string}  [spec.payload.line] **内核 ↔ 模块的契约**：带了 conversation_id 就一并写明它属于哪条线——
 *                                   'role'＝和角色开的对话（线级通知开关按那个角色的线行判，可再带 role_id）；
 *                                   'main' / 'chat' / 不带＝开关看对话行自己。投递不 import 对话模块，只读这个字段
 *                                   （push-delivery.service 的 lineKindOf / isLineMuted）
 * @param {string}  [spec.dedupKey] 同 user 唯一，去重（防 cron 双调度 / 重投）
 * @param {string}  [spec.collapseKey] 同一件事的几条通知共用一个：推送在通知栏里后一条顶掉前一条。
 *                                   只管推送，不管收件箱——每条照样各进各的（去重只看 dedupKey）。
 *                                   省略则按类目的老规矩（见 push-delivery.service 的 collapseKeyFor）
 * @param {string}  [spec.pushActions] 推送上挂哪一组动作按钮：省略＝跟类目走；'none'＝不挂
 * @param {string}  [spec.expiresAt] ISO；过期后不计未读、默认不返回
 * @param {boolean} [spec.sensitive] true → 推送走通用文案锁屏不泄露正文
 * @param {string}  [spec.language]  省略则按账号语言解析
 * @param {boolean} [spec.push]      false＝只进收件箱、不走推送决策（落 push_status:'skipped'、skip_reason:'inbox_only'，
 *                                   客服证据面板看得出「不是没推成，是本来就不推」）。缺省 true
 * @returns 通知记录（去重命中时带 _deduped:true）
 */
export function notify(userId, {
  category, type, title, body = '', payload = {},
  dedupKey = null, collapseKey = null, pushActions = null,
  expiresAt = null, sensitive = false, language = null, push = true,
} = {}) {
  if (!userId) throw new Error('notify: userId required');
  const ntf = store().createNotification({
    userId, category, type, title, body, payload,
    dedupKey, collapseKey, pushActions, expiresAt, sensitive,
    language: language || resolveLang(userId),
  });

  // 去重命中 = 已有记录（可能已推过），不再走投递决策。
  if (ntf._deduped) return ntf;

  if (push === false) {
    const patch = { push_status: 'skipped', skip_reason: 'inbox_only', defer_reason: null, deferred_until: null };
    try { store().setNotificationPushState(ntf.id, patch); } catch { /* 落不上状态不影响通知本体 */ }
    return Object.assign(ntf, patch);
  }

  // 推送尽力：决策/入队失败只降级为"仅收件箱"，绝不影响通知本体。
  // 决策管线（§6.1）：偏好矩阵 → 静默时段(defer/skip 分流) → 日上限。
  try {
    const decision = decidePush(userId, ntf);
    if (decision.action === 'send' || decision.action === 'defer') {
      // defer = 静默时段/工作时段顺延，startAfter 到时段结束（pg-boss 原生 / 内存 setTimeout）。
      const opts = decision.action === 'defer' ? { startAfter: decision.at } : {};
      // enqueuePush 的同步前缀已把 store 置 pending；镜像到返回对象。
      enqueuePush(ntf, opts).catch(e => console.warn(`[notify] enqueue push failed for ${ntf.id}:`, e?.message));
      ntf.push_status = 'pending';
      // 判定原因落库（P0-1）。此前 decision.reason 在这里被整个丢掉，于是
      // 「我没收到提醒」这类报障永远查不出原因 —— 客服中心的证据面板全靠这两列。
      // **顺延不是跳过**：defer 单独一组字段，且把 skip_reason 显式清空（重投场景）。
      const deferPatch = decision.action === 'defer'
        ? { defer_reason: decision.reason || null, deferred_until: decision.at ? new Date(decision.at).toISOString() : null }
        : { defer_reason: null, deferred_until: null };
      store().setNotificationPushState(ntf.id, { skip_reason: null, ...deferPatch });
      Object.assign(ntf, deferPatch, { skip_reason: null });
    } else {
      const patch = {
        push_status: 'skipped',
        skip_reason: decision.reason || null,
        defer_reason: null,
        deferred_until: null,
      };
      store().setNotificationPushState(ntf.id, patch);
      Object.assign(ntf, patch);
    }
  } catch (e) {
    console.warn(`[notify] push decision failed for ${ntf.id}:`, e?.message);
  }

  return ntf;
}

/** 收件箱序列化（新客户端形状）。read 由 read_at 派生。 */
export function serializeNotification(n) {
  if (!n) return null;
  return {
    id:            n.id,
    category:      n.category,
    type:          n.type,
    // 等你 / 动态：铃铛红点只算 needs_you。
    group:         notificationGroup(n),
    title:         n.title,
    body:          n.body,
    payload:       n.payload || {},
    read:          Boolean(n.read_at),
    feedback:      n.feedback || null,
    snoozed_until: n.snoozed_until || null,
    sensitive:     Boolean(n.sensitive),
    created_at:    n.created_at,
    expires_at:    n.expires_at || null,
  };
}

export default { notify, resolveLang, serializeNotification, NOTIFICATION_CATEGORIES };
