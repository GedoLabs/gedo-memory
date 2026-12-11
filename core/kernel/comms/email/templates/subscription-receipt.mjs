// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { greeting, signoff, tierLabel, intervalLabel } from './_shared.mjs';

const S = { en: 'Your Gedo subscription is active', zh: '你的 Gedo 订阅已生效', ja: 'Gedo サブスクリプションが有効になりました' };
const PRE = {
  en: 'Thanks for subscribing to Gedo.',
  zh: '感谢订阅 Gedo。',
  ja: 'Gedo をご利用いただきありがとうございます。',
};
const BODY = {
  en: 'Thanks for subscribing to Gedo. Here are your details:',
  zh: '感谢订阅 Gedo。以下是你的订阅详情:',
  ja: 'Gedo をご利用いただきありがとうございます。ご契約内容は以下のとおりです:',
};
const LABELS = {
  en: { plan: 'Plan', billing: 'Billing', renews: 'Renews on' },
  zh: { plan: '套餐', billing: '计费周期', renews: '下次续费' },
  ja: { plan: 'プラン', billing: '請求', renews: '次回更新' },
};
const CTA = { en: 'Manage subscription', zh: '管理订阅', ja: 'サブスクリプションを管理' };

export function subject(_data, lang) { return S[lang] || S.en; }

export function content(data, lang) {
  const L = LABELS[lang] || LABELS.en;
  const rows = [
    [L.plan, tierLabel(data.tier)],
    [L.billing, intervalLabel(data.interval, lang)],
  ];
  if (data.periodEnd) rows.push([L.renews, data.periodEnd]);

  const blocks = [
    { type: 'p', text: greeting(data.name, lang) },
    { type: 'p', text: BODY[lang] || BODY.en },
    { type: 'kv', rows },
  ];
  if (data.manageUrl) blocks.push({ type: 'button', label: CTA[lang] || CTA.en, href: data.manageUrl });
  blocks.push({ type: 'p', text: signoff(lang) });

  return { previewText: PRE[lang] || PRE.en, blocks };
}
