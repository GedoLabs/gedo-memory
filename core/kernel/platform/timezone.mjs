// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 时区换算。
 *
 * 存在的唯一理由：把「用户说的下午三点」变成一个绝对时刻。
 * 模型只会说本地墙钟（`2026-08-01T15:00`），而 remind_at 必须是绝对 UTC ——
 * 中间这一步换算不能交给模型做（LLM 的时区算术不可靠，尤其跨 DST），
 * 必须服务端按 settings.timezone 算。
 */

/**
 * 兜底时区。**UTC 是唯一诚实的兜底：猜错时区不如不猜。**
 *
 * 此前全链路写死 Asia/Shanghai，而两端客户端从不上报设备时区（2026-08-15 查证），
 * 于是所有账号的提醒时刻 / 静默时段 /「今天」的判定 / 系统提示里的「当前时间」
 * 全按北京时间算 —— 对非中国大陆市场（GEDO PTE. LTD.，en/zh/ja，App Store 全球）
 * 是一条活的正确性缺陷：柏林用户说「下午三点提醒我」，会在当地 08:00 响。
 * 「i18n 默认英文原则」反复漏的又一层：不只是文案，取数与调度也要随账号。
 *
 * 真正的修法是让账号有真时区（注册时随 locale 一起收养 + 登录时客户端上报），
 * 这个常量只在那之前的空窗里兜底。
 */
export const FALLBACK_TIMEZONE = 'UTC';

// isValidTimeZone 会被投递链路按通知条数调用，构造 DateTimeFormat 不便宜 —— 记住结论即可。
const _tzValidity = new Map();

/** 运行时是否认得这个 IANA 时区。 */
export function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  const cached = _tzValidity.get(tz);
  if (cached !== undefined) return cached;
  let ok;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    ok = true;
  } catch {
    ok = false;
  }
  _tzValidity.set(tz, ok);
  return ok;
}

/**
 * 账号的有效时区：settings.timezone 缺省**或非法**都回落 UTC。
 *
 * 所有需要账号时区的地方都必须走这里。**不要**在调用点手写
 * `settings?.timezone || 'Asia/Shanghai'` —— 那正是这批要拆掉的东西，
 * 而且散落的兜底一旦漂移就再也对不齐。
 */
export function accountTimezone(settings) {
  return isValidTimeZone(settings?.timezone) ? settings.timezone : FALLBACK_TIMEZONE;
}

/**
 * 某个绝对时刻在给定时区的 UTC 偏移（毫秒）。
 * 做法：把该时刻在目标时区里格式化出墙钟字段，再当作 UTC 反解，差值即偏移。
 * 非法时区回落 UTC（偏移 0），与 notification-prefs.minutesOfDayInTz 同风格。
 */
export function tzOffsetMs(date, timeZone) {
  let dtf;
  try {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  } catch {
    return 0;
  }
  const p = {};
  for (const { type, value } of dtf.formatToParts(date)) p[type] = value;
  // en-US 的 hourCycle 在某些实现里把午夜给成 24 —— 取模归零。
  const asUtc = Date.UTC(
    Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour) % 24, Number(p.minute), Number(p.second),
  );
  return asUtc - date.getTime();
}

const WALL_CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * 本地墙钟 + IANA 时区 → 绝对 UTC ISO。
 *
 * @param {string} wallClock 'YYYY-MM-DDTHH:mm'（无时区后缀；带 Z/±HH:MM 的一律拒收，
 *                            那种串已经是绝对时刻，不该再走这里二次换算）
 * @param {string} timeZone  IANA 时区（如 'Asia/Shanghai'）
 * @returns {string|null} UTC ISO；解析失败返回 null
 *
 * 两遍法：先用「把墙钟当 UTC」猜一个时刻拿到偏移，减掉后得到候选真值，再用候选
 * 真值处的偏移修正一次。单遍在 DST 切换日会差 1 小时（偏移取自错误的那一侧）。
 * DST「不存在的那一小时」（春季跳表）会落到跳变后的时刻——不报错，符合日历应用惯例。
 */
export function wallClockToUtcIso(wallClock, timeZone) {
  const m = WALL_CLOCK_RE.exec(String(wallClock || '').trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const wallAsUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s || 0));
  if (!Number.isFinite(wallAsUtc)) return null;

  let utc = wallAsUtc - tzOffsetMs(new Date(wallAsUtc), timeZone);
  utc = wallAsUtc - tzOffsetMs(new Date(utc), timeZone);
  return new Date(utc).toISOString();
}

/**
 * 「现在」是哪一刻（B3）：写入链路处理一条旧消息（导入的聊天、晚处理的转写、评测回放）时，抽取提示里的「今天是」、
 * 记忆的记下时间、相对时间的换算都该按那条消息的时间，不是处理的这一刻。给了就用它（epoch ms / ISO 串 / Date），
 * 没给或认不出就是真实的现在。每次调用时才读时钟——不在模块加载时缓存，评测拨钟与测试的假时钟照样生效。
 * @param {number|string|Date|null|undefined} v
 * @returns {Date}
 */
export function resolveNow(v) {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? new Date(v.getTime()) : new Date();
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v);
  if (typeof v === 'string' && v.trim()) {
    const d = new Date(v);
    if (Number.isFinite(d.getTime())) return d;
  }
  return new Date();
}

/**
 * 绝对时刻 → 某时区的墙钟串（`YYYY-MM-DDTHH:mm`，与 wallClockToUtcIso 的入参同格式）。
 * 省略 date 即取当前时刻——喂给模型的「## 当前时间」用它，向用户复述已设提醒也用它。
 */
export function toWallClock(timeZone, date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return null;
  return new Date(d.getTime() + tzOffsetMs(d, timeZone)).toISOString().slice(0, 16);
}

/** 星期几（喂模型用；「这周五」这类相对表达没有它算不出来）。 */
export function weekdayInTz(timeZone, now = new Date(), locale = 'en-US') {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone, weekday: 'long' }).format(now);
  } catch {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' }).format(now);
  }
}

export default {
  FALLBACK_TIMEZONE, isValidTimeZone, accountTimezone,
  tzOffsetMs, wallClockToUtcIso, toWallClock, weekdayInTz,
};
