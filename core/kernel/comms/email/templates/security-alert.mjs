// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { greeting, signoff, contactIfNotYou } from './_shared.mjs';

/**
 * 账号安全提醒：新设备登录、密码登录被锁、手机号、两步验证、下线其他设备。
 * 一版模板按 kind 换文案。data: { name, kind, device?, location?, time?, phone?, method?, manageUrl }
 * 只放「发生了什么、在哪、什么时候」，不放验证码或任何能拿去登录的东西。
 */

const KINDS = {
  new_login: {
    S: { en: 'New sign-in to your Gedo account', zh: '你的 Gedo 账户在新设备上登录', ja: 'Gedo アカウントへの新しいログイン' },
    B: {
      en: 'Your Gedo account was just signed in on a device it hasn\'t been used on recently.',
      zh: '你的 Gedo 账户刚刚在一台最近没用过的设备上登录。',
      ja: 'Gedo アカウントに、最近使われていないデバイスからログインがありました。',
    },
  },
  account_locked: {
    S: { en: 'Password sign-in to your Gedo account is paused', zh: '你的 Gedo 账户暂停了密码登录', ja: 'Gedo アカウントのパスワードログインを一時停止しました' },
    B: {
      en: 'We saw many wrong passwords for your account, so password sign-in is paused for 30 minutes. You can still sign in with an email code, Google, or Apple.',
      zh: '你的账户短时间内被输错了很多次密码,密码登录暂停 30 分钟。这段时间你仍可以用邮箱验证码、Google 或 Apple 登录。',
      ja: '短時間にパスワードの誤入力が続いたため、パスワードでのログインを 30 分間停止しました。この間もメールのコード、Google、Apple ではログインできます。',
    },
  },
  mfa_locked: {
    S: { en: 'Someone may know your Gedo password', zh: '可能有人知道了你的 Gedo 密码', ja: 'Gedo のパスワードが知られている可能性があります' },
    B: {
      en: 'Someone got past your password but entered too many wrong two-step verification codes, so verification is paused for a while. If this wasn\'t you, change your password now.',
      zh: '有人通过了你的密码,但两步验证码连续输错,验证暂时停用一段时间。如果这不是你,请立即修改密码。',
      ja: 'パスワードは通過しましたが、2 段階認証のコードの誤入力が続いたため、確認を一時停止しました。ご本人でない場合は、すぐにパスワードを変更してください。',
    },
  },
  phone_bound: {
    S: { en: 'A phone number was added to your Gedo account', zh: '你的 Gedo 账户绑定了手机号', ja: 'Gedo アカウントに電話番号が追加されました' },
    B: {
      en: (p) => `The phone number ${p} is now linked to your Gedo account.`,
      zh: (p) => `手机号 ${p} 已绑定到你的 Gedo 账户。`,
      ja: (p) => `電話番号 ${p} が Gedo アカウントに登録されました。`,
    },
  },
  phone_changed: {
    S: { en: 'The phone number on your Gedo account was changed', zh: '你的 Gedo 账户更换了手机号', ja: 'Gedo アカウントの電話番号が変更されました' },
    B: {
      en: (p) => `The phone number on your Gedo account was changed to ${p}.`,
      zh: (p) => `你的 Gedo 账户的手机号已更换为 ${p}。`,
      ja: (p) => `Gedo アカウントの電話番号が ${p} に変更されました。`,
    },
  },
  phone_removed: {
    S: { en: 'The phone number was removed from your Gedo account', zh: '你的 Gedo 账户解绑了手机号', ja: 'Gedo アカウントから電話番号が削除されました' },
    B: {
      en: (p) => `The phone number ${p} is no longer linked to your Gedo account.`,
      zh: (p) => `手机号 ${p} 已从你的 Gedo 账户解绑。`,
      ja: (p) => `電話番号 ${p} は Gedo アカウントから削除されました。`,
    },
  },
  mfa_enabled: {
    S: { en: 'Two-step verification is on', zh: '两步验证已开启', ja: '2 段階認証をオンにしました' },
    B: {
      en: (m) => `Two-step verification (${m}) was turned on for your Gedo account. Signing in on a new device now also needs a code.`,
      zh: (m) => `你的 Gedo 账户开启了两步验证(${m})。以后在新设备上登录,还要再输一个验证码。`,
      ja: (m) => `Gedo アカウントで 2 段階認証(${m})をオンにしました。新しいデバイスでのログインには、コードの入力も必要になります。`,
    },
  },
  mfa_disabled: {
    S: { en: 'Two-step verification was turned off', zh: '两步验证已关闭', ja: '2 段階認証をオフにしました' },
    B: {
      en: (m) => `Two-step verification (${m}) was turned off for your Gedo account.`,
      zh: (m) => `你的 Gedo 账户关闭了两步验证(${m})。`,
      ja: (m) => `Gedo アカウントの 2 段階認証(${m})をオフにしました。`,
    },
  },
  recovery_codes_generated: {
    S: { en: 'New recovery codes for your Gedo account', zh: '你的 Gedo 账户换了一套恢复码', ja: 'Gedo アカウントのリカバリーコードを再発行しました' },
    B: {
      en: 'A new set of recovery codes was created for your Gedo account. The old codes no longer work.',
      zh: '你的 Gedo 账户生成了一套新的恢复码,旧的恢复码已全部失效。',
      ja: 'Gedo アカウントのリカバリーコードを新しく発行しました。以前のコードは使えなくなりました。',
    },
  },
  sessions_revoked_others: {
    S: { en: 'Other devices were signed out', zh: '其他设备已全部下线', ja: 'ほかのデバイスをすべてログアウトしました' },
    B: {
      en: 'All other devices were signed out of your Gedo account. Only the device that did this is still signed in.',
      zh: '你的 Gedo 账户已让其他所有设备下线,只有发起这次操作的设备仍保持登录。',
      ja: 'Gedo アカウントから、ほかのすべてのデバイスをログアウトしました。この操作をしたデバイスだけがログインしたままです。',
    },
  },
};

const LABELS = {
  device: { en: 'Device', zh: '设备', ja: 'デバイス' },
  location: { en: 'Location', zh: '地区', ja: '地域' },
  time: { en: 'Time', zh: '时间', ja: '日時' },
};

const MANAGE = {
  en: 'Review devices and security',
  zh: '查看设备与账号安全',
  ja: 'デバイスとセキュリティを確認',
};

const IF_YOU = {
  en: 'If this was you, no action is needed.',
  zh: '如果是你本人操作,无需处理。',
  ja: 'ご本人の操作であれば、対応は不要です。',
};

function pick(map, lang) {
  return map[lang] || map.en;
}

export function subject(data, lang) {
  const k = KINDS[data.kind] || KINDS.new_login;
  return pick(k.S, lang);
}

export function content(data, lang) {
  const k = KINDS[data.kind] || KINDS.new_login;
  const raw = pick(k.B, lang);
  const body = typeof raw === 'function' ? raw(data.phone || data.method || '') : raw;
  const rows = [];
  if (data.device) rows.push([pick(LABELS.device, lang), String(data.device)]);
  if (data.location) rows.push([pick(LABELS.location, lang), String(data.location)]);
  if (data.time) rows.push([pick(LABELS.time, lang), String(data.time)]);
  const blocks = [
    { type: 'p', text: greeting(data.name, lang) },
    { type: 'p', text: body },
  ];
  if (rows.length) blocks.push({ type: 'kv', rows });
  if (data.manageUrl) blocks.push({ type: 'button', label: pick(MANAGE, lang), href: data.manageUrl });
  blocks.push({ type: 'note', text: `${pick(IF_YOU, lang)} ${contactIfNotYou(lang)}` });
  blocks.push({ type: 'p', text: signoff(lang) });
  return { previewText: body, blocks };
}

export const SECURITY_ALERT_KINDS = Object.freeze(Object.keys(KINDS));
