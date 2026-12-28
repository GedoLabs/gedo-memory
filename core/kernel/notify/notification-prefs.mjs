// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 通知偏好（PUSH plan §4.4，P2）。
 *
 * 唯一的默认形状定义处：store.getSettings 的 notification_prefs 桩为空对象，
 * 读取一律经 resolveNotificationPrefs()（存量深合并默认），写入一律经
 * applyNotificationPrefsPatch()（校验 + 深合并 + account 恒推兜底）。
 * 旧桩 {morning, checkin, evening} 无消费方，读取时直接忽略这三个键。
 *
 * in_app 恒 true 不落盘不可关——只存 push 维度。
 */

import { Store } from '../store/index.mjs';
import { FALLBACK_TIMEZONE } from '../platform/timezone.mjs';
import { getCloudHook } from '../platform/cloud-hooks.mjs';

// 引擎按需取（内核规矩 3：import 期不碰有状态的东西；引擎提纯期间 Store() 还是占位，调用即抛）。
let _store = null;
const store = () => (_store ??= Store());

export const NOTIFICATION_PREF_CATEGORIES = [
  'brief', 'task', 'stuck', 'care', 'reflection', 'memory', 'visitor', 'account', 'world', 'opening',
];

// system（运营广播）不进用户可配矩阵，默认推送，由 decidePush 的类目默认兜底。
export const DEFAULT_NOTIFICATION_PREFS = Object.freeze({
  push_enabled: true,
  categories: Object.freeze({
    brief:      Object.freeze({ push: true }),
    // 用户自己设的到点提醒——默认推，关掉就等于提醒功能失效（静默时段仍 defer）。
    task:       Object.freeze({ push: true }),
    stuck:      Object.freeze({ push: true }),
    care:       Object.freeze({ push: false }),  // 未决问①定案：默认仅应用内
    reflection: Object.freeze({ push: true }),
    memory:     Object.freeze({ push: false }),
    visitor:    Object.freeze({ push: true }),
    account:    Object.freeze({ push: true }),   // UI 置灰，不可关
    // Gedo 分身世界：「停下等你」「走完了」两句。世界没开（或冻结）时开关整行藏起来（见下）
    world:      Object.freeze({ push: true }),
    // 智伴先开口：当天没打开首页的，晚上推一条不带内容的
    opening:    Object.freeze({ push: true }),
  }),
  quiet_hours: Object.freeze({ enabled: true, start: '22:00', end: '08:00' }),
});

/**
 * 设置页给哪些类目露开关（GET /v1/notifications/prefs 的 available_categories）＝全部类目减去
 * **生产者已经停掉**的那几个。拨了也不会有任何动静的开关比不摆更糟：用户以为关掉了什么，或者
 * 在等一条永远不来的推送。只藏开关、不动偏好 —— 存量照读照合并，生产者恢复那天开关原样生效。
 *   brief —— 每日简报的定时推送关了（DAILY_BRIEF_ENABLED=false，见 daily-plan.service.mjs 顶部）
 *   stuck —— 唯一生产者 StuckDetector 已不排程（见 jobs/cron-triggers.mjs）
 *   care —— 最后一个生产者 BalanceAgent（维度沉默）2026-10-01 停了：同一件事已是简报里的发现⑤
 *   memory —— 从来没有生产者（PUSH plan 里「N 条记忆待确认」的 P2 汇总没做）
 *   world —— Gedo 分身世界没有一个在开（关、冻结、开源构建没有世界）时没有生产者（方案 §17.2 第 9 面）；
 *            可以传 userId：世界开着但这个人不在名单里，也不露
 *   opening —— 有生产者，但不在这张单子里：它的开关跟「智伴主动找你」摆在一起，露不露由 GET /v1/companion/opening 说
 */
export function availableNotificationCategories(env = process.env, { userId = null } = {}) {
  const retired = new Set(['stuck', 'care', 'memory', 'opening']);
  if (env.DAILY_BRIEF_ENABLED === 'false') retired.add('brief');
  let worldOpen = false;
  try { worldOpen = getCloudHook('worlds.notificationsOpen')?.(userId) === true; } catch { worldOpen = false; }
  if (!worldOpen) retired.add('world');
  return NOTIFICATION_PREF_CATEGORIES.filter((cat) => !retired.has(cat));
}

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 存量形状 → 完整形状（纯函数，读偏好的全部归一在这）：新形状部分深合并到默认之上；旧桩键与未知键忽略；account 恒推。 */
export function normalizeNotificationPrefs(stored) {
  if (!stored || typeof stored !== 'object') stored = {};
  const categories = {};
  for (const cat of NOTIFICATION_PREF_CATEGORIES) {
    const s = stored.categories?.[cat];
    categories[cat] = { push: typeof s?.push === 'boolean' ? s.push : DEFAULT_NOTIFICATION_PREFS.categories[cat].push };
  }
  categories.account = { push: true }; // 恒推，忽略任何存量改写
  const q = stored.quiet_hours || {};
  return {
    push_enabled: typeof stored.push_enabled === 'boolean' ? stored.push_enabled : DEFAULT_NOTIFICATION_PREFS.push_enabled,
    categories,
    quiet_hours: {
      enabled: typeof q.enabled === 'boolean' ? q.enabled : DEFAULT_NOTIFICATION_PREFS.quiet_hours.enabled,
      start: HHMM_RE.test(q.start) ? q.start : DEFAULT_NOTIFICATION_PREFS.quiet_hours.start,
      end:   HHMM_RE.test(q.end)   ? q.end   : DEFAULT_NOTIFICATION_PREFS.quiet_hours.end,
    },
  };
}

/** 读偏好：存量（新形状部分）深合并到默认之上；永远返回完整形状。 */
export function resolveNotificationPrefs(userId) {
  return normalizeNotificationPrefs(store().getSettings(userId)?.notification_prefs || {});
}

/**
 * PATCH 深合并（纯函数）：只接受已知键，未知键/非法值丢弃（不报错——客户端版本差异容忍）。
 * `current` 是解析后的完整形状（resolveNotificationPrefs 的结果），不被改动。
 * @returns 合并后的完整偏好
 */
export function mergeNotificationPrefsPatch(current, patch = {}) {
  if (!patch || typeof patch !== 'object') patch = {};
  const next = {
    push_enabled: typeof patch.push_enabled === 'boolean' ? patch.push_enabled : current.push_enabled,
    categories: { ...current.categories },
    quiet_hours: { ...current.quiet_hours },
  };
  if (patch.categories && typeof patch.categories === 'object') {
    for (const cat of NOTIFICATION_PREF_CATEGORIES) {
      const p = patch.categories[cat];
      if (p && typeof p.push === 'boolean') next.categories[cat] = { push: p.push };
    }
  }
  next.categories.account = { push: true };
  const q = patch.quiet_hours;
  if (q && typeof q === 'object') {
    if (typeof q.enabled === 'boolean') next.quiet_hours.enabled = q.enabled;
    if (HHMM_RE.test(q.start)) next.quiet_hours.start = q.start;
    if (HHMM_RE.test(q.end))   next.quiet_hours.end = q.end;
  }
  return next;
}

/**
 * PATCH 落库：写入的是"解析后的完整形状"，旧桩键（morning/checkin/evening）随之被替换掉。
 * @returns 解析后的完整偏好
 */
export function applyNotificationPrefsPatch(userId, patch = {}) {
  const next = mergeNotificationPrefsPatch(resolveNotificationPrefs(userId), patch);
  store().updateSettings(userId, { notification_prefs: next });
  return next;
}

// ── 静默时段判定（§6.3）────────────────────────────────────────────────────

/** 某时刻在给定 IANA 时区的"当日分钟数"。非法时区回落 UTC。 */
export function minutesOfDayInTz(date, timeZone) {
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hour12: false });
  }
  const [h, m] = fmt.format(date).split(':').map(Number);
  return (h % 24) * 60 + m; // en-GB 的 24:xx 归零防御
}

function toMinutes(hhmm) {
  if (!HHMM_RE.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * 静默时段状态。支持跨午夜（22:00–08:00，坑#8）。
 * resumeAt 以"距时段结束还差 N 分钟"推算——DST 切换当刻可能偏差 1 小时，
 * 可接受（defer 类通知晚 1 小时无害）。
 *
 * timeZone 缺省回落 UTC：调用方应当传 accountTimezone(settings) 的结果，
 * 这里的兜底只防调用方漏传，不承担「猜用户在哪」的职责。
 * @returns {{active:false} | {active:true, resumeAt:Date}}
 */
export function quietHoursStatus(quietHours, timeZone, now = new Date()) {
  if (!quietHours?.enabled) return { active: false };
  const start = toMinutes(quietHours.start);
  const end = toMinutes(quietHours.end);
  if (start == null || end == null || start === end) return { active: false };
  const cur = minutesOfDayInTz(now, timeZone || FALLBACK_TIMEZONE);
  const active = start < end ? (cur >= start && cur < end) : (cur >= start || cur < end);
  if (!active) return { active: false };
  const minsUntilEnd = ((end - cur) + 1440) % 1440 || 1440;
  return { active: true, resumeAt: new Date(now.getTime() + minsUntilEnd * 60_000) };
}

export default {
  DEFAULT_NOTIFICATION_PREFS, NOTIFICATION_PREF_CATEGORIES,
  normalizeNotificationPrefs, mergeNotificationPrefsPatch,
  resolveNotificationPrefs, applyNotificationPrefsPatch, availableNotificationCategories,
  quietHoursStatus, minutesOfDayInTz,
};
