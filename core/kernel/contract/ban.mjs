// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 账号封禁的规则。纯函数，零依赖。
 *
 * 住在内核合同里，是因为三边都读同一页：内核的会话守卫与登录收尾（identity/ban.mjs 转出）、account 的契约
 *（ban.apply / ban.lift 的校验与写行）、ops 的契约（运营接口先校验、再审计、后调 account）——
 * 模块的 contract/ 只许 import 自己与 core/kernel/contract/（守卫 core-contract-self-contained）。
 *
 * 字段在 users 行上（归 account）：banned_at、ban_until（null＝永久）、ban_reason、ban_note、banned_by、
 * ban_notified、ban_appeal_closed、ban_appeal_after、ban_renewal（封禁时停续订的结果，见 BAN_RENEWAL_STATES）。
 * 写它们的只有 account 的 ban.apply / ban.lift；这里只读。
 *
 * 到期不需要定时任务改行：读时比 ban_until，过了就当没封（行上的字段留到下一次封禁或手动解封时清掉）。
 */

/** 封禁原因的代码（规则文档 §3）。运营台必选其一；`other` 要求写说明。 */
export const BAN_REASONS = Object.freeze(['security_abuse', 'spam', 'fraud', 'harmful_content', 'other']);
/** 限期封禁可选的天数；不在里面的一律按永久（null）。 */
export const BAN_DURATION_DAYS = Object.freeze([7, 30, 90]);
/** 内部说明与解封原因的上限（与运营台 write-reasons 的 500 同口径）。 */
export const BAN_NOTE_MAX = 500;
/** 申诉被驳回后多久才受理新的一件。 */
export const BAN_APPEAL_COOLDOWN_DAYS = 30;

/**
 * 这个账号此刻是不是封着。ban_until 写坏了（解析不出）按封着算——宁可多拦一次，运营台能看见并改。
 * @param {object|null|undefined} user  users 行
 * @param {number} [now]
 */
export function isBanned(user, now = Date.now()) {
  if (!user || !user.banned_at) return false;
  if (!user.ban_until) return true;
  const t = Date.parse(user.ban_until);
  return !Number.isFinite(t) || now < t;
}

/**
 * 封禁时停自动续订的结果（规则文档 §6a，12-04 用户拍「封禁即停续订」）：
 *   none     没有会续订的订阅（免费、赠送、手动改档、promo）
 *   stopped  我们停了（Stripe 设 cancel_at_period_end、Google Play 经 RevenueCat 取消续订），当期用完不再扣费
 *   already  本来就关着自动续订
 *   manual   App Store：服务端停不了，通知信里请本人去 iPhone 的订阅设置取消
 *   skipped  后端没配那家的密钥，没停
 *   failed   配了但没停成，运营台提示手动处理
 */
export const BAN_RENEWAL_STATES = Object.freeze(['none', 'stopped', 'already', 'manual', 'skipped', 'failed']);

/**
 * 回给被封本人的那一小块：恢复时间（null＝永久）与原因类别（BAN_REASONS 的代码；12-04 用户拍「写原因类别」）。
 * 不带内部说明、证据与是谁封的（规则文档 §1 第 3 条）。行上的原因认不出时按 `other`。
 */
export function banPublicView(user) {
  const reason = user?.ban_reason ? (BAN_REASONS.includes(user.ban_reason) ? user.ban_reason : 'other') : null;
  return { until: user?.ban_until || null, reason };
}

/** 403 的回包体。所有入口同一个形状，客户端只认 `error`。 */
export function bannedBody(user) {
  return { error: 'account_banned', ban: banPublicView(user) };
}

/**
 * 运营台与内部读用的完整视图；没封过回 null。active＝此刻封着；expired＝限期已过、行上字段还在。
 */
export function banRecord(user, now = Date.now()) {
  if (!user || !user.banned_at) return null;
  const active = isBanned(user, now);
  return {
    active,
    expired: !active,
    banned_at: user.banned_at,
    until: user.ban_until || null,
    reason: user.ban_reason || null,
    note: user.ban_note || null,
    by: user.banned_by || null,
    notified: !!user.ban_notified,
    appeal_closed: !!user.ban_appeal_closed,
    appeal_after: user.ban_appeal_after || null,
    renewal: user.ban_renewal || null,
  };
}

// ── 违规注销的邮箱不能重注册──────────────────
// 此刻因违规被封的账号注销时（本人注销、运营代为注销都算）留一条「墓碑」：规范化邮箱的带密钥哈希（identity/ban.mjs 的
// emailTombstoneKey，不留明文）、封禁原因类别、封禁日期与到期日。建号的各条路建号前查它，命中就当被封账号拒（同一个 403、同一封停用通知、
// 同一个申诉入口）。墓碑行住 account 的 emailTombstones（共享集合，没有 user_id）。其余原因停用后注销的不留，照旧能重新注册。

/** 留墓碑的原因类别（违规）：`other` 不算——它要求写说明、什么都可能是，不拿它挡人重新注册。 */
export const TOMBSTONE_BAN_REASONS = Object.freeze(['security_abuse', 'spam', 'fraud', 'harmful_content']);

/**
 * 这个账号注销时要不要留墓碑；要的话回墓碑的内容（不含邮箱）。此刻封着、原因在 TOMBSTONE_BAN_REASONS 里才留。
 * 墓碑跟原封禁同时到期（ban_until；null＝永久）。
 * @returns {{ reason: string, banned_at: string|null, until: string|null } | null}
 */
export function tombstoneFromBan(user, now = Date.now()) {
  if (!isBanned(user, now)) return null;
  if (!TOMBSTONE_BAN_REASONS.includes(user.ban_reason)) return null;
  return { reason: user.ban_reason, banned_at: user.banned_at || null, until: user.ban_until || null };
}

/** 墓碑此刻还算不算数（until 过了就不算；写坏了按算数——与 isBanned 同一个方向）。 */
export function tombstoneActive(row, now = Date.now()) {
  if (!row) return false;
  if (!row.until) return true;
  const t = Date.parse(row.until);
  return !Number.isFinite(t) || now < t;
}

/**
 * 把墓碑行变成「被封账号」的形状，建号路拿它走被封账号那一套：bannedBody(…) 的 403、停用通知信。
 * 没有 id、没有邮箱、没有名字——人已经删了，只剩原因与期限。
 */
export function tombstoneAsBanned(row) {
  if (!row) return null;
  return { id: null, email: null, display_name: null, banned_at: row.banned_at || row.created_at || null, ban_until: row.until || null, ban_reason: row.reason || 'other', tombstone: true };
}

/** 运营台看的那一份：原因、封禁日期、到期、留下的时间（没有哈希）。 */
export function tombstoneView(row) {
  if (!row) return null;
  return { reason: row.reason || null, banned_at: row.banned_at || null, until: row.until || null, created_at: row.created_at || null };
}

/**
 * 邮箱规范化（只用来判「这个邮箱是不是一个被封账号的」，不改存储里的邮箱）：
 * 去首尾空格、小写、去掉结尾的点；本地部分去掉 `+` 之后的；gmail.com / googlemail.com 再去掉本地部分的点、
 * 域名统一成 gmail.com。认不出的形状原样（小写）返回。
 */
export function canonicalEmail(email) {
  const s = String(email ?? '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at <= 0 || at === s.length - 1) return s;
  let local = s.slice(0, at);
  let domain = s.slice(at + 1).replace(/\.+$/, '');
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

const clean = (v) => String(v ?? '').trim();

/**
 * 运营台提交的封禁请求 → { ok: true, req: { reason, note, days, notify } } | { ok: false, error }。
 *   reason 必须是 BAN_REASONS 之一（bad_reason）；选 other 时说明必填（note_required）；说明 ≤ BAN_NOTE_MAX（note_too_long）；
 *   days：null / 'permanent' / 缺省＝永久，否则必须是 BAN_DURATION_DAYS 之一（bad_duration）；notify 缺省 true。
 */
export function normalizeBanRequest(input = {}) {
  const reason = clean(input.reason);
  if (!BAN_REASONS.includes(reason)) return { ok: false, error: 'bad_reason' };
  const note = clean(input.note);
  if (note.length > BAN_NOTE_MAX) return { ok: false, error: 'note_too_long' };
  if (reason === 'other' && !note) return { ok: false, error: 'note_required' };
  let days = null;
  if (input.days != null && input.days !== '' && input.days !== 'permanent') {
    const n = Number(input.days);
    if (!BAN_DURATION_DAYS.includes(n)) return { ok: false, error: 'bad_duration' };
    days = n;
  }
  return { ok: true, req: { reason, note: note || null, days, notify: input.notify !== false } };
}

/** 解封请求：原因必填（reason_required）、≤ BAN_NOTE_MAX；notify 缺省 true。 */
export function normalizeUnbanRequest(input = {}) {
  const reason = clean(input.reason);
  if (!reason) return { ok: false, error: 'reason_required' };
  if (reason.length > BAN_NOTE_MAX) return { ok: false, error: 'reason_too_long' };
  return { ok: true, req: { reason, notify: input.notify !== false } };
}
