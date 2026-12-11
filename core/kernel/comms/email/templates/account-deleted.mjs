// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { greeting, signoff, contactIfNotYou } from './_shared.mjs';

const S = { en: 'Your Gedo account was deleted', zh: '你的 Gedo 账户已删除', ja: 'Gedo アカウントが削除されました' };
const PRE = {
  en: 'Your Gedo account and data have been deleted.',
  zh: '你的 Gedo 账户及数据已被删除。',
  ja: 'Gedo アカウントとデータが削除されました。',
};
const BODY = {
  en: "Your Gedo account and its data have been deleted. We're sorry to see you go.",
  zh: '你的 Gedo 账户及相关数据已被删除。很遗憾与你告别。',
  ja: 'Gedo アカウントとそのデータが削除されました。ご利用ありがとうございました。',
};

export function subject(_data, lang) { return S[lang] || S.en; }

export function content(data, lang) {
  return {
    previewText: PRE[lang] || PRE.en,
    blocks: [
      { type: 'p', text: greeting(data.name, lang) },
      { type: 'p', text: BODY[lang] || BODY.en },
      { type: 'note', text: contactIfNotYou(lang) },
      { type: 'p', text: signoff(lang) },
    ],
  };
}
