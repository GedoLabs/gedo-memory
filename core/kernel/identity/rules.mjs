// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 账号安全规则——唯一来源。
 *
 * 这里只放数，不放逻辑：限流、锁定、验证码、二次验证、两步验证、会话各处都从这里取。
 * 改一个数＝改一条对外承诺（安全页、帮助中心会照着说），先改方案 §3 再改这里。
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ── 密码（只管新设的密码，老密码不受影响）──────────────────────────────────
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

// ── 登录尝试 ──────────────────────────────────────────────────────────────
/** 每个 IP 的登录尝试桶：密码、邮箱验证码登录、两步验证三个入口共用。 */
export const LOGIN_IP_BURST = 30;
export const LOGIN_IP_REFILL_MS = 20 * 1000;
/** 同账号 + 同 IP：窗口内错这么多次，这个 IP 对这个账号锁一段时间（锁定期间对的密码也不放行）。 */
export const LOGIN_PAIR_MAX_FAILURES = 10;
export const LOGIN_PAIR_WINDOW_MS = 15 * MIN;
export const LOGIN_PAIR_LOCK_MS = 15 * MIN;
/** 同账号、所有 IP 合计：分布式撞库。只锁密码登录——验证码登录与第三方登录照常，人被别人刷锁了还能进来。 */
export const LOGIN_ACCOUNT_MAX_FAILURES = 30;
export const LOGIN_ACCOUNT_WINDOW_MS = HOUR;
export const LOGIN_ACCOUNT_LOCK_MS = 30 * MIN;

// ── 两步验证（登录第二步）────────────────────────────────────────────────
export const MFA_CHALLENGE_TTL_SEC = 10 * 60;
export const MFA_CHALLENGE_MAX_ATTEMPTS = 5;
/** 同账号第二步错这么多次（跨挑战累计）→ 锁一段时间。二次验证错码也计入这里。 */
export const MFA_USER_MAX_FAILURES = 10;
export const MFA_USER_WINDOW_MS = 15 * MIN;
export const MFA_USER_LOCK_MS = 15 * MIN;
/** 24 小时内再锁就翻倍，封顶这么久 */
export const MFA_USER_LOCK_MAX_MS = DAY;
/** 「记住这台设备」 */
export const MFA_REMEMBER_TTL_MS = 30 * DAY;
/** 一个账号最多同时记住多少台设备（超出时最旧的作废） */
export const MFA_REMEMBER_MAX = 10;
export const RECOVERY_CODE_COUNT = 10;
/** 剩这么多个以下时，安全页提示重新生成 */
export const RECOVERY_CODE_LOW = 3;
/** 开验证器的那一步：从拿到密钥到输对第一个码，最多这么久 */
export const TOTP_SETUP_TTL_MS = 15 * MIN;

// ── 短信验证码（码本身的 10 分钟 / 5 次由 Twilio Verify 执行，这里是我们自己这层）──
export const SMS_CODE_TTL_MS = 10 * MIN;
export const SMS_CODE_MAX_ATTEMPTS = 5;
export const SMS_PHONE_COOLDOWN_MS = 60 * 1000;
export const SMS_PHONE_PER_HOUR = 5;
export const SMS_PHONE_PER_DAY = 10;
export const SMS_USER_PER_DAY = 10;
export const SMS_IP_PER_HOUR = 20;
/**
 * 默认只发这些国家（ISO 3166-1 两位码）。可用 `SMS_ALLOWED_COUNTRIES` 覆盖。
 * **Twilio 控制台的 Geo Permissions 要设成同一份**：两边都放行才发。
 */
export const SMS_DEFAULT_COUNTRIES = Object.freeze([
  'SG', 'MY', 'HK', 'MO', 'TW', 'JP', 'KR', 'TH', 'ID', 'PH', 'VN', 'AU', 'NZ', 'US', 'CA', 'GB', 'IE',
]);

// ── 二次验证（敏感操作前的「确认是你」）──────────────────────────────────
export const STEP_UP_TTL_SEC = 10 * 60;
/** 会话建立后这么久之内视同已二次验证（兼容还没更新的客户端：刚登录就去解绑 / 注销仍能走通）。 */
export const RECENT_AUTH_MS = 10 * MIN;

// ── 设备与提醒 ────────────────────────────────────────────────────────────
/** 同一种设备（客户端类别 + 浏览器 + 系统）这么久没在这个账号上登录过，就算新设备、发邮件提醒。 */
export const NEW_DEVICE_LOOKBACK_MS = 180 * DAY;
/** 用户在设置里能看到多久的安全记录、最多几条（库里保留 365 天，见 store.mjs SECURITY_EVENT_RETENTION_DAYS）。 */
export const USER_EVENTS_VISIBLE_MS = 90 * DAY;
export const USER_EVENTS_MAX = 100;
/** App / 桌面 / 手表会话行的最近使用时间最多隔多久写一次（热路径上不能每个请求都写库）。 */
export const SESSION_TOUCH_EVERY_MS = 10 * MIN;
