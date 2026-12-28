// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Transactional email service (P0).
 *
 * Domain-level send functions used by route handlers. Each one resolves the
 * recipient's language, builds any links, renders the template, and sends via
 * the Resend client. All are safe to fire-and-forget: they never throw and
 * return the client result ({ ok, id?, skipped?, error? }).
 *
 * Language: en by default. See lib/email/lang.mjs — we deliberately do NOT
 * treat the synthesized settings default (zh) as an explicit choice.
 */

import { Store } from '../store/index.mjs';
import { renderEmail } from './email/render.mjs';
import { banPublicView } from '../contract/ban.mjs';
import { sendEmail as defaultSendEmail } from './email/client.mjs';
// 发信客户端可注入：旧树换装期把它自己那份 lib/email/client.mjs（测试会按旧路径 mock 它）递进来；组合根也可以换成假客户端
let sendEmail = defaultSendEmail;
export function configureEmailClient(client) { if (typeof client?.sendEmail === 'function') sendEmail = client.sendEmail; }
import { resolveEmailLang, normalizeEmailLang } from './email/lang.mjs';
import { signJwt, verifyJwt, hashToken, deriveTokenSecret } from '../identity/crypto.mjs';

/**
 * store 惰性取（内核规矩 3：import 期不碰有状态的东西）。旧实现在模块顶上 `Store()`；搬进内核后 store 引擎还在提纯、
 * 占位的 Store() 调用即抛，于是只在第一次真要读 settings / 记发信结果时才取。Store() 是进程单例，语义不变。
 * 注：这里用到的 getSettingsRow / recordWebhookEvent 是切片方法（account / ops），不是引擎的——换装时要改成端口注入。
 */
let _store = null;
const store = () => (_store ??= Store());

const JWT_SECRET_FINAL = process.env.JWT_SECRET || 'dev-secret-change-me-in-production';
const SUPPORT_EMAIL = 'support@gedo.ai';
/**
 * 退订用的 mailto 地址，**刻意与 support@ 分开**。
 *
 * 客服中心的兜底通道是把 support@ 用 Cloudflare Email Routing 转进人工邮箱。
 * 而 List-Unsubscribe 的 mailto 挂在**每一封营销邮件**上，收件端（Gmail/Apple Mail）
 * 会代表用户自动往这个地址发信 —— 两者若是同一个地址，机器发出的退订请求就会混进
 * 人工客服流里，而退订**有合规时限**，被埋在工单堆里是要出事的。
 *
 * 需在 Cloudflare 上把 unsubscribe@ 也建成路由（可以丢进一个专门的邮箱或直接丢弃，
 * 因为一键退订走的是上面那个 URL，mailto 只是给不支持 One-Click 的老客户端兜底）。
 * 未配置时用 env 覆盖，缺省仍指 support@ 以免退订链彻底断掉。
 */
const UNSUBSCRIBE_EMAIL = (process.env.EMAIL_UNSUBSCRIBE_ADDRESS || 'unsubscribe@gedo.ai').trim() || SUPPORT_EMAIL;

/** Base URL for user-facing links (verify/reset/manage). */
function appBaseUrl() {
  const explicit = (process.env.APP_PUBLIC_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const cors = (process.env.CORS_ORIGIN || 'http://localhost:3000').split(',')[0].trim();
  return cors.replace(/\/+$/, '');
}

function appUrl(pathAndQuery) {
  return `${appBaseUrl()}${pathAndQuery}`;
}

/** Where "manage/update/resubscribe" buttons point. Override with BILLING_MANAGE_URL. */
function billingManageUrl() {
  return (process.env.BILLING_MANAGE_URL || '').trim() || appUrl('/app/account');
}

/** Backend's own public base for one-click unsubscribe links. Empty → no https unsub URL. */
function apiBaseUrl() {
  return (process.env.API_PUBLIC_URL || '').trim().replace(/\/+$/, '');
}

// ── Email preferences / unsubscribe (P1 engagement mail) ─────────────────────

/**
 * 退订 token 自己的签名密钥（HKDF 派生，见 lib/crypto.mjs 的 deriveTokenSecret）。
 *
 * 这枚 token 走在 List-Unsubscribe 头的 URL 里——邮件网关与链接扫描器会去抓、会留日志，我们自己的
 * nginx access log 里也有。它只该能做一件事：关掉这个账号的更新类邮件。2026-09-30 之前它与会话
 * token 同一把密钥直签，而会话守卫不看 scope，于是它同时是一枚五年有效的登录态。两道闸一起补：
 *   ① 守卫只认会话 token（http/session.mjs 的 SESSION_CLAIMS）——挡住已经发出去的那些；
 *   ② 新签的改用派生密钥——会话密钥根本验不过，不再依赖①。
 */
const UNSUBSCRIBE_SECRET = deriveTokenSecret(JWT_SECRET_FINAL, 'gedo-email-unsubscribe-token-v1');
const UNSUBSCRIBE_SCOPE = 'email_unsub';

/** Long-lived signed token so an unsubscribe link keeps working. */
export function unsubscribeToken(userId) {
  return signJwt({ sub: userId, scope: UNSUBSCRIBE_SCOPE }, UNSUBSCRIBE_SECRET, { expiresInSec: 60 * 60 * 24 * 365 * 5 });
}

/**
 * Verify an unsubscribe token → userId or null. Used by the /v1/email/unsubscribe route.
 *
 * 两种签名都认：先派生密钥，验不过再按 2026-09-30 之前的直签（会话密钥）验一次——那些信已经在
 * 别人的邮箱里，链接五年内都得继续能退订。直签那一支最早可在最后一封旧信发出五年后删掉，或随
 * JWT_SECRET 轮换自然作废。无论哪一支都必须带 scope：会话 token 当不了退订 token。
 */
export function verifyUnsubscribeToken(token) {
  const raw = String(token || '');
  for (const secret of [UNSUBSCRIBE_SECRET, JWT_SECRET_FINAL]) {
    const v = verifyJwt(raw, secret);
    if (!v.ok) continue;
    const p = v.payload;
    return p?.scope === UNSUBSCRIBE_SCOPE && typeof p.sub === 'string' && p.sub ? p.sub : null;
  }
  return null;
}

/** P1 "updates" category opt-in check (default true when unset). */
function updatesAllowed(user) {
  const s = store();
  const row = s.getSettingsRow ? s.getSettingsRow(user?.id) : null;
  return row?.email_prefs?.updates !== false;
}

/** List-Unsubscribe headers for a logged-in user: mailto + (when configured) one-click https. */
function unsubscribeHeaders(user) {
  const parts = [`<mailto:${UNSUBSCRIBE_EMAIL}?subject=unsubscribe>`];
  const api = apiBaseUrl();
  const headers = {};
  if (api && user?.id) {
    const url = `${api}/v1/email/unsubscribe?token=${encodeURIComponent(unsubscribeToken(user.id))}`;
    parts.unshift(`<${url}>`);
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }
  headers['List-Unsubscribe'] = parts.join(', ');
  return headers;
}

/** Resolve a user's email language from their explicitly-saved settings, else funnel locale, else en. */
function langForUser(user, funnelLocale) {
  const s = store();
  const row = s.getSettingsRow ? s.getSettingsRow(user?.id) : null;
  return resolveEmailLang({
    settingsLanguage: row?.language,
    hasSettingsRow: Boolean(row),
    funnelLocale: funnelLocale || user?.locale || null,
  });
}

function displayName(user) {
  return user?.display_name || null;
}

/**
 * 发信结果落库。
 *
 * `sendEmail` **从不抛异常**：`EMAIL_ENABLED=false` 或缺 `RESEND_API_KEY`/`EMAIL_FROM`
 * 时它返回 `{ok:false, skipped:true}`，唯一痕迹是一行 console.warn。于是「这封信到底
 * 发出去没有」在库里查不到 —— 一条给登录外用户的客服回复可以「发送成功」却从未离开
 * 进程，而运营看不到任何信号。所以结果必须是**三态**（sent / skipped / failed）而不是布尔。
 *
 * 记的是投递尝试的元数据：模板名、脱敏收件人、provider 返回的 id。**不记正文。**
 */
function recordEmailAttempt(templateName, to, result) {
  try {
    const addr = Array.isArray(to) ? to[0] : to;
    const status = result?.ok ? 'sent' : (result?.skipped ? 'skipped' : 'failed');
    store().recordWebhookEvent({
      provider: 'resend',
      // provider 侧 id 只有成功时才有；失败/跳过用「模板+收件人哈希+时间」占位，
      // 传 null 会让同一封失败信在 recordWebhookEvent 里退化成不去重的普通行——
      // 这里本来也不该去重（同一封信重试是两次真实尝试）。
      event_id: result?.id || null,
      type: `${templateName}.${status}`,
      signature_ok: true,
      customer_ref: addr ? hashToken(String(addr).trim().toLowerCase()) : null,
    });
  } catch (e) {
    // 记账失败绝不能影响发信本身
    console.warn('[email] attempt logging failed:', e?.message);
  }
}

async function render_and_send(templateName, lang, to, data, opts = {}) {
  try {
    const { subject, html, text } = renderEmail(templateName, lang, data);
    const headers = opts.idempotencyKey ? { 'Idempotency-Key': String(opts.idempotencyKey) } : {};
    const result = await sendEmail({ to, subject, html, text, headers, emailHeaders: opts.emailHeaders, tags: [{ name: 'template', value: templateName }] });
    recordEmailAttempt(templateName, to, result);
    return result;
  } catch (err) {
    console.error(`[email] render/send failed for ${templateName}: ${err?.message}`);
    const result = { ok: false, error: err?.message || 'render_error' };
    recordEmailAttempt(templateName, to, result);
    return result;
  }
}

// ── Auth ─────────────────────────────────────────────────────────────────────

/**
 * 本机验证码回显（v0.22.0 回归 E1，12-11）：本机没配发信时验证码既不发、也不留痕，验证码注册 / 登录走不通。
 * 显式开 AUTH_DEV_ECHO_CODE（1 / true / on）**且** NODE_ENV 不是 production 时，sendEmailCode 把码打一行到服务端日志
 * （注册、验证码登录、改邮箱、改密码、二次验证、转发邮箱的发件人验证都经这里；客服工单回执的码走 sendSupportAck，不回显）。
 * 只进日志、不进回包：接口不变，验证码登录的防枚举也不破。
 * 生产绝不回显：NODE_ENV=production 时开关被忽略（compose 里写死 production；server.mjs 起动时另告警一行）。
 * 每次调用现读 env（测试与起动顺序都不用管缓存）。
 */
export function devEchoCodeEnabled(env = process.env) {
  if (env.NODE_ENV === 'production') return false;
  return /^(1|true|on)$/i.test(String(env.AUTH_DEV_ECHO_CODE ?? '').trim());
}

/**
 * 安全操作验证码。三用途共用:
 *   - signup           → 发到待注册邮箱(此时还没有 user 行,传 { email, locale })
 *   - email_change     → 发到新邮箱(user = 当前账号,to = 新地址)
 *   - password_change  → 发到账号邮箱
 * @param {{ to: string, code: string, purpose: string, minutes?: number,
 *           user?: object|null, locale?: string|null }} args
 */
export function sendEmailCode({ to, code, purpose, minutes = 10, user = null, locale = null }) {
  if (devEchoCodeEnabled()) console.info(`[dev-echo] 验证码 ${purpose} → ${to}：${code}（AUTH_DEV_ECHO_CODE，非生产才有）`);
  const lang = user ? langForUser(user, locale) : resolveEmailLang({ funnelLocale: locale });
  return render_and_send('email_code', lang, to, {
    name: user ? displayName(user) : null,
    code,
    purpose,
    minutes,
  });
}

export function sendPasswordReset(user, token) {
  const lang = langForUser(user);
  return render_and_send('password_reset', lang, user.email, {
    name: displayName(user),
    resetUrl: appUrl(`/auth/reset-password?token=${encodeURIComponent(token)}`),
  });
}

/**
 * 账号停用通知（ACCOUNT_BAN_AND_APPEAL_2026-12 §7）。to：收信地址（运营封禁时是账号邮箱；被封的邮箱来要验证码时是
 * 对方填的那个地址——规范化后与被封账号相同）。user：被封的那一行（取语言、名字、恢复时间）。
 */
export function sendAccountSuspended(user, { to = null, locale = null, renewal = null } = {}) {
  const lang = langForUser(user, locale);
  const prefix = lang === 'en' ? '' : `/${lang}`;
  return render_and_send('account_suspended', lang, to || user.email, {
    name: displayName(user),
    until: user?.ban_until ? formatDate(user.ban_until, lang) : null,
    // 原因类别（只有代码，模板翻成叫法；认不出的按 other）——与 403 回包里的 ban.reason 同一份
    reason: banPublicView(user).reason,
    renewal,
    appealUrl: appUrl(`${prefix}/support?topic=ban`),
  });
}

/** 账号恢复通知（运营手动解封、申诉通过）。renewal＝封禁时停续订的结果（stopped 的多一句）。 */
export function sendAccountRestored(user, { renewal = null } = {}) {
  const lang = langForUser(user);
  return render_and_send('account_restored', lang, user.email, { name: displayName(user), renewal, loginUrl: appUrl('/auth/login') });
}

/**
 * 代为导出的下载信。只发到账号邮箱（user.email）。
 * 链接指向 backend 的公开下载路由：配了 API_PUBLIC_URL 用它，否则走网页同源的 /api（web 与生产 nginx 都把 /api/* 转给 backend）。
 * 本机没配发信、开了 AUTH_DEV_ECHO_CODE 时（与验证码同一个开关，生产恒关）：链接打一行 [dev-echo] 到日志、按「已发送」回——
 * 本机走查代为导出靠它；生产没配发信照实回 skipped（申请记 mail_unconfigured）。
 */
export async function sendDataExportReady(user, { token, expiresAt } = {}) {
  const lang = langForUser(user);
  const path = `/public/v1/data-export/${encodeURIComponent(String(token || ''))}`;
  const downloadUrl = apiBaseUrl() ? `${apiBaseUrl()}${path}` : appUrl(`/api${path}`);
  const result = await render_and_send('data_export_ready', lang, user.email, {
    name: displayName(user),
    downloadUrl,
    expires: expiresAt ? formatDateTime(new Date(expiresAt), lang) : null,
  });
  if (!result?.ok && result?.skipped && devEchoCodeEnabled()) {
    console.info(`[dev-echo] 导出链接 → ${user.email}：${downloadUrl} （AUTH_DEV_ECHO_CODE，非生产才有）`);
    return { ok: true, dev_echo: true };
  }
  return result;
}

export function sendPasswordChanged(user) {
  const lang = langForUser(user);
  return render_and_send('password_changed', lang, user.email, { name: displayName(user) });
}

/**
 * 账号安全提醒。kind 见 templates/security-alert.mjs 的 SECURITY_ALERT_KINDS。
 * info: { device?, country?, at?, phone?, method? }——都是已经脱敏过的展示串（号码只给「+65 •••• 4567」）。
 */
export function sendSecurityAlert(user, kind, info = {}) {
  const lang = langForUser(user);
  const at = info.at ? new Date(info.at) : new Date();
  return render_and_send('security_alert', lang, user.email, {
    name: displayName(user),
    kind,
    device: info.device || null,
    location: info.country ? countryName(info.country, lang) : null,
    time: formatDateTime(at, lang),
    phone: info.phone || null,
    method: info.method ? mfaMethodLabel(info.method, lang) : null,
    manageUrl: appUrl('/app/settings#account'),
  });
}

function countryName(iso, lang) {
  try {
    const dn = new Intl.DisplayNames([lang === 'zh' ? 'zh-CN' : lang === 'ja' ? 'ja-JP' : 'en-US'], { type: 'region' });
    return dn.of(String(iso).toUpperCase()) || String(iso);
  } catch {
    return String(iso);
  }
}

function formatDateTime(d, lang) {
  try {
    const locale = lang === 'zh' ? 'zh-CN' : lang === 'ja' ? 'ja-JP' : 'en-US';
    return `${d.toLocaleString(locale, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} UTC`;
  } catch {
    return d.toISOString();
  }
}

function mfaMethodLabel(method, lang) {
  const L = {
    totp: { en: 'authenticator app', zh: '验证器 App', ja: '認証アプリ' },
    sms: { en: 'text message', zh: '短信', ja: 'SMS' },
  };
  return (L[method] || {})[lang] || (L[method] || {}).en || String(method);
}

/** Security alert sent TO the previous address after an email change. */
export function sendEmailChangedAlert(user, oldEmail, newEmail) {
  const lang = langForUser(user);
  return render_and_send('email_changed', lang, oldEmail, { name: displayName(user), newEmail });
}

// ── Billing ──────────────────────────────────────────────────────────────────

export function sendSubscriptionReceipt(user, { tier, interval, periodEnd } = {}, opts = {}) {
  const lang = langForUser(user);
  return render_and_send('subscription_receipt', lang, user.email, {
    name: displayName(user),
    tier,
    interval,
    periodEnd: periodEnd ? formatDate(periodEnd, lang) : null,
    manageUrl: billingManageUrl(),
  }, opts);
}

export function sendSubscriptionCanceled(user, { endDate } = {}, opts = {}) {
  const lang = langForUser(user);
  return render_and_send('subscription_canceled', lang, user.email, {
    name: displayName(user),
    endDate: endDate ? formatDate(endDate, lang) : null,
    resubscribeUrl: billingManageUrl(),
  }, opts);
}

export function sendPaymentFailed(user, opts = {}) {
  const lang = langForUser(user);
  return render_and_send('payment_failed', lang, user.email, {
    name: displayName(user),
    updateUrl: billingManageUrl(),
  }, opts);
}

// ── Account ──────────────────────────────────────────────────────────────────

/**
 * User row is already gone by the time this sends — pass captured email/name/lang.
 * renewal（12-16）：删之前停续订的结果（stopped / manual / none / already 各一句；别的不提）。
 */
export function sendAccountDeleted({ email, name, lang, renewal } = {}) {
  return render_and_send('account_deleted', lang || 'en', email, { name: name || null, renewal: renewal || null });
}

// ── Growth (P1, en-first) ─────────────────────────────────────────────────────

/** Waitlist join confirmation (transactional — always sends). Pre-account.
 *  holdsSpot：这个邮箱占着开放注册名额（达量后也能直接注册），信里讲「随时可以注册」并带注册按钮；否则是达量后的候补。 */
export function sendWaitlistConfirm({ email, name, locale, holdsSpot = false } = {}) {
  const lang = resolveEmailLang({ funnelLocale: locale });
  return render_and_send('waitlist_confirm', lang, email, {
    name: name || null,
    holdsSpot: !!holdsSpot,
    // view=register：达量后注册页默认是候补名单，占着名额的人从信里点进来要直接落到注册表单。
    signupUrl: holdsSpot ? appUrl('/auth/signup?view=register') : null,
  });
}

/** Invite-code delivery (transactional). For the code-distribution script / admin console. */
/**
 * 登录外客服回执：验证码 + 工单链接一封信。
 *
 * ⚠ **语言取用户在表单里选的那个**，不查账号 —— 查了就等于在这条路径上确认
 * 「这个邮箱有没有账号」，而那正是本通道的铁律禁止的事。
 */
export function sendSupportAck({ email, lang = 'en', ref, code, token } = {}) {
  const threadUrl = `${appBaseUrl()}/${lang}/support/t/${encodeURIComponent(token)}`;
  return render_and_send('support_ack', normalizeEmailLang(lang), email, {
    ref, code, threadUrl, minutes: 10,
  });
}

/**
 * 反馈被采纳、奖励入账（FEEDBACK_REWARDS_PROGRAM §8.2）。语言取工单语言（用户在提交时用的），
 * 没有再回落账号语言。会员页在设置里，深链带 #subscription（设置的分节 id；早先发出的 #membership 由 web 认作别名）。
 */
export function sendFeedbackReward(user, { ref, what = '', rewardText, endsAt = null, pending = false, cards = 0, conversion = false, lang = null } = {}) {
  if (!user?.email) return Promise.resolve({ ok: false, skipped: true, reason: 'no_email' });
  const l = normalizeEmailLang(lang || langForUser(user));
  // cards / conversion：奖励换成了重置卡（QUOTA_NO_CLIFF_2026-11 §5 / §6），模板里换一套说法
  return render_and_send('feedback_reward', l, user.email, {
    ref, what, rewardText, endsAt, pending, cards, conversion, name: displayName(user),
    membershipUrl: appUrl('/app/settings#subscription'),
  }, { emailHeaders: unsubscribeHeaders(user) });
}

export function sendWaitlistInvite({ email, name, code, locale, signupUrl } = {}) {
  const lang = resolveEmailLang({ funnelLocale: locale });
  return render_and_send('waitlist_invite', lang, email, {
    name: name || null,
    code,
    signupUrl: signupUrl || appUrl(`/auth/signup?invite=${encodeURIComponent(code || '')}`),
  });
}

/** Cold nudge to a pre-account email that saved a sim pack. mailto unsubscribe only. */
export function sendSimClaimNudge({ email, locale, personaLabel, holdsSpot = true } = {}) {
  const lang = resolveEmailLang({ funnelLocale: locale });
  return render_and_send('sim_claim_nudge', lang, email, {
    personaLabel: personaLabel || null,
    // holdsSpot 默认按占着名额算（老预约口径）：占着就直达注册表单；达量后才存档的，注册页先给候补名单。
    holdsSpot: !!holdsSpot,
    signupUrl: appUrl(holdsSpot ? '/auth/signup?view=register' : '/auth/signup'),
  }, { emailHeaders: { 'List-Unsubscribe': `<mailto:${SUPPORT_EMAIL}?subject=unsubscribe>` } });
}

/** Owner notification: a visitor left items for review. Suppressible (updates). */
export function sendPersonaInbox(user, { count } = {}) {
  if (!updatesAllowed(user)) return Promise.resolve({ ok: false, skipped: true, reason: 'opted_out' });
  const lang = langForUser(user);
  return render_and_send('persona_inbox', lang, user.email, {
    name: displayName(user),
    count: count || 0,
    reviewUrl: appUrl('/app'),
  }, { emailHeaders: unsubscribeHeaders(user) });
}

/** Async import finished. Suppressible (updates). kind: 'memory' | 'source'. */
export function sendImportComplete(user, { kind, episodesCreated, entitiesTouched, candidatesCreated } = {}) {
  if (!updatesAllowed(user)) return Promise.resolve({ ok: false, skipped: true, reason: 'opted_out' });
  const lang = langForUser(user);
  return render_and_send('import_complete', lang, user.email, {
    name: displayName(user),
    kind, episodesCreated, entitiesTouched, candidatesCreated,
    openUrl: appUrl('/app'),
  }, { emailHeaders: unsubscribeHeaders(user) });
}

/**
 * 公司站 gedolabs.com 的投递 / 联系表单转交。
 * 收件人是 Zoho 里不公开的别名（INBOUND_APPLY_TO / INBOUND_CONTACT_TO），回复直接回到投递人；正文与主题由调用方
 * （旧树 services/inbound-form.service.mjs）拼好并已转义。不走模板、不带退订头：这封信不是发给用户的，是发给我们自己的。
 * kind: 'apply' | 'contact'（只用作日志与 Resend 的 template 标签）；attachments: [{ filename, content(base64) }]。
 */
export function sendInboundForm({ kind, to, replyTo, subject, text, html, attachments } = {}) {
  const tag = kind === 'apply' ? 'inbound_apply' : 'inbound_contact';
  return sendEmail({ to, subject, html, text, replyTo, attachments, tags: [{ name: 'template', value: tag }] });
}

// ── helpers ──────────────────────────────────────────────────────────────────

function formatDate(value, lang) {
  try {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    const locale = lang === 'zh' ? 'zh-CN' : lang === 'ja' ? 'ja-JP' : 'en-US';
    return d.toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return String(value);
  }
}
