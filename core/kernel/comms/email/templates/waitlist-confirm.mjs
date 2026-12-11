// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { greeting, signoff } from './_shared.mjs';

// 两种状态，由 /v1/waitlist 在写入前判定后传入：
// - holdsSpot＝这个邮箱占着一个开放注册名额（计入 registrationStats.reserved）。占着名额的邮箱
//   达量后也能直接注册（registration-gate 按邮箱放行），所以讲「随时可以注册」，带注册按钮。
// - 否则＝本轮名额已满后的候补，讲「邀请码发放时通知你」。
const S = {
  spot: { en: 'Your spot on Gedo is reserved', zh: '你的 Gedo 名额已占好', ja: 'Gedo の一席を確保しました' },
  wait: { en: "You're on the Gedo waitlist", zh: '你已加入 Gedo 候补名单', ja: 'Gedo のウェイトリストに登録しました' },
};
const PRE = {
  spot: {
    en: 'This email now holds one of the limited spots.',
    zh: '这个邮箱已占用一个限量名额。',
    ja: 'このメールアドレスで限定枠を1つ確保しました。',
  },
  wait: {
    en: 'Thanks for joining the Gedo waitlist.',
    zh: '谢谢你加入 Gedo 候补名单。',
    ja: 'Gedo のウェイトリストにご登録ありがとうございます。',
  },
};
const BODY = {
  spot: {
    en: "Thanks for reserving a spot. Gedo is open for sign-ups in limited numbers, and this email now holds one of the spots. Sign up with it whenever you're ready, even after the spots run out.",
    zh: '谢谢你来占名额。Gedo 正在限量开放注册，这个邮箱已经占好一个名额。之后随时用它注册都行，名额满了也不影响。',
    ja: '一席のご確保ありがとうございます。Gedo は現在、数量限定でオープン登録中で、このメールアドレスで枠を1つ確保しました。枠が埋まった後でも、このアドレスでいつでも登録できます。',
  },
  wait: {
    en: "Thanks for joining the Gedo waitlist. This round of open sign-ups is full, so we'll email you an invite code as soon as one is available.",
    zh: '谢谢你加入 Gedo 候补名单。本轮限量名额已满，邀请码发放时我们会第一时间发邮件给你。',
    ja: 'Gedo のウェイトリストにご登録ありがとうございます。今回の数量限定のオープン登録は満員のため、招待コードをご用意でき次第メールでお送りします。',
  },
};
const CTA = { en: 'Sign up now', zh: '现在去注册', ja: '今すぐ登録' };

const pick = (table, lang) => table[lang] || table.en;

export function subject(data, lang) {
  return pick(data?.holdsSpot ? S.spot : S.wait, lang);
}

export function content(data, lang) {
  const kind = data?.holdsSpot ? 'spot' : 'wait';
  const blocks = [
    { type: 'p', text: greeting(data.name, lang) },
    { type: 'p', text: pick(BODY[kind], lang) },
  ];
  if (kind === 'spot' && data.signupUrl) blocks.push({ type: 'button', label: pick(CTA, lang), href: data.signupUrl });
  blocks.push({ type: 'p', text: signoff(lang) });
  return { previewText: pick(PRE[kind], lang), blocks };
}
