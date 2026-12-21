// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { greeting, signoff, contactIfNotYou } from './_shared.mjs';
import { RENEWAL_LINES } from './account-suspended.mjs';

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

/**
 * 订阅那一句（12-16，工单 G-YGHD6J：本人要确认「没有在付费的订阅」）：删之前停续订的结果。
 * stopped / manual 照抄停用信；none / already 说一句「不会再扣费」；skipped / 没有这个键（没交端口）不提——那时我们不知道。
 */
const RENEWAL_DELETED = {
  ...RENEWAL_LINES,
  none: {
    en: "You didn't have a paid subscription set to renew, so you won't be charged.",
    zh: '你没有会自动续订的付费订阅，不会再被扣费。',
    ja: '自動更新される有料サブスクリプションはなかったため、今後請求されることはありません。',
  },
  already: {
    en: 'Auto-renew for your subscription was already off, so you won\'t be charged again.',
    zh: '你的订阅自动续订之前已经关闭，之后不会再扣费。',
    ja: 'サブスクリプションの自動更新はすでにオフになっていたため、今後請求されることはありません。',
  },
};
/** 灾备快照那一句：与设置页 deletedMeaning 同一说法（约 56 天，KEEP_WEEKLY=8）。 */
const BACKUPS = {
  en: 'We keep whole-database disaster-recovery snapshots, but they are only ever used to restore the system as a whole — never to recover one person’s deleted content. Your data disappears from those snapshots as they expire, within about 56 days.',
  zh: '我们有整库级别的灾备快照，但它只用于整体故障恢复，不用于找回任何一个人删掉的内容。你的数据最长约 56 天后会随快照自然过期消失。',
  ja: 'データベース全体の災害復旧スナップショットはありますが、システム全体の復旧にのみ使用し、個人が削除した内容の復元には使いません。あなたのデータは約 56 日以内にスナップショットの期限切れとともに消えます。',
};

export function subject(_data, lang) { return S[lang] || S.en; }

export function content(data, lang) {
  const renewal = RENEWAL_DELETED[data.renewal]?.[lang] || RENEWAL_DELETED[data.renewal]?.en || null;
  return {
    previewText: PRE[lang] || PRE.en,
    blocks: [
      { type: 'p', text: greeting(data.name, lang) },
      { type: 'p', text: BODY[lang] || BODY.en },
      ...(renewal ? [{ type: 'p', text: renewal }] : []),
      { type: 'p', text: BACKUPS[lang] || BACKUPS.en },
      { type: 'note', text: contactIfNotYou(lang) },
      { type: 'p', text: signoff(lang) },
    ],
  };
}
