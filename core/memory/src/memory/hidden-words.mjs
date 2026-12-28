// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 隐去的那一截写成话。
 *
 * 共用脱敏器（persona/redactor.mjs）留下的是 [ADDRESS] 这类记号。给外面的 AI 的、护照预览里的，按你账号的语言写成
 * 「（地址已隐去）」：对方读得懂这里少了什么，你看预览也不用猜代号。
 * Gedo 世界照旧拿记号，它的界面自己换（web/lib/world/masked.ts）；分身、训练数据不走这里。
 */
const t = (zh, en, ja) => Object.freeze({ zh, en, ja });
const ID_NUMBER = t('（证件号已隐去）', '(ID number hidden)', '（証明書番号は伏せています）');
const CARD_NUMBER = t('（卡号已隐去）', '(card number hidden)', '（カード番号は伏せています）');
const WORDS = Object.freeze({
  ADDRESS: t('（地址已隐去）', '(address hidden)', '（住所は伏せています）'),
  EMAIL: t('（邮箱已隐去）', '(email hidden)', '（メールアドレスは伏せています）'),
  PHONE: t('（号码已隐去）', '(number hidden)', '（番号は伏せています）'),   // 认电话的规则也会认到别的长数字，只说「号码」
  ID: ID_NUMBER, PASSPORT: ID_NUMBER, CARD: CARD_NUMBER, BANK_ACCOUNT: CARD_NUMBER,
  IP: t('（网络地址已隐去）', '(IP address hidden)', '（IP アドレスは伏せています）'),
  URL_WITH_SECRET: t('（链接已隐去）', '(link hidden)', '（リンクは伏せています）'),
});
/** 提到密码、密钥的，那一整段不给。 */
const SECRET = t('（提到密码或密钥，已隐去）', '(hidden: mentions a password or key)', '（パスワードや鍵に触れているため伏せています）');

/** 挨着的几个同样的记号只说一遍：一个住址常被认成两三截。 */
const MARK = new RegExp(`([ \\t]*)\\[(${Object.keys(WORDS).join('|')})\\](?:[ \\t]*\\[\\2\\])*([ \\t]*)`, 'g');

/** @param {string} text 脱敏器换过记号的那一句 @param {'zh'|'en'|'ja'} lang */
export const hiddenInWords = (text, lang) => text.replace(MARK, (_, before, kind, after) =>
  (lang === 'en' ? `${before}${WORDS[kind].en}${after}` : WORDS[kind][lang]));   // 全角括号两边自己带着空

export const secretInWords = (lang) => SECRET[lang];
