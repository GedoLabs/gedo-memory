// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { greeting, signoff } from './_shared.mjs';

const S = {
  en: 'Your parallel life is saved — claim it',
  zh: '你的平行人生已为你保存 —— 注册即可领取',
  ja: 'あなたのパラレルライフを保存しました —— 受け取りましょう',
};
const PRE = {
  en: 'Create a free Gedo account to import your parallel-life story.',
  zh: '注册免费 Gedo 账号，把你的平行人生故事导入智伴。',
  ja: '無料の Gedo アカウントを作成して、パラレルライフの物語を取り込みましょう。',
};
const BODY = {
  en: 'You saved a parallel-life story to this email. Create a free Gedo account to import it into your companion and keep the story going.',
  zh: '你把一段平行人生故事寄存在了这个邮箱。注册免费 Gedo 账号，即可把它导入你的智伴，让故事继续。',
  ja: 'このメールアドレスにパラレルライフの物語を保存しました。無料の Gedo アカウントを作成すると、コンパニオンに取り込んで物語を続けられます。',
};
// 名额提示：不写死具体名额数字（邮件会过期，数字易失真）。占着名额的邮箱达量后也能直接注册
// （registration-gate 按邮箱放行），所以讲「已占好、随时可以注册」；达量后才存档、没占到名额的讲要邀请码。
// data.holdsSpot 缺省按占着算（老预约口径）。
const SPOT_NOTE = {
  spot: {
    en: "Gedo is open for sign-ups in limited numbers, and this email already holds one of the spots. Sign up whenever you're ready, even after the spots run out.",
    zh: 'Gedo 正在限量开放注册，这个邮箱已经占好一个名额。之后随时注册都行，名额满了也不影响。',
    ja: 'Gedo は現在、数量限定でオープン登録中で、このメールアドレスで枠を1つ確保しています。枠が埋まった後でも、いつでも登録できます。',
  },
  full: {
    en: 'This round of open sign-ups is full, so registering now needs an invite code. Your saved story stays here for 90 days.',
    zh: 'Gedo 本轮限量名额已满，现在注册需要邀请码。存档会为你保留 90 天。',
    ja: '今回の数量限定のオープン登録は満員のため、登録には招待コードが必要です。保存した物語は 90 日間保管されます。',
  },
};
const CTA = {
  en: 'Sign up & import',
  zh: '注册并导入',
  ja: '登録して取り込む',
};
const SAVED = { en: 'Saved story', zh: '已保存的故事', ja: '保存された物語' };

export function subject(_data, lang) { return S[lang] || S.en; }

export function content(data, lang) {
  const blocks = [
    { type: 'p', text: greeting(data.name, lang) },
    { type: 'p', text: BODY[lang] || BODY.en },
  ];
  if (data.personaLabel) blocks.push({ type: 'note', text: `${SAVED[lang] || SAVED.en}: ${data.personaLabel}` });
  if (data.signupUrl) blocks.push({ type: 'button', label: CTA[lang] || CTA.en, href: data.signupUrl });
  const note = data?.holdsSpot === false ? SPOT_NOTE.full : SPOT_NOTE.spot;
  blocks.push({ type: 'note', text: note[lang] || note.en });
  blocks.push({ type: 'p', text: signoff(lang) });
  return { previewText: PRE[lang] || PRE.en, blocks };
}
