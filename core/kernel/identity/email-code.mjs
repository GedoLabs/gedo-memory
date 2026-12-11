// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 安全操作邮箱验证码 —— 策略收口。
 *
 * 三个用途:注册(signup)、改邮箱(email_change,发到新地址)、改密码(password_change,
 * 发到账号地址)。找回密码仍走一次性链接(reset token),那条链路本身已证明控信箱。
 *
 * 短码靠策略而非熵保证安全:10 分钟有效、单码 5 次尝试、同地址 60 秒发送冷却,
 * 外加路由层的 IP/账号级限流。
 *
 * AUTH_EMAIL_CODE_REQUIRED=0 可临时关闭强制校验(客户端灰度期兜底):关闭时若请求
 * 仍带了 code 也照常校验,只是不带 code 不再被拒。
 */
import { createEmailCodes } from './email-codes.mjs';

// 'support' 是登录外客服通道的验证用途。
// ⚠ 它**不复用** /public/v1/auth/email-code 那条路由 —— 那个 handler 六行之后就是
// `if (getUserByEmail(email)) return 409 email_taken`，复用它等于把客服做成账号
// 枚举器，正面违反本方案自己的「不确认这个邮箱存在账号」铁律。策略参数（位数 /
// TTL / 尝试次数 / 冷却）照旧共用，只是走自己的路由与自己的限流桶。
//
// 'login'：邮箱验证码登录即注册、免密码。
// 与 signup 不同，发码路由**不**因为邮箱已注册而回 409——那会把登录入口变成账号枚举器；
// 有没有账号到校验那一步才见分晓（有就登入，没有就顺手建一个）。
// （'feedback' 曾是公开反馈板的登录外留言验证，09-26 起留言不发验证码，已移除。）
//
// 'inbound_sender'：给收件地址加一个发件邮箱，码发到
// 那个邮箱去，证明它是你的。只由登录态的 /v1/inbound-mail/senders 发；公开发码的路由各自写死了
// 自己认的用途，不会因为这里多一项就多开一个口。
// 'step_up'：敏感操作前的二次验证，码发到账号邮箱。只由登录态的
// /v1/me/security/step-up/send 发。
// persona_request：在别人的分身页上没登录发合作 / 机会 / 预约——证明这个邮箱是你的
export const EMAIL_CODE_PURPOSES = ['signup', 'login', 'email_change', 'password_change', 'support', 'inbound_sender', 'step_up', 'persona_request'];

export const CODE_DIGITS = 6;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const CODE_RESEND_COOLDOWN_MS = 60 * 1000;
export const CODE_MAX_ATTEMPTS = 5;

/** 强制校验开关(默认开)。见文件头注释。 */
export function emailCodeRequired() {
  const raw = String(process.env.AUTH_EMAIL_CODE_REQUIRED ?? '1').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'no');
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

export function normalizePurpose(purpose) {
  const p = String(purpose || '').trim();
  return EMAIL_CODE_PURPOSES.includes(p) ? p : null;
}

/**
 * 发码(不含发信):套用统一的 TTL / 冷却 / 位数。
 * @returns {{ code: string, row: object } | { error: 'cooldown', retry_after: number }}
 */
export function issueEmailCode(store, { purpose, email, userId = null }) {
  return codesOf(store).issue({
    purpose,
    email,
    user_id: userId,
    ttlMs: CODE_TTL_MS,
    cooldownMs: CODE_RESEND_COOLDOWN_MS,
    digits: CODE_DIGITS,
  });
}

/**
 * 校验并消费验证码。开关关闭且未提供 code 时放行(灰度兜底)。
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function checkEmailCode(store, { purpose, email, code }) {
  const provided = String(code || '').trim();
  if (!provided) {
    if (!emailCodeRequired()) return { ok: true };
    return { ok: false, error: 'code_required' };
  }
  const row = codesOf(store).consume({
    purpose,
    email,
    code: provided,
    maxAttempts: CODE_MAX_ATTEMPTS,
  });
  if (row?.error) return { ok: false, error: row.error };
  return { ok: true, row };
}

/**
 * 码表的读写口：store 上有旧方法（换装期 legacy 切片供着 createEmailCode / consumeEmailCode）就用它；
 * 新树里没有切片定义这两个名字（码表归内核的验证码门面，见 ./email-codes.mjs），退到同一份算法、经 store.mutate 读写同一张 email_codes。
 * 11-10 account 切片车道查出：新树组合下这两个名字没人提供，注册 / 改邮箱 / 加强验证的发码会抛 TypeError。
 */
function codesOf(store) {
  let fallback = null;
  const viaKernel = () => {
    if (typeof store?.mutate !== 'function') throw new Error('email-code: store has neither createEmailCode/consumeEmailCode nor mutate');
    return (fallback ??= createEmailCodes({ mutate: (fn) => store.mutate(fn) }));
  };
  return {
    issue: (o) => (typeof store?.createEmailCode === 'function' ? store.createEmailCode(o) : viaKernel().issue(o)),
    consume: (o) => (typeof store?.consumeEmailCode === 'function' ? store.consumeEmailCode(o) : viaKernel().consume(o)),
  };
}
