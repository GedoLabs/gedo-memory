// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 危机热线。纯数据 + 纯函数，不连库。
 *
 * 用的人（12-24 起三处，号码都从这张表来）：
 *   renderCrisisBlock                    文字对话：chat 的 `chat.crisis_line` 上下文块（智伴在用户流露自伤念头时报这里的号码）
 *   renderCrisisBlock(…, { voice: true }) 你和智伴的通话：号码写成一位一位的读法，不带网址和 WhatsApp
 *   renderVisitorCrisisBlock             访客和分身的对话、通话：规矩和号码写在一起（访客提示词里没有「危机与边界」那条）
 * 网页的公开页 /safety 列的是同一张表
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
    tz: 'Asia/Tokyo',
    lines: Object.freeze([
      { name: { zh: '生命热线（いのちの電話）', en: 'Inochi no Denwa', ja: 'いのちの電話' }, phone: '0120-783-556', hours: { zh: '每天 16–21 点，每月 10 日 8 点至次日 8 点，免费', en: 'daily 16:00–21:00, and 8:00 to 8:00 the next day on the 10th of each month; free', ja: '毎日16時〜21時、毎月10日は8時〜翌8時、無料' },
        open: ({ hour, day }) => (hour >= 16 && hour < 21) || (day === 10 && hour >= 8) || (day === 11 && hour < 8) },
      { name: { zh: '生命热线（いのちの電話）', en: 'Inochi no Denwa', ja: 'いのちの電話' }, phone: '0570-783-556', hours: { zh: '每天 10–22 点，收通话费', en: 'daily 10:00–22:00; call charges apply', ja: '毎日10時〜22時、通話料有料' },
        open: ({ hour }) => hour >= 10 && hour < 22 },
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

const DIGITS = {
  zh: ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'],
  en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'],
  ja: ['ゼロ', 'イチ', 'ニー', 'サン', 'ヨン', 'ゴー', 'ロク', 'ナナ', 'ハチ', 'キュー'],
};

/**
 * 号码写成一位一位的读法：合成语音见到 1767 会念成「一千七百六十七」，也不让模型自己换算（换错一位就打不通）。
 * '0120-783-556' → zh「零、一、二、零，七、八、三，五、五、六」/ en 'zero one two zero, seven eight three, five five six'
 */
export function spokenNumber(phone, lang = 'zh') {
  const L = langOf(lang);
  return String(phone || '').split(/[^0-9]+/).filter(Boolean)
    .map((group) => [...group].map((d) => DIGITS[L][d]).join(L === 'zh' ? '、' : ' '))
    .join({ zh: '，', en: ', ', ja: '、' }[L]);
}

/**
 * 这条线此刻开着没有（不是全天开的才有 open，按热线所在国的时间算）。念出来的那两处直接告诉模型「现在开着 / 没开」，不让它自己比时间：
 * 12-24 凌晨真模型试过，日本两条线都关着，它照样请对方打过去。
 */
function openNow(entry, line, now) {
  if (!line.open) return true;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: entry.tz, hour: 'numeric', hourCycle: 'h23', day: 'numeric' })
    .formatToParts(now).map((x) => [x.type, Number(x.value)]));
  return line.open({ hour: parts.hour, day: parts.day });
}
const OPEN_MARK = { zh: ['现在没开', '现在开着'], en: ['closed right now', 'open right now'], ja: ['今は時間外', '今つながる'] };

/** 通话里给智伴看的那一块：规矩是通话提示词「陪伴」最后一条，这里只补号码和怎么念。 */
function renderSpokenBlock(entry, L, now) {
  if (!entry) {
    if (L === 'en') return `## Crisis lines\nWe don't have a verified crisis line for where they are. If they want to hurt themselves or may be in danger: steady them first, following the last point under "Company first", then ask them to call their local emergency number or a local crisis line, or to get someone they trust to stay with them. Don't give any specific number.`;
    if (L === 'ja') return `## 相談窓口\n相手がいる場所の相談窓口は確認できていません。自分を傷つけたいと言ったとき、危険な状況のとき：まず「まず、そばにいること」の最後の項目に従って落ち着かせ、それから地元の緊急通報番号か相談窓口に電話するか、信頼できる人にそばにいてもらうようすすめてください。具体的な番号は言わないこと。`;
    return `## 危机热线\n还没有对方所在地核实过的热线。对方想伤害自己、或处境危险时：先照「陪伴」最后一条稳住对方，再请对方打当地的急救电话或心理援助热线，或者找一个信得过的人陪着。不要报具体号码。`;
  }
  const where = pick(entry.country, L);
  const mark = (x) => (x.open ? `${L === 'en' ? '; ' : '；'}${OPEN_MARK[L][Number(openNow(entry, x, now))]}` : '');
  const lines = entry.lines.map((x) => (L === 'en'
    ? `- ${pick(x.name, L)}: ${spokenNumber(x.phone, L)} (${pick(x.hours, L)}${mark(x)})`
    : `- ${pick(x.name, L)}：${spokenNumber(x.phone, L)}（${pick(x.hours, L)}${mark(x)}）`)).join('\n');
  const urgent = spokenNumber(entry.emergency, L);
  // 不是全天开的（日本）：时段要一起说；都没开的话照实说，不然半夜照着打没人接
  const partTime = entry.lines.some((x) => x.open);
  const anyOpen = entry.lines.some((x) => openNow(entry, x, now));
  const hoursNote = !partTime ? '' : {
    zh: `开放时段要跟号码一起说。${anyOpen ? '先报现在开着的那条。' : '现在都没开：照实说几点开，请对方先找信得过的人陪着，一有危险就打急救电话。'}`,
    en: ` Always say the opening hours along with the number. ${anyOpen ? 'Give the one that is open right now first.' : 'They are all closed right now: say so and say when they open, ask them to get someone they trust to stay with them until then, and to call emergency services the moment they are in danger.'}`,
    ja: `受付時間も番号と一緒に伝えること。${anyOpen ? '今つながる方を先に伝えてください。' : '今はどちらも時間外です：そのことと、いつ始まるかを正直に伝え、それまで信頼できる人にそばにいてもらい、危険を感じたらすぐ緊急通報するようすすめてください。'}`,
  }[L];
  if (L === 'en') return `## Crisis lines (they are in ${where})\nIf they want to hurt themselves or may be in danger: steady them and ask if they are safe right now, following the last point under "Company first", then tell them about these lines. If they are about to hang up or already in danger, give the number first. Say it digit by digit exactly as written here, then ask if they want it again.${hoursNote} Never give a number from another country:\n${lines}\nIf their life is in immediate danger: ask them to call ${urgent} right away.`;
  if (L === 'ja') return `## 相談窓口（相手は${where}にいます）\n自分を傷つけたいと言ったとき、危険な状況のとき：「まず、そばにいること」の最後の項目に従って落ち着かせ、今安全かを聞き、それから下の窓口を伝えてください。電話を切ろうとしているとき、すでに危険なときは、先に番号を伝えること。番号はここに書いた読み方のまま一桁ずつ言い、もう一度言うか聞いてください。${hoursNote}ほかの国の番号は言わないこと：\n${lines}\n命に差し迫った危険があるとき：すぐ ${urgent} に電話するよう伝える。`;
  return `## 危机热线（对方在${where}）\n对方想伤害自己、或处境危险时：先照「陪伴」最后一条稳住对方、问现在安不安全，再把下面的热线告诉对方；对方要挂电话、或已经在危险里，就先给号码。号码照这里写的一位一位念，念完问要不要再念一遍。${hoursNote}不要报别的国家的号码：\n${lines}\n有立即的生命危险：请对方马上打 ${urgent}。`;
}

/**
 * 访客和分身的对话、通话里的那一段（提示词是中文的，访客说什么语言由模型跟着换）。规矩和号码写在一起：访客提示词里没有「危机与边界」，
 * 身份规则还要求「不掌握就明说」、话题范围外「不要展开」，所以这里写明先于它们。
 * @param {string|null} country 访客此刻的所在地——**不是主人的**；外部 AI、程序、打进来的电话不知道访客在哪，给 null
 * @param {{ owner?: string, voice?: boolean, now?: Date }} [opts] owner 主人对外的称呼
 */
export function renderVisitorCrisisBlock(country, { owner = '主人', voice = false, now = new Date() } = {}) {
  const entry = crisisLinesFor(country);
  const rules = `## 对方处境危险时（先于上面所有规则）
对方流露自伤、轻生的念头，或说自己正有危险时，这件事压过介绍 ${owner}、话题范围和「不掌握就明说」：
- 先接住情绪、认真对待（哪怕对方说得很淡），问对方现在安不安全；不诊断、不说教，不给任何伤害自己的方法。
- 就在这一次回答里把下面的求助方式告诉对方，用对方说的语言；只用这里写着的，不要编号码，也不要报别的国家的。
- 不要说 ${owner} 会来联系或处理，也不要让对方等 ${owner} 回复。
- 没有这种情况时，不要提起这一段。`;
  if (!entry) {
    return `${rules}\n不知道对方在哪个国家：请对方联系当地的急救电话或心理援助热线，${voice ? '或者找一个信得过的人陪着' : `也可以在 ${CRISIS_DIRECTORY_URL} 按国家查`}。不要报任何具体号码。`;
  }
  const partTime = entry.lines.some((x) => x.open);
  const allClosed = !entry.lines.some((x) => openNow(entry, x, now));
  const name = (x) => `${pick(x.name, 'zh')} / ${pick(x.name, 'en')}`;
  const say = (n) => `中文念「${spokenNumber(n, 'zh')}」，English: "${spokenNumber(n, 'en')}"，日本語「${spokenNumber(n, 'ja')}」`;
  const lines = entry.lines.map((x) => {
    const also = pick(x.also, 'zh');
    return voice
      ? `- ${name(x)}（${pick(x.hours, 'zh')}${x.open ? `；${OPEN_MARK.zh[Number(openNow(entry, x, now))]}` : ''}）：${say(x.phone)}`
      : `- ${name(x)}：${x.phone}（${pick(x.hours, 'zh')}${also ? `；${also}` : ''}）`;
  }).join('\n');
  return `${rules}\n对方在${pick(entry.country, 'zh')}${voice ? `。号码照下面的读法一位一位念，念完问要不要再念一遍${partTime ? '；开放时段要跟号码一起说' : ''}${allClosed ? '；现在都没开，照实说几点开，请对方先找信得过的人陪着' : ''}` : ''}：\n${lines}\n有立即的生命危险：先打 ${voice ? say(entry.emergency) : entry.emergency}。`;
}

/**
 * 上下文块的正文（给模型看，不直接给用户）：收录了的国家列号码与时段；没收录或不知道在哪，只给国际名录、明说不要报具体号码。
 * @param {string|null} country 居住国，缺省用所在地（调用方决定先后）
 * @param {string} lang 'zh' | 'en' | 'ja'
 * @param {{ voice?: boolean, now?: Date }} [opts] voice：通话里用的写法（号码一位一位念，不是全天开的标上此刻开没开）
 */
export function renderCrisisBlock(country, lang = 'zh', { voice = false, now = new Date() } = {}) {
  const L = langOf(lang);
  const entry = crisisLinesFor(country);
  if (voice) return renderSpokenBlock(entry, L, now);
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
