// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { greeting, signoff, pasteLinkLabel } from './_shared.mjs';

/**
 * 登录外客服工单回执。
 * data: { ref, code, threadUrl, minutes }
 *
 * 一封信同时承担两件事：**验证码**（证明控这个信箱，工单才进队列）与**工单链接**
 * （之后凭它查看与追问，不必登录）。
 *
 * ⚠ 措辞上**绝不确认「这个邮箱有没有账号」** —— 这封信本身就是登录外通道的一部分，
 * 而那条铁律的意义正在于此：任何按输入变化的表述都会把客服做成账号枚举器。
 */

const S = {
  en: (ref) => `We got your message (${ref})`,
  zh: (ref) => `我们收到了你的消息（${ref}）`,
  ja: (ref) => `ご連絡を受け取りました（${ref}）`,
};

const PRE = {
  en: 'Enter the code to open your ticket, then use the link to follow it.',
  zh: '输入验证码让工单进入处理队列，之后用链接跟进。',
  ja: 'コードを入力するとチケットが受付されます。その後はリンクで確認できます。',
};

const BODY = {
  en: 'Enter this code on the support page to confirm this address. Your ticket only reaches us after that — it is how we know the message really came from this mailbox.',
  zh: '在支持页面输入这个验证码确认这个邮箱。工单在那之后才会到我们手上——这是我们确认消息确实来自这个信箱的方式。',
  ja: 'サポートページでこのコードを入力し、このアドレスをご確認ください。チケットはその後に受付されます。メッセージがこのメールボックスから送られたことを確認するための手順です。',
};

const EXPIRY = {
  en: (m) => `The code expires in ${m} minutes and can be used once.`,
  zh: (m) => `验证码 ${m} 分钟内有效，且只能使用一次。`,
  ja: (m) => `コードの有効期限は${m}分で、1回のみ使用できます。`,
};

const CTA = { en: 'Open your ticket', zh: '打开工单', ja: 'チケットを開く' };

const KEEP = {
  en: 'Keep this link — it is how you check and reply to this ticket without signing in.',
  zh: '这个链接请留着——不用登录也能用它查看和追加说明。',
  ja: 'このリンクは保管してください。ログインせずにチケットの確認と返信ができます。',
};

// 「不是你？」的措辞刻意中性：不说「你的账号」，因为我们此刻并不知道（也不该透露）
// 这个邮箱是否有账号。
const IGNORE = {
  en: "If you didn't write to us, you can ignore this email — nothing happens until the code is entered.",
  zh: '如果你没给我们写过信，忽略这封邮件即可——在输入验证码之前什么都不会发生。',
  ja: 'お心当たりがない場合は、このメールを無視してください。コードが入力されるまで何も起こりません。',
};

export function subject(data, lang) {
  return (S[lang] || S.en)(String(data.ref || ''));
}

export function content(data, lang) {
  const minutes = Number(data.minutes) > 0 ? Number(data.minutes) : 10;
  return {
    previewText: PRE[lang] || PRE.en,
    blocks: [
      { type: 'p', text: greeting(null, lang) },
      { type: 'p', text: BODY[lang] || BODY.en },
      { type: 'code', value: String(data.code || '') },
      { type: 'note', text: (EXPIRY[lang] || EXPIRY.en)(minutes) },
      { type: 'button', label: CTA[lang] || CTA.en, href: data.threadUrl },
      { type: 'note', text: KEEP[lang] || KEEP.en },
      { type: 'link', label: pasteLinkLabel(lang), href: data.threadUrl },
      { type: 'note', text: IGNORE[lang] || IGNORE.en },
      { type: 'p', text: signoff(lang) },
    ],
  };
}
