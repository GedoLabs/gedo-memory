// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 账号解封的通知信：运营手动解封、申诉通过时发；限期到期不发
// （到期日在封禁信里写过）。连接器与例行任务封禁时停掉了、解封不自动打开（SSRF 文档 D4），信里说一句；
// 封禁时我们关了订阅自动续订的（data.renewal === 'stopped'），再说一句续订也不会自动恢复。
// 这两句与申诉通过的回复逐字相同，ops 的测试钉着。
import { greeting, signoff } from './_shared.mjs';

const S = { en: 'Your Gedo account has been restored', zh: '你的 Gedo 账号已恢复', ja: 'Gedo アカウントが再開されました' };
const PRE = {
  en: 'Your Gedo account has been restored, and you can sign in again.',
  zh: '你的 Gedo 账号已恢复，可以重新登录了。',
  ja: 'Gedo アカウントが再開されました。再度ログインできます。',
};
const STAY_OFF = {
  en: 'Connectors and routines that were turned off stay off. Turn them back on in settings if you need them.',
  zh: '停用期间关掉的连接器和例行任务不会自动打开，需要的话到设置里重新打开。',
  ja: '停止中にオフになったコネクタとルーティンはオフのままです。必要に応じて設定から再度オンにしてください。',
};
const RENEWAL_OFF = {
  en: 'Auto-renew for your subscription was turned off during the suspension and stays off. Turn it back on from the subscription page in settings if you need it.',
  zh: '停用时关掉的订阅自动续订也不会自动恢复，需要的话到设置里的订阅页重新开启。',
  ja: '停止中にオフになったサブスクリプションの自動更新もオフのままです。必要に応じて設定のサブスクリプション画面から再度オンにしてください。',
};
const CTA = { en: 'Sign in to Gedo', zh: '登录 Gedo', ja: 'Gedo にログイン' };

export function subject(_data, lang) { return S[lang] || S.en; }

export function content(data, lang) {
  return {
    previewText: PRE[lang] || PRE.en,
    blocks: [
      { type: 'p', text: greeting(data.name, lang) },
      { type: 'p', text: PRE[lang] || PRE.en },
      { type: 'p', text: STAY_OFF[lang] || STAY_OFF.en },
      ...(data.renewal === 'stopped' ? [{ type: 'p', text: RENEWAL_OFF[lang] || RENEWAL_OFF.en }] : []),
      { type: 'button', label: CTA[lang] || CTA.en, href: data.loginUrl },
      { type: 'p', text: signoff(lang) },
    ],
  };
}
