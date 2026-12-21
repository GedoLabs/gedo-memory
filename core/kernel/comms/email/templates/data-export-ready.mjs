// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 代为导出的下载信。
// 停用中的账号登不进来，本人写信到客服申请导出、核实后由运营办；包与链接只经这封信到账号邮箱，运营看不到内容、拿不到链接。
// 链接 72 小时内有效、期内可下多次；同一个人再申请一次，这一封里的链接作废。
// 包与本人在「记忆导出」里下的 .gmp 是同一份（ZIP，能解压，也能导入回 Gedo）。
import { greeting, signoff, pasteLinkLabel } from './_shared.mjs';

const S = { en: 'Your Gedo data export is ready', zh: '你的 Gedo 数据导出已备好', ja: 'Gedo データのエクスポートの準備ができました' };
const PRE = {
  en: 'Download the export of your Gedo account data.',
  zh: '下载你的 Gedo 账号数据导出包。',
  ja: 'Gedo アカウントのデータのエクスポートをダウンロードできます。',
};
const BODY = {
  en: 'As you asked our support team, we prepared an export of your Gedo account data. Download it with the button below.',
  zh: '按你向客服提出的申请，我们准备好了你的 Gedo 账号数据导出包。点击下方按钮下载。',
  ja: 'サポートへのご依頼にもとづき、Gedo アカウントのデータをエクスポートしました。下のボタンからダウンロードしてください。',
};
const FORMAT = {
  en: "It's a .gmp file, which is a ZIP archive: open it with any unzip tool, or import it back into Gedo.",
  zh: '文件是 .gmp 格式，也就是一个 ZIP 压缩包：可以用任意解压工具打开，也可以导入回 Gedo。',
  ja: 'ファイルは .gmp 形式（ZIP アーカイブ）です。一般的な解凍ツールで開くか、Gedo に再インポートできます。',
};
const CTA = { en: 'Download your data', zh: '下载你的数据', ja: 'データをダウンロード' };
const NOTE = {
  en: (d) => `This link works until ${d} (72 hours). Anyone with the link can download your data, so don't forward this email. If you didn't ask for an export, reply to this email or write to support@gedo.ai.`,
  zh: (d) => `链接在 ${d} 前有效（72 小时）。拿到链接的人都能下载你的数据，请不要转发这封信。如果你没有申请过导出，请回复这封信或写信到 support@gedo.ai。`,
  ja: (d) => `このリンクは ${d} まで（72 時間）有効です。リンクを知っている人は誰でもデータをダウンロードできるため、このメールは転送しないでください。エクスポートを依頼していない場合は、このメールに返信するか support@gedo.ai までご連絡ください。`,
};

export function subject(_data, lang) { return S[lang] || S.en; }

export function content(data, lang) {
  const note = NOTE[lang] || NOTE.en;
  return {
    previewText: PRE[lang] || PRE.en,
    blocks: [
      { type: 'p', text: greeting(data.name, lang) },
      { type: 'p', text: BODY[lang] || BODY.en },
      { type: 'p', text: FORMAT[lang] || FORMAT.en },
      { type: 'button', label: CTA[lang] || CTA.en, href: data.downloadUrl },
      { type: 'note', text: note(data.expires || '') },
      { type: 'link', label: pasteLinkLabel(lang), href: data.downloadUrl },
      { type: 'p', text: signoff(lang) },
    ],
  };
}
