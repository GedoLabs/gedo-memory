// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 账号封禁的通知信。两处发：运营封禁时（勾了「给用户发通知信」）、
// 被封的邮箱来要验证码 / 找回密码时（不发码，改发这一封；接口回包与平常一样）。措辞中性：写原因类别（五类之一，
// 对上服务条款「可接受使用」），不写内部说明与证据（规则文档 §1 第 3 条，12-04 用户拍）。
// 原因类别的叫法与 web（auth.banned.reason.*）、App（同名键）逐字相同，backend test/ban-reason-copy.test.mjs 钉着。
// 封禁时停续订的结果（data.renewal，见内核合同 BAN_RENEWAL_STATES）：stopped → 说我们关了自动续订、本期不退；
// manual（App Store）→ 请本人去 iPhone 的订阅设置取消；别的不提。
// 申诉按钮指向官网客服页并预选「账号被停用」（未登录通道，邮箱验证码证明本人）。
import { greeting, signoff, pasteLinkLabel } from './_shared.mjs';

const S = { en: 'Your Gedo account has been suspended', zh: '你的 Gedo 账号已停用', ja: 'Gedo アカウントが停止されました' };
const PRE = {
  en: "Your Gedo account has been suspended. If you think this is a mistake, you can submit an appeal.",
  zh: '你的 Gedo 账号已停用。如果你认为这是误判，可以提交申诉。',
  ja: 'Gedo アカウントが停止されました。誤りだと思われる場合は、異議を申し立てることができます。',
};
const BODY = {
  en: "Your Gedo account has been suspended, so you can't sign in or use it for now.",
  zh: '你的 Gedo 账号已停用，暂时无法登录和使用。',
  ja: 'Gedo アカウントが停止されたため、現在ログインやご利用ができません。',
};
const UNTIL = {
  en: (d) => `Access returns on ${d}.`,
  zh: (d) => `将于 ${d} 恢复。`,
  ja: (d) => `${d} に再開されます。`,
};
const APPEAL = {
  en: "If you think this is a mistake, you can submit an appeal and we'll get back to you.",
  zh: '如果你认为这是误判，可以提交申诉，我们会尽快回复。',
  ja: '誤りだと思われる場合は、異議を申し立てることができます。確認のうえご連絡します。',
};
/** 原因类别（BAN_REASONS 的五个代码）。 */
export const REASON_LABELS = Object.freeze({
  en: {
    security_abuse: 'Unauthorized access, probing or interference with the service',
    spam: 'Bulk sign-ups, mass messaging or other abuse',
    fraud: 'Fraud or payment abuse',
    harmful_content: 'Illegal, harassing or other harmful content',
    other: 'Violation of the Terms of Service',
  },
  zh: {
    security_abuse: '未经授权访问、探测或干扰本服务',
    spam: '批量注册、群发或其他滥用',
    fraud: '欺诈或付款滥用',
    harmful_content: '违法、骚扰或其他有害内容',
    other: '违反服务条款',
  },
  ja: {
    security_abuse: '不正アクセス、探査、またはサービスへの妨害',
    spam: '一括登録、大量送信、その他の不正利用',
    fraud: '詐欺または支払いの不正利用',
    harmful_content: '違法、ハラスメント、その他の有害なコンテンツ',
    other: '利用規約への違反',
  },
});
const REASON = {
  en: (label) => `Reason: ${label}.`,
  zh: (label) => `原因：${label}。`,
  ja: (label) => `理由：${label}`,
};
/** 停续订的结果（stopped / manual）各一句；别的不提。 */
export const RENEWAL_LINES = Object.freeze({
  stopped: {
    en: "We've turned off auto-renew for your subscription, so you won't be charged again. The current period isn't refunded.",
    zh: '我们已关闭你的订阅自动续订，之后不会再扣费；已付的本期费用不退。',
    ja: 'サブスクリプションの自動更新をオフにしました。今後請求されることはありません。お支払い済みの今期分は返金されません。',
  },
  manual: {
    en: "Your subscription was purchased through the App Store, so we can't stop it for you. To avoid further charges, open Settings on your iPhone, tap your name, then Subscriptions, and cancel it there.",
    zh: '你的订阅是在 App Store 购买的，我们无法替你停止续订。如果不想再被扣费，请在 iPhone 的「设置」里点你的名字，进入「订阅」取消。',
    ja: 'サブスクリプションは App Store で購入されたため、当社では停止できません。今後の請求を止めるには、iPhone の「設定」で自分の名前をタップし、「サブスクリプション」から解約してください。',
  },
});
const CTA = { en: 'Submit an appeal', zh: '提交申诉', ja: '異議を申し立てる' };
const NOTE = {
  en: "Your data is still there and hasn't been deleted.",
  zh: '你的数据都还在，没有被删除。',
  ja: 'データは削除されていません。',
};

export function subject(_data, lang) { return S[lang] || S.en; }

export function content(data, lang) {
  const until = data.until ? (UNTIL[lang] || UNTIL.en)(data.until) : null;
  const labels = REASON_LABELS[lang] || REASON_LABELS.en;
  const reason = data.reason ? (REASON[lang] || REASON.en)(labels[data.reason] || labels.other) : null;
  const renewal = RENEWAL_LINES[data.renewal]?.[lang] || RENEWAL_LINES[data.renewal]?.en || null;
  return {
    previewText: PRE[lang] || PRE.en,
    blocks: [
      { type: 'p', text: greeting(data.name, lang) },
      { type: 'p', text: until ? `${BODY[lang] || BODY.en} ${until}` : (BODY[lang] || BODY.en) },
      ...(reason ? [{ type: 'p', text: reason }] : []),
      ...(renewal ? [{ type: 'p', text: renewal }] : []),
      { type: 'p', text: APPEAL[lang] || APPEAL.en },
      { type: 'button', label: CTA[lang] || CTA.en, href: data.appealUrl },
      { type: 'note', text: NOTE[lang] || NOTE.en },
      { type: 'link', label: pasteLinkLabel(lang), href: data.appealUrl },
      { type: 'p', text: signoff(lang) },
    ],
  };
}
