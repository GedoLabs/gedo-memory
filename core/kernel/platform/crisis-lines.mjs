// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 危机热线。纯数据 + 纯函数，不连库。
 *
 * 用的人：chat 的 `chat.crisis_line` 上下文块（智伴在用户流露自伤念头时报这里的号码）；网页的公开页 /safety 列的是同一张表
 *（web 进不了内核，号码在 packages/i18n-messages 的 marketing.json `safety.*` 里另抄一份——改号码两处一起改）。
 *
 * 核实（2026-11-24）：
 *   SG  Samaritans of Singapore 1767（24 小时）、CareText WhatsApp 9151 1767；National mindline 1771（24 小时）、WhatsApp 6669 1771；急救 995
 *       —— sos.org.sg 服务一览、moh.gov.sg 心理健康服务页
 *   US  988 Suicide & Crisis Lifeline：打或发短信 988，网聊 988lifeline.org/chat（24 小时）；急救 911 —— samhsa.gov / fcc.gov
 *   JP  いのちの電話：フリーダイヤル 0120-783-556（毎日 16–21 時、毎月 10 日は 8 時〜翌 8 時）、ナビダイヤル 0570-783-556（毎日 10–22 時、有料）；
 *       急救 119 —— mhlw.go.jp 相談窓口ページ
 *   其余  findahelpline.com（按国家查的国际名录）
 */

export const CRISIS_DIRECTORY_URL = 'https://findahelpline.com';

const H24 = { zh: '24 小时', en: '24 hours', ja: '24時間' };

export const CRISIS_LINES = Object.freeze({
  SG: Object.freeze({
    country: { zh: '新加坡', en: 'Singapore', ja: 'シンガポール' },
    emergency: '995',
    lines: Object.freeze([
      { name: { zh: '新加坡援人协会（SOS）', en: 'Samaritans of Singapore (SOS)', ja: 'Samaritans of Singapore（SOS）' }, phone: '1767', hours: H24, also: 'WhatsApp 9151 1767' },
      { name: { zh: '国家心理热线 mindline', en: 'National mindline', ja: 'National mindline' }, phone: '1771', hours: H24, also: 'WhatsApp 6669 1771' },
    ]),
  }),
  US: Object.freeze({
    country: { zh: '美国', en: 'the United States', ja: 'アメリカ' },
    emergency: '911',
    lines: Object.freeze([
      { name: { zh: '988 自杀与危机热线', en: '988 Suicide & Crisis Lifeline', ja: '988 Suicide & Crisis Lifeline' }, phone: '988', hours: H24, also: { zh: '也可以发短信到 988，或在 988lifeline.org/chat 网聊', en: 'or text 988, or chat at 988lifeline.org/chat', ja: '988 へのテキスト、988lifeline.org/chat のチャットも可' } },
    ]),
  }),
  JP: Object.freeze({
    country: { zh: '日本', en: 'Japan', ja: '日本' },
    emergency: '119',
    lines: Object.freeze([
      { name: { zh: '生命热线（いのちの電話）', en: 'Inochi no Denwa', ja: 'いのちの電話' }, phone: '0120-783-556', hours: { zh: '每天 16–21 点，每月 10 日 8 点至次日 8 点，免费', en: 'daily 16:00–21:00, and 8:00 to 8:00 the next day on the 10th of each month; free', ja: '毎日16時〜21時、毎月10日は8時〜翌8時、無料' } },
      { name: { zh: '生命热线（いのちの電話）', en: 'Inochi no Denwa', ja: 'いのちの電話' }, phone: '0570-783-556', hours: { zh: '每天 10–22 点，收通话费', en: 'daily 10:00–22:00; call charges apply', ja: '毎日10時〜22時、通話料有料' } },
    ]),
  }),
});

const LANGS = ['zh', 'en', 'ja'];
const langOf = (lang) => {
  const l = String(lang || '').toLowerCase();
  return LANGS.find((x) => l.startsWith(x)) || 'zh';
};
const pick = (v, lang) => (v && typeof v === 'object' ? v[lang] ?? v.en : v);

/** 'sg' / ' SG ' → 'SG'；不是两个字母（含 Cloudflare 的 XX / T1）→ null */
export function normalizeCountry(country) {
  const c = String(country || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== 'XX' && c !== 'T1' ? c : null;
}

/** 这个国家有没有收录的热线；没有 → null（调用方给国际名录） */
export function crisisLinesFor(country) {
  const c = normalizeCountry(country);
  return (c && CRISIS_LINES[c]) || null;
}

/**
 * 上下文块的正文（给模型看，不直接给用户）：收录了的国家列号码与时段；没收录或不知道在哪，只给国际名录、明说不要报具体号码。
 * @param {string|null} country 居住国，缺省用所在地（调用方决定先后）
 * @param {string} lang 'zh' | 'en' | 'ja'
 */
export function renderCrisisBlock(country, lang = 'zh') {
  const L = langOf(lang);
  const entry = crisisLinesFor(country);
  const line = (x) => {
    const also = pick(x.also, L);
    if (L === 'en') return `- ${pick(x.name, L)}: ${x.phone} (${pick(x.hours, L)}${also ? `; ${also}` : ''})`;
    if (L === 'ja') return `- ${pick(x.name, L)}：${x.phone}（${pick(x.hours, L)}${also ? `／${also}` : ''}）`;
    return `- ${pick(x.name, L)}：${x.phone}（${pick(x.hours, L)}${also ? `；${also}` : ''}）`;
  };
  if (!entry) {
    if (L === 'en') return `## Crisis lines\nWe don't have a verified crisis line for where this person is. If they show thoughts of self-harm or suicide, suggest their local emergency number or a local crisis line, and mention they can look one up by country at ${CRISIS_DIRECTORY_URL}. Never make up a phone number.`;
    if (L === 'ja') return `## 相談窓口\nこの人がいる国の相談窓口は確認できていません。自傷や自殺の気持ちが見えたら、地元の緊急通報番号か相談窓口をすすめ、${CRISIS_DIRECTORY_URL} で国ごとに探せることを伝えてください。電話番号を作らないこと。`;
    return `## 危机热线\n还没有这位用户所在国家核实过的热线。对方流露自伤或轻生念头时，建议联系当地的急救电话或心理援助热线，也可以在 ${CRISIS_DIRECTORY_URL} 按国家查。不要编号码。`;
  }
  const where = pick(entry.country, L);
  const lines = entry.lines.map(line).join('\n');
  if (L === 'en') return `## Crisis lines (for ${where})\nIf this person shows thoughts of self-harm or suicide, follow the crisis rule above. When you point them to help, use only these numbers, never one from another country:\n${lines}\nIf their life is in immediate danger: call ${entry.emergency} first.`;
  if (L === 'ja') return `## 相談窓口（${where}）\n自傷や自殺の気持ちが見えたら、上の危機対応のルールに従ってください。窓口を伝えるときはこの番号だけを使い、ほかの国の番号は出さないこと：\n${lines}\n命に差し迫った危険があるとき：まず ${entry.emergency} に。`;
  return `## 危机热线（用户在${where}）\n对方流露自伤或轻生念头时，按上面「危机与边界」那条来；要给热线就只用下面这些，不要给别的国家的号码：\n${lines}\n有立即的生命危险：先打 ${entry.emergency}。`;
}
