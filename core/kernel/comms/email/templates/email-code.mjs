// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { greeting, signoff, contactIfNotYou } from './_shared.mjs';

/**
 * 安全操作验证码(注册 / 改邮箱 / 改密码三用途共用一版模板)。
 * data: { name, code, purpose, minutes }
 */

const S = {
  en: (code) => `${code} is your Gedo verification code`,
  zh: (code) => `${code} 是你的 Gedo 验证码`,
  ja: (code) => `${code} は Gedo の確認コードです`,
};

const PRE = {
  en: 'Enter this code to continue — it expires shortly.',
  zh: '输入这个验证码继续,有效期很短。',
  ja: 'このコードを入力して続行してください。有効期限は短めです。',
};

const BODY = {
  // 验证码登录即注册（Q15）：同一封信既能登入老账号，也能给新邮箱建号
  login: {
    en: "Use this code to sign in to Gedo. If you don't have an account yet, it creates one for you.",
    zh: '用这个验证码登录 Gedo。还没有账户的话,验证后会直接为你创建。',
    ja: 'このコードで Gedo にログインできます。アカウントがまだない場合は、確認後に作成されます。',
  },
  signup: {
    en: 'Use this code to finish creating your Gedo account.',
    zh: '用这个验证码完成 Gedo 账户注册。',
    ja: 'このコードを入力して Gedo アカウントの登録を完了してください。',
  },
  email_change: {
    en: 'Use this code to confirm this address as the new email for your Gedo account.',
    zh: '用这个验证码确认把该邮箱设为 Gedo 账户的新邮箱。',
    ja: 'このコードを入力して、このアドレスを Gedo アカウントの新しいメールアドレスとして確認してください。',
  },
  password_change: {
    en: 'Use this code to confirm the password change on your Gedo account.',
    zh: '用这个验证码确认修改 Gedo 账户密码。',
    ja: 'このコードを入力して、Gedo アカウントのパスワード変更を確認してください。',
  },
  // 敏感操作前的二次验证：码发到账号邮箱
  step_up: {
    en: "Use this code to confirm it's you before changing your Gedo account's security settings.",
    zh: '用这个验证码确认是你本人在修改 Gedo 账户的安全设置。',
    ja: 'このコードを入力して、Gedo アカウントのセキュリティ設定を変更するのがご本人であることを確認してください。',
  },
  // 在别人的分身页上发合作 / 机会 / 预约（没登录，码发到填的那个邮箱）：证明这是你的邮箱，主人才回得到你
  persona_request: {
    en: "Use this code to send your request on an avatar page on Gedo. The page's owner will see this address so they can reply to you.",
    zh: '用这个验证码把你的请求送出去（Gedo 上的一个分身页）。页面的主人会看到这个邮箱，用来回复你。',
    ja: 'このコードを入力すると、Gedo の分身ページにリクエストを送れます。ページの持ち主には、返信用にこのアドレスが表示されます。',
  },
  // 收件地址加一个发件邮箱（码发到要加的那个邮箱）
  inbound_sender: {
    en: 'Use this code to confirm that emails you forward from this address can be received into your Gedo account.',
    zh: '用这个验证码确认:从这个邮箱转发给 Gedo 的邮件,可以收进你的账户。',
    ja: 'このコードを入力して、このアドレスから Gedo に転送するメールをアカウントで受け取れるようにしてください。',
  },
};

const EXPIRY = {
  en: (m) => `This code expires in ${m} minutes and can be used once.`,
  zh: (m) => `验证码 ${m} 分钟内有效,且只能使用一次。`,
  ja: (m) => `このコードの有効期限は${m}分で、1回のみ使用できます。`,
};

// 注册是陌生人也可能触发的场景(有人打错邮箱),忽略即可;账号内的两个操作属于
// 安全事件,措辞升级为"请联系我们"。
const IGNORE = {
  en: "If you didn't request this code, you can safely ignore this email — no account is created without it.",
  zh: '如果这个验证码不是你请求的,忽略此邮件即可——没有它不会创建任何账户。',
  ja: 'このコードに心当たりがない場合は、このメールを無視してください。コードなしにアカウントが作成されることはありません。',
};

// 登录码：陌生人也可能打错邮箱触发，忽略即可；没有码谁也登不进来
const IGNORE_LOGIN = {
  en: "If you didn't request this code, you can safely ignore this email — nobody can sign in without it.",
  zh: '如果这个验证码不是你请求的,忽略此邮件即可——没有它谁也登不进你的账户。',
  ja: 'このコードに心当たりがない場合は、このメールを無視してください。コードがなければ誰もログインできません。',
};

// 分身页上的请求：有人打错了邮箱也说不定，忽略即可；没有码，请求不会送出
const IGNORE_REQUEST = {
  en: "If you didn't request this code, you can safely ignore this email — without it, nothing is sent.",
  zh: '如果这个验证码不是你请求的,忽略此邮件即可——没有它,什么都不会送出。',
  ja: 'このコードに心当たりがない場合は、このメールを無視してください。コードがなければ何も送信されません。',
};

// 加发件邮箱：码是别人账户里的人填了这个地址触发的也说不定，忽略即可；没有码，这个地址转发的信一封也收不进去
const IGNORE_SENDER = {
  en: "If you didn't request this code, you can safely ignore this email — without it, nothing forwarded from this address is accepted.",
  zh: '如果这个验证码不是你请求的,忽略此邮件即可——没有它,从这个邮箱转发的邮件一封也不会被收下。',
  ja: 'このコードに心当たりがない場合は、このメールを無視してください。コードがなければ、このアドレスから転送されたメールは受け取られません。',
};

export function subject(data, lang) {
  const f = S[lang] || S.en;
  return f(String(data.code || ''));
}

export function content(data, lang) {
  const purpose = BODY[data.purpose] ? data.purpose : 'signup';
  const minutes = Number(data.minutes) > 0 ? Number(data.minutes) : 10;
  const body = BODY[purpose][lang] || BODY[purpose].en;
  const expiry = (EXPIRY[lang] || EXPIRY.en)(minutes);
  const tail = purpose === 'signup' ? IGNORE[lang] || IGNORE.en
    : purpose === 'login' ? IGNORE_LOGIN[lang] || IGNORE_LOGIN.en
      : purpose === 'inbound_sender' ? IGNORE_SENDER[lang] || IGNORE_SENDER.en
        : purpose === 'persona_request' ? IGNORE_REQUEST[lang] || IGNORE_REQUEST.en
        : contactIfNotYou(lang);

  return {
    previewText: PRE[lang] || PRE.en,
    blocks: [
      { type: 'p', text: greeting(data.name, lang) },
      { type: 'p', text: body },
      { type: 'code', value: String(data.code || '') },
      { type: 'note', text: expiry },
      { type: 'note', text: tail },
      { type: 'p', text: signoff(lang) },
    ],
  };
}
