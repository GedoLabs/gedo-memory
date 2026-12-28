// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 推送投递管道（PUSH plan §6，P1 = Expo 通道 MVP）。
 *
 * notify() 落库后调 decidePush() 决定是否入队；'push-deliver' worker 读活跃
 * 设备批量发 Expo push 并落投递审计；+15min 'push-receipts' 复查回执，
 * DeviceNotRegistered 自动禁用设备（坑#1：不查回执会被 Apple/FCM 限流）。
 *
 * P1 范围：总开关 + 类目内建默认（care/memory 仅应用内）+ 无设备判定。
 * 偏好矩阵（用户级 per-category 开关）/静默时段/日上限是 P2，在 decidePush
 * 内逐步扩展。收件箱恒写、推送尽力：本管道任何失败都不影响通知本体。
 *
 * decidePush 加第④道闸——忽略退避（该类目
 * 连续未读达阈值就降频/停推，读一条即恢复）。
 *
 * 红线：Expo token 等同凭据，不进日志（见 plan §9）。
 */

import { createHash } from 'node:crypto';
import { Store } from '../store/index.mjs';
import { normalizeLang } from '../platform/language.mjs';
import { getBoss, work, sendOnce } from '../jobs/boss.mjs';
import * as ExpoPush from './expo-push.client.mjs';
import { resolveNotificationPrefs, quietHoursStatus, minutesOfDayInTz } from './notification-prefs.mjs';
import { accountTimezone } from '../platform/timezone.mjs';
import { vaultPort } from '../contract/vault-port.mjs';
import { isBanned } from '../identity/ban.mjs';

// 引擎按需取（内核规矩 3：import 期不碰有状态的东西；引擎提纯期间 Store() 还是占位，调用即抛）。
let _store = null;
const store = () => (_store ??= Store());

// 密封机制在 sovereignty，内核只认门面（反向引用⑤）：**调用时**才取 vaultPort()——组合根起动时才登记进来，
// 测试与 VAULT_MODE=off 用 useOffVaultPort()。标题 / 正文还是占位（钥匙不在）就按敏感通知发。
const sealedPlaceholder = (v) => vaultPort().seal.isSealedPlaceholder(v);

const DELIVER_QUEUE  = 'push-deliver';
const RECEIPTS_QUEUE = 'push-receipts';
const RECEIPTS_DELAY_SECONDS = 15 * 60;
const DAILY_PUSH_CAP = 3;

// 用户偏好矩阵之外的类目兜底（system 等不进偏好矩阵的类目）。
const PUSH_CATEGORY_DEFAULTS = { system: true };

// 静默时段分流（§6.3）：内容型顺延到时段结束，情绪/低价值型只留收件箱。
// task 归 defer 而非 skip：用户设的提醒不能因为撞上静默时段就人间蒸发。
const QUIET_DEFER_CATEGORIES = new Set(['brief', 'task', 'reflection', 'visitor', 'system']);

// 日上限豁免：上限是防 agent 自发消息刷屏的闸门，
// 不该裁掉用户自己设的第 4 条提醒。豁免者同时不占用其他类目的额度
// （见 store.countPushedToday 的 excludeCategories）。
const CAP_EXEMPT_CATEGORIES = ['task', 'account'];

// 忽略退避豁免：task 是用户自己设的提醒——
// 设了个 60 天后的提醒然后不登录，不能被当成"不想看 task 类目"而停发，这是
// 对显式承诺的兑现，不是我们主动找他。account 已经在 isAccount 分支整体绕过
// 全部四道闸，这里不必重复列。
const STREAK_EXEMPT_CATEGORIES = new Set(['task']);

// ⑤ 打扰礼仪：工作场（context='work'）的通知
// 只在工作时段送达。工作是人生的一部分，但不该在周六早上把人叫醒说周报的事。
// 判据取通知 payload.context —— 由产出它的技能/记录带上来（context 管礼仪，
// dimension 管归类，二者正交：给老板的周报是 work，「我想换工作」的心事是 personal）。
const WORK_HOURS = { startMin: 9 * 60, endMin: 19 * 60 };   // 09:00–19:00
const WORK_DAYS = new Set([1, 2, 3, 4, 5]);                  // 周一至周五

/**
 * 忽略退避的节流间隔（天）。null = 完全停推（仍写收件箱，§10 R5）。
 * streak = 该类目连续未读条数（不含当前这条，见 store.countConsecutiveUnreadInCategory）。
 */
function backoffIntervalDays(streak) {
  if (streak >= 10) return null; // 停
  if (streak >= 6) return 7;     // 1/周
  if (streak >= 3) return 3;     // 1/3天
  return 0;                      // 正常，无额外间隔限制
}

// Android channel（mobile 端 setupAndroidChannels 与此对齐；无匹配落 default）。
const ANDROID_CHANNELS = ['brief', 'task', 'care', 'reflection'];

// 折叠键（§6.4）：同类互相替换，避免两条简报叠罗汉。但到点提醒每条指向
// 不同任务，按类目折叠会让先到的那条被后到的顶掉——一条一个键，各响各的。
const PER_NOTIFICATION_COLLAPSE = new Set(['task']);

/**
 * 一条通知的折叠键（APPLE_WATCH_EXECUTION_2026-09 §2.2）。
 *
 * **有 dedup_key 就按它推导**，没有才回落通知 id。这一步是手表脱机方案的地基：
 * iOS 把带 `apns-collapse-id` 的远程通知的 request identifier 设成那个 collapse id，
 * 于是手表**预排的本地通知**只要用同一个字符串当 identifier，系统就会替换而不是叠加
 * ——「手机在场时同一条提醒只响一次」这条硬验收（原方案 §3.5 ③）由此成立。
 * 而通知 id 是发通知那一刻才生成的随机串，手表**事先不可能知道**。
 *
 * 为什么要 hash 而不是直接用 dedup_key：APNs 的 collapse id 上限 64 字节，
 * `task_remind:<taskId>:<ISO>` 很容易越过。hash 后定长 22 字符，且仍然确定性——
 * 手表不必自己算，`/v1/reminders/upcoming` 会把算好的 identifier 一起给它。
 *
 * 折叠语义没变松：dedup_key 本来就是「同一件事」的唯一键（同 user 唯一），
 * 两条不同任务、或同一任务的两个时刻，推出来仍是两个不同的键。
 */
export function collapseIdForDedupKey(dedupKey) {
  return `d_${createHash('sha256').update(String(dedupKey)).digest('base64url').slice(0, 20)}`;
}

/** 通知 → 折叠键（有 dedup_key 走推导，否则用通知 id）。 */
export function collapseIdOf(ntf) {
  const dedup = ntf?.dedup_key || ntf?.dedupKey || null;
  return dedup ? collapseIdForDedupKey(dedup) : ntf.id;
}

/**
 * 通知自己点名的折叠键（notify 的 `collapseKey`）→ 折叠 id。
 *
 * 去重键与折叠键是两件事：去重键一个**事件**一个（防重投，每条都要进收件箱）；折叠键一件**事**
 * 一个（通知栏里后一条顶掉前一条）。上面那条推导把两者绑在一起，对到点提醒正合适——一次触发
 * 就是一件事。对「同一件事先后来几条」的通知不合适：后台工作单先问你、再交结果，两条的去重键
 * 必须不同（否则后一条被收件箱的去重吞掉），折叠键跟着不同，谁也顶不掉谁。这类通知自己点名。
 *
 * 前缀用 `g_`，与 `d_` 分开：看到 id 就知道是哪条规矩算出来的，两个空间也不会相撞。
 */
export function collapseIdForGroup(collapseKey) {
  return `g_${createHash('sha256').update(String(collapseKey)).digest('base64url').slice(0, 20)}`;
}

/**
 * 一条推送用哪个折叠键（Expo 投递与桌面拉取共用这一份）：
 *   1. 通知点名了 collapse_key → 按它，同一件事共用一个；
 *   2. task 类 → 一条一个（collapseIdOf，由去重键推导）；
 *   3. 其余 → 按类目（两条简报不叠罗汉）。
 * 到点提醒不点名 collapse_key，走的仍是第 2 条——手表预排本地通知靠的那条推导原样不动。
 */
export function collapseKeyFor(ntf) {
  const group = ntf?.collapse_key || ntf?.collapseKey || null;
  if (group) return collapseIdForGroup(group);
  return PER_NOTIFICATION_COLLAPSE.has(ntf.category) ? collapseIdOf(ntf) : ntf.category;
}

/**
 * 推送上挂哪一组动作按钮（Expo 的 categoryId），null = 不挂。
 *
 * 缺省跟类目走：task 挂「完成 / 稍后」，brief 等挂「记一句」，客户端没注册的类目系统自己忽略。
 * 通知可以自己说不挂（`push_actions: 'none'`）。task 类目里不全是待办提醒——后台工作单的澄清与
 * 结果也归它（偏好开关、静默顺延、日上限豁免都该跟着这个类目走），但「完成」对它的意思是把那张
 * 单对应的待办勾掉：在「后台在问你」的推送上点一下，单子就从在办清单里消失，那个问题再没人答。
 * 按钮由系统按推送里的 categoryId 现挂，所以只改服务端，已经装着的老版本 App 一样生效。
 */
export function actionSetOf(ntf) {
  const named = ntf?.push_actions || ntf?.pushActions || null;
  if (named === 'none') return null;
  return named || ntf?.category || null;
}

// 敏感通知锁屏通用文案（§6.5）：真实内容仅在 App 内收件箱可见。
const GENERIC_PUSH_TITLE = {
  en: 'You have a new message from Gedo',
  zh: 'Gedo 有一条新消息',
  ja: 'Gedoから新しいメッセージがあります',
};

/**
 * 载荷里「这条通知指向哪条线」（内核 ↔ 发通知的模块的契约，反向引用④：投递不 import 对话模块）。
 *
 * 通知指向某条对话时（`payload.conversation_id`；09-23 之前委托结果写的旧键 `conversationId` 照认），
 * 由发通知的模块在建通知时一并写明 `payload.line`（旧键 `conversation_line` 同义）：
 *   'role'                      和角色开的对话（方案 §12，例行结果也落这种）：通知开关是这个角色的，住在它的线行上，
 *                               线行按 `payload.role_id` 查、没带就按对话行上的 role_id；
 *   'main' / 'chat' / 不带      开关看对话行自己（旧缺省）：主线行与角色线行看自己的 notify，普通对话永不静音。
 * 投递只读载荷里的字段，不再自己判「这是不是和角色开的对话」。
 * @returns {string|null}
 */
export function lineKindOf(ntf) {
  const v = ntf?.payload?.line ?? ntf?.payload?.conversation_line ?? null;
  return typeof v === 'string' && v ? v : null;
}

/**
 * 这条通知指向的线有没有关掉通知（纯函数，导出供测试）。
 * `rows` 给两个取行方法——decidePush 传 store，测试传假的：getConversation(conversationId, userId)、
 * findRoleLine(userId, roleId)（可缺）。按方法调用，不解构，store 的方法照旧拿到自己的 this。
 */
export function isLineMuted(ntf, userId, rows) {
  const convId = ntf?.payload?.conversation_id ?? ntf?.payload?.conversationId;
  if (typeof convId !== 'string' || !convId || typeof rows?.getConversation !== 'function') return false;
  const conv = rows.getConversation(convId, userId);
  // 线的种类：通知自己说了（payload.line）就听它；没说就看对话——和角色开的对话（有 role_id、自己不是线行）开关住在角色的线行上（旧树 isRoleConversation）
  const kind = lineKindOf(ntf) ?? (conv && conv.kind !== 'line' && conv.is_main !== true && typeof conv.role_id === 'string' && conv.role_id ? 'role' : null);
  const line = kind === 'role'
    ? rows.findRoleLine?.(userId, ntf.payload?.role_id ?? conv?.role_id)
    : conv;
  return line?.kind === 'line' && line.notify === false;
}

/**
 * 推送决策：偏好矩阵 → 静默时段 → 日上限 → 忽略退避。
 * account 类（订阅/支付等）绕过全部四关，仅受"有无设备"约束；task 类另豁免第④关。
 * `now` 可注入（跨午夜静默/日上限/退避间隔的确定性测试用）。
 * @returns {{action:'send'}|{action:'defer', at:Date, reason:string}|{action:'skip', reason:string}}
 */
export function decidePush(userId, ntf, { now = new Date() } = {}) {
  // 被封的账号不推（ACCOUNT_BAN_AND_APPEAL_2026-12 §6）：不改设备行，解封后自动恢复。account 类也不推——
  // 能给被封的人说的话走邮件（封禁 / 解封通知信），推送点开就是一个登不进去的 App。
  if (isBanned(store().getUserById?.(userId), now.getTime())) return { action: 'skip', reason: 'account_banned' };
  const isAccount = ntf.category === 'account';
  const prefs = resolveNotificationPrefs(userId);

  // ① 偏好矩阵（§6.2）
  if (!isAccount) {
    if (prefs.push_enabled === false) return { action: 'skip', reason: 'prefs' };
    const catPush = prefs.categories[ntf.category]?.push;
    if (catPush === false) return { action: 'skip', reason: 'prefs' };
    if (catPush === undefined && PUSH_CATEGORY_DEFAULTS[ntf.category] === false) {
      return { action: 'skip', reason: 'category_default' };
    }
  }

  // 线级开关：例行结果与 ask_user 指向某条线时，那条线关了通知就只进
  // 收件箱。它是类目矩阵之前的「第 0 道闸」——开着也照过下面的静默时段与日上限，不绕过既有治理。
  // 哪条线、是不是和角色开的对话，由载荷说（契约见 isLineMuted）；行从 store 取，判定是纯函数。
  if (!isAccount && isLineMuted(ntf, userId, store())) return { action: 'skip', reason: 'line_muted' };

  // 无活跃设备不算失败（§6.2）。通道=Expo + desktop 拉取；
  // webpush 已定案不做。
  const devices = [
    ...store().listActivePushDevices(userId, 'expo'),
    ...store().listActivePushDevices(userId, 'desktop'),
  ];
  if (!devices.length) return { action: 'skip', reason: 'no_device' };

  if (!isAccount) {
    // ② 静默时段（§6.3，按账号时区，支持跨午夜）
    const tz = accountTimezone(store().getSettings(userId));
    const quiet = quietHoursStatus(prefs.quiet_hours, tz, now);
    if (quiet.active) {
      if (QUIET_DEFER_CATEGORIES.has(ntf.category)) {
        return { action: 'defer', at: quiet.resumeAt, reason: 'quiet_hours' };
      }
      return { action: 'skip', reason: 'quiet_hours' }; // care/stuck/memory：半夜弹关怀是反效果
    }

    // ③ 推送日上限（§6.4；UTC 日界，与 countPushedToday 一致）
    if (!CAP_EXEMPT_CATEGORIES.includes(ntf.category)
        && store().countPushedToday(userId, { excludeCategories: CAP_EXEMPT_CATEGORIES }) >= DAILY_PUSH_CAP) {
      return { action: 'skip', reason: 'daily_cap' };
    }

    // ④ 忽略退避：判据是"发了理不理"而非
    // 日历天数，与①-③按日历/开关判定的闸门正交。
    if (!STREAK_EXEMPT_CATEGORIES.has(ntf.category)) {
      const streak = store().countConsecutiveUnreadInCategory(userId, ntf.category, { excludeId: ntf.id });
      const interval = backoffIntervalDays(streak);
      if (interval === null) return { action: 'skip', reason: 'ignore_streak' };
      if (interval > 0) {
        const lastPushed = store().lastPushedAtInCategory(userId, ntf.category);
        if (lastPushed && now.getTime() - new Date(lastPushed).getTime() < interval * 86400000) {
          return { action: 'skip', reason: 'ignore_streak' };
        }
      }
    }

    // ⑤ 工作场打扰礼仪（§8.1 机制③）：work 通知只在工作时段送达，
    // 其余时间顺延到下一个工作时段开始 —— 不丢，只是不在周六早上响。
    if (ntf.payload?.context === 'work') {
      const workTz = accountTimezone(store().getSettings(userId));
      const resume = nextWorkWindow(now, workTz);
      if (resume) return { action: 'defer', at: resume, reason: 'outside_work_hours' };
    }
  }

  return { action: 'send' };
}

/**
 * 现在不在工作时段的话，下一个工作时段从何时开始（账号时区）。
 * 已在工作时段内返回 null（不用顺延）。导出供测试直接驱动。
 */
export function nextWorkWindow(now, timeZone) {
  const cur = minutesOfDayInTz(now, timeZone);
  const dow = weekdayIndexInTz(now, timeZone);
  const isWorkday = WORK_DAYS.has(dow);
  if (isWorkday && cur >= WORK_HOURS.startMin && cur < WORK_HOURS.endMin) return null;

  // 从现在起逐天找下一个工作日的 09:00（最多找 7 天，含今天尚未到 09:00 的情况）。
  for (let addDays = 0; addDays <= 7; addDays++) {
    const day = (dow + addDays) % 7;
    if (!WORK_DAYS.has(day)) continue;
    // 今天：只有还没到 09:00 才算数（过了 19:00 要顺延到下一个工作日）
    if (addDays === 0 && cur >= WORK_HOURS.startMin) continue;
    const minsUntil = addDays * 1440 + WORK_HOURS.startMin - cur;
    if (minsUntil <= 0) continue;
    return new Date(now.getTime() + minsUntil * 60_000);
  }
  return null;
}

/** 账号时区里的星期几（0=周日），与 minutesOfDayInTz 同风格，非法时区回落 UTC。 */
function weekdayIndexInTz(date, timeZone) {
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(date);
    return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(name);
  } catch {
    return date.getUTCDay();
  }
}

/**
 * 图标上的数由谁给：缺省是没读的通知数。登记时说了 `badge: 'waiting'` 的设备（1.0 的 App）要的是「等你确认」的数，
 * 那个数由组合里的 chat 递进来（内核不认识它）。没人递就还是没读的通知数；递了、这一次算不出来，就不写，手机上留着原来那个。
 * @param {null | ((userId: string) => Promise<number|null>)} fn
 */
let badgeSource = null;
export function setBadgeSource(fn) { badgeSource = typeof fn === 'function' ? fn : null; }

async function badgesFor(userId, devices) {
  const unread = store().countUnreadNotifications(userId);
  if (!badgeSource || !devices.some((d) => d.badge === 'waiting')) return unread;
  let waiting = null;
  try { waiting = await badgeSource(userId); } catch (e) { console.warn('[push] badge source failed:', e?.message || e); }
  return (d) => (d.badge === 'waiting' ? waiting : unread);
}

/**
 * 组装 Expo push 消息（导出供测试）。sensitive → 通用标题、不带正文。
 *
 * 折叠（§6.4）：collapseId 默认 = category（iOS 替换已展示通知 + 在途合并；
 * Android 仅在途合并映射 FCM collapse_key），Android 另带 tag 替换已展示通知——
 * 两条简报不叠罗汉。task 类一条一个键（见 PER_NOTIFICATION_COLLAPSE / collapseIdOf）；
 * 通知自己点名了折叠键的按它（同一件事的几条互相顶替，见 collapseKeyFor）。
 *
 * categoryId：iOS 据此挂动作按钮（完成/推迟/回一句），
 * 手表上的镜像通知原样继承这些按钮，这正是 P0 不写一行 watchOS 代码的支点。
 * 客户端未注册同名 category 时 iOS 静默忽略，老版本 App 不受影响。
 * 通知说了不挂按钮的（见 actionSetOf）整个字段不下发。
 *
 * @param {{ badge?: number | ((device: object) => number|null) }} [opts]  按设备给的回 null＝这一条不写图标上的数
 */
export function buildPushMessages(ntf, devices, { badge = 0 } = {}) {
  const lang = normalizeLang(ntf.language);
  // 标题 / 正文还是占位（钥匙不在，vault 门面 seal.isSealedPlaceholder）：当敏感通知发——通用标题、不带正文，绝不把 ⟨sealed⟩ 推到锁屏上
  const sensitive = Boolean(ntf.sensitive) || sealedPlaceholder(ntf.title) || sealedPlaceholder(ntf.body);
  const collapseKey = collapseKeyFor(ntf);
  const actionSet = actionSetOf(ntf);
  const badgeOf = typeof badge === 'function' ? badge : () => badge;
  return devices.map(d => ({
    to: d.credentials?.token,
    title: sensitive ? GENERIC_PUSH_TITLE[lang] : ntf.title,
    ...(sensitive || !ntf.body ? {} : { body: ntf.body }),
    data: { ntf_id: ntf.id, ...(ntf.payload || {}) },
    sound: 'default',
    ...(Number.isFinite(badgeOf(d)) ? { badge: badgeOf(d) } : {}),
    channelId: ANDROID_CHANNELS.includes(ntf.category) ? ntf.category : 'default',
    collapseId: collapseKey,
    ...(actionSet ? { categoryId: actionSet } : {}),
    ...(d.platform === 'android' ? { tag: collapseKey } : {}),
  }));
}

/** 入队投递（notify() 在决策为 send 时调用）。 */
export async function enqueuePush(ntf, opts = {}) {
  store().setNotificationPushState(ntf.id, { push_status: 'pending' });
  await sendOnce(DELIVER_QUEUE, { notificationId: ntf.id, userId: ntf.user_id }, {
    retryLimit: 2, retryBackoff: true, ...opts,
  });
}

/**
 * 'push-deliver' worker 主体。transport 可注入（测试用假实现，避免真网络）。
 */
export async function deliverNotification({ notificationId, userId }, { transport = ExpoPush } = {}) {
  let ntf = store().getNotification(userId, notificationId);
  if (!ntf) return { skipped: 'not_found' };
  // 投递多半在人不在场时：标题还是占位就先要一次钥匙再读（vault 门面 unlock.ensureJobUnlocked）；要不到照样发，按敏感通知发通用标题
  if (sealedPlaceholder(ntf.title) || sealedPlaceholder(ntf.body)) {
    if ((await vaultPort().unlock.ensureJobUnlocked(userId, 'scheduled', { jobId: 'push-delivery' })).ok) ntf = store().getNotification(userId, notificationId) || ntf;
  }
  // pg-boss at-least-once：已发过不再重发（重试仅救全程失败的投递）。
  if (ntf.push_status === 'sent') return { skipped: 'already_sent' };
  // 入队到投递的间隙里用户已在 App 内读过 → 不再打扰。
  if (ntf.read_at) {
    store().setNotificationPushState(ntf.id, { push_status: 'skipped' });
    return { skipped: 'already_read' };
  }

  const expoDevices = store().listActivePushDevices(userId, 'expo')
    .filter(d => transport.isExpoPushToken(d.credentials?.token));
  // 桌面拉取通道：决策已在 decidePush 完成（defer/日上限
  // 随队列语义自然生效），这里只写 pending 行，壳的 webview 轮询取走后 ack。
  const desktopDevices = store().listActivePushDevices(userId, 'desktop');
  if (!expoDevices.length && !desktopDevices.length) {
    store().setNotificationPushState(ntf.id, { push_status: 'skipped' });
    return { skipped: 'no_device' };
  }

  let sent = 0;
  for (const d of desktopDevices) {
    store().createNotificationDelivery({
      notificationId: ntf.id, deviceId: d.id, channel: 'desktop', status: 'pending_pull',
    });
    sent++; // 写入待拉取即视为投出；拉取与展示由 ack 落回执
  }

  const receiptItems = [];
  if (expoDevices.length) {
  const messages = buildPushMessages(ntf, expoDevices, { badge: await badgesFor(userId, expoDevices) });
  const tickets = await transport.sendPushMessages(messages); // 抛错 → pg-boss 重试

  tickets.forEach((ticket, i) => {
    const device = expoDevices[i];
    if (!device) return;
    if (ticket?.status === 'ok') {
      sent++;
      const delivery = store().createNotificationDelivery({
        notificationId: ntf.id, deviceId: device.id, channel: 'expo',
        status: 'sent', ticketId: ticket.id,
      });
      receiptItems.push({ ticket_id: ticket.id, device_row_id: device.id, delivery_id: delivery.id });
    } else {
      const errCode = ticket?.details?.error || null;
      store().createNotificationDelivery({
        notificationId: ntf.id, deviceId: device.id, channel: 'expo',
        status: 'failed', error: errCode || ticket?.message || 'unknown',
      });
      if (errCode === 'DeviceNotRegistered') {
        store().disablePushDevice(device.id, 'DeviceNotRegistered');
      } else {
        store().recordPushDeviceFailure(device.id);
      }
    }
  });
  }

  store().setNotificationPushState(ntf.id, sent > 0
    ? { push_status: 'sent', pushed_at: new Date().toISOString() }
    : { push_status: 'failed' });

  if (receiptItems.length) {
    await sendOnce(RECEIPTS_QUEUE, { items: receiptItems }, { startAfter: RECEIPTS_DELAY_SECONDS });
  }
  const total = expoDevices.length + desktopDevices.length;
  console.log(`[push] delivered ntf=${ntf.id} devices=${total} ok=${sent}`);
  return { sent, failed: total - sent };
}

/** 点开落到哪一处要用的几格（哪天的简报、哪份复盘、哪条待办、哪条对话）。别的不带：桌面这一路没有用到。 */
const LANDING_KEYS = ['params', 'taskId', 'review_id', 'conversation_id', 'message_id'];

/**
 * 桌面拉取项定形（服务端唯一定形点：sensitive 通用文案、折叠 tag、路由白名单）。
 * GET /v1/push/desktop-pending 调用；客户端零文案/零门控逻辑。
 */
export function collectDesktopPending(userId, deviceRowId) {
  const rows = store().listPendingDesktopDeliveries(userId, deviceRowId);
  return rows.map(({ delivery, ntf }) => {
    const lang = normalizeLang(ntf.language);
    const sensitive = Boolean(ntf.sensitive) || sealedPlaceholder(ntf.title) || sealedPlaceholder(ntf.body);
    const collapseKey = collapseKeyFor(ntf);
    const landing = LANDING_KEYS.filter((k) => ntf.payload?.[k]).map((k) => [k, ntf.payload[k]]);
    return {
      delivery_id: delivery.id,
      ntf_id: ntf.id,
      category: ntf.category,
      title: sensitive ? GENERIC_PUSH_TITLE[lang] : ntf.title,
      ...(sensitive || !ntf.body ? {} : { body: ntf.body }),
      route: typeof ntf.payload?.route === 'string' && ntf.payload.route.startsWith('/')
        ? ntf.payload.route : '/pending',
      ...(landing.length ? { payload: Object.fromEntries(landing) } : {}),
      tag: collapseKey,
      created_at: delivery.created_at,
    };
  });
}

/**
 * 'push-receipts' worker 主体：查回执，清失效设备。
 * receipt 缺失（Expo 尚未就绪）P1 不再追查——下次投递的 fail_count 会兜住。
 */
export async function processReceipts({ items = [] }, { transport = ExpoPush } = {}) {
  if (!items.length) return { checked: 0 };
  const receipts = await transport.getPushReceipts(items.map(i => i.ticket_id));
  let errors = 0;
  for (const item of items) {
    const r = receipts[item.ticket_id];
    if (!r) continue;
    if (r.status === 'ok') {
      store().recordPushDeviceSuccess(item.device_row_id);
      continue;
    }
    errors++;
    const errCode = r.details?.error || r.message || 'unknown';
    store().updateNotificationDelivery(item.delivery_id, { status: 'receipt_error', error: errCode });
    if (r.details?.error === 'DeviceNotRegistered') {
      store().disablePushDevice(item.device_row_id, 'DeviceNotRegistered');
    } else {
      store().recordPushDeviceFailure(item.device_row_id);
    }
  }
  if (errors) console.warn(`[push] receipts: ${errors}/${items.length} errored`);
  return { checked: items.length, errors };
}

// pg-boss v10 的 work 回调收到的是 job 数组；内存降级传单个 job——两种都兼容。
function eachJob(handler) {
  return async (jobOrBatch) => {
    const jobs = Array.isArray(jobOrBatch) ? jobOrBatch : [jobOrBatch];
    for (const job of jobs) await handler(job?.data || {});
  };
}

/** server 启动时注册投递 worker（非阻塞，失败只降级为"收件箱可用、无推送"）。 */
export async function registerPushWorkers() {
  const boss = await getBoss();
  // v10 send 前队列必须存在；createQueue 幂等，重复注册无害。
  for (const q of [DELIVER_QUEUE, RECEIPTS_QUEUE]) {
    try { await boss.createQueue?.(q); } catch { /* 已存在 */ }
  }
  await work(DELIVER_QUEUE,  eachJob(data => deliverNotification(data)));
  await work(RECEIPTS_QUEUE, eachJob(data => processReceipts(data)));
  console.log('[push] delivery workers registered (expo)');
}

export default {
  decidePush, buildPushMessages, collapseIdOf, collapseIdForDedupKey, collapseIdForGroup,
  collapseKeyFor, actionSetOf, lineKindOf, isLineMuted, enqueuePush,
  deliverNotification, processReceipts, registerPushWorkers,
  collectDesktopPending,
};
