// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/kernel/notify 的公开面：按 core/kernel/contract/public.json 原名导出（实测别的模块今天拿走的符号）。
 * 子模块内部文件可以互相 import；别的模块只许从这里拿。要加导出先加进 public.json 的口径。
 */
export { isExpoPushToken } from './expo-push.client.mjs';
export { applyNotificationPrefsPatch, quietHoursStatus, resolveNotificationPrefs } from './notification-prefs.mjs';
export { notify, resolveLang, serializeNotification } from './notification.service.mjs';
export { collapseIdOf, collectDesktopPending, enqueuePush, nextWorkWindow, registerPushWorkers } from './push-delivery.service.mjs';
// 两份路由工厂同名 createRoutes，公开面各取一名（组合根按名装；11-03 手加，口径外）
export { createRoutes as createNotificationsRoutes } from './notifications.routes.mjs';
export { createRoutes as createPushRoutes } from './push.routes.mjs';
// 内核自己的切片与纯规则（11-03 手加，口径外）：切片装进引擎；纯规则给 tasks 这类只要「未来会响什么」的模块（不带 store）
export { registerNotifyStoreSlice, categoryForType, notificationHidden, toLegacyProactive, collections as NOTIFY_COLLECTIONS } from './store.slice.mjs';
export { NOTIFICATION_PREF_CATEGORIES, DEFAULT_NOTIFICATION_PREFS, availableNotificationCategories, normalizeNotificationPrefs, mergeNotificationPrefsPatch, minutesOfDayInTz } from './notification-prefs.mjs';
export { collapseIdForDedupKey, collapseIdForGroup, collapseKeyFor, actionSetOf, lineKindOf, isLineMuted } from './push-delivery.service.mjs';
