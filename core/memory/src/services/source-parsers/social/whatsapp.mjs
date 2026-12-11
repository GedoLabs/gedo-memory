// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * WhatsApp 的聊天导出（对话 → 更多 → 导出聊天，「不附加媒体」）→ 一份文档（12-06，1.0 收口 B2）。
 *
 * 两种手机写法不同，日期时刻跟着手机的地区设置走（chat-text-common.mjs）：
 *   iOS     `[11/3/26, 7:02:15 PM] Alice: hi`        整包是 zip，正文在 `_chat.txt`
 *           `[2026/11/03 19:02:15] 花子: こんにちは`
 *   Android `11/3/26, 7:02 PM - Alice: hi`           单个 `WhatsApp Chat with Alice.txt`
 *           `03/11/2026, 19:02 - Alice: hi`          新加坡（日 / 月 / 年、24 小时制）
 *           `2026/11/3 下午7:02 - 小明: 你好`
 * 一条消息里的换行写成下一行、没有时间头：接到上一条后面。
 *
 * 不读的：系统消息（加密提示、建群、加人、改名；Android 上没有「名字:」，iOS 上正文以 U+200E 开头）、
 * 媒体占位（`<Media omitted>`、`‎image omitted`、`<attached: …>`）、撤回与删除。
 * 别人说的话也读（与 Telegram 只读本人的不同）：私聊里关于你的事多半是对方说的——「明天 7 点老地方见」。
 * 换来的约束在管线：默认判「私密」（不进分身）、不自动收下、提取只认关于用户本人与有名有姓的人的事实。
 */

import { tidyLine, normalizeTime, splitDate, detectDateOrder, isoDate, chatDocFrom } from './chat-text-common.mjs';

const MARKER = '(?:[AaPp]\\.?\\s?[Mm]\\.?|上午|下午|早上|晚上|中午|凌晨|午前|午後|오전|오후)';
const DATE = '(\\d{1,4}[\\/.\\-]\\d{1,2}[\\/.\\-]\\d{1,4})';
const TIME = `(?:(${MARKER})\\s*)?(\\d{1,2})[:.](\\d{2})(?:[:.]\\d{2})?(?:\\s*(${MARKER}))?`;
const IOS_HEAD = new RegExp(`^\\[${DATE},?\\s+${TIME}\\]\\s?(.*)$`);
const ANDROID_HEAD = new RegExp(`^${DATE},?\\s+${TIME}\\s[-–]\\s(.*)$`);

/**
 * 挂在某个名字下、却是系统写的那几句：加密提示与安全码（旧版 iOS 导出不带 U+200E 标记）。
 * 建群、加人、退出这些在 Android 上没有「名字:」、在 iOS 上带标记，前面已经跳过——这里不再按词猜，
 * 免得把真人说的「我退出了」也丢掉。
 */
const SYSTEM_TEXT = /^(?:messages and calls are end-to-end encrypted|消息和通话已进行端到端加密|訊息和通話已進行端對端加密|メッセージと通話はエンドツーエンドで暗号化|your security code with|你与.{1,40}的安全码|.{1,40}とのセキュリティコード)/i;
/** 删除 / 撤回 / 空消息。 */
const GONE_TEXT = /^(?:this message was deleted\.?|you deleted this message\.?|此消息已删除。?|你删除了此消息。?|このメッセージは削除されました。?|メッセージを削除しました。?|null)$/i;
/** 媒体占位：整条只有尖括号里的一句（Android 各语言），或 iOS 的「xx omitted」。 */
const MEDIA_ONLY = /^(?:<[^<>]{2,80}>|(?:image|video|audio|sticker|GIF|document|contact card|photo) omitted|.{0,40}(?:已忽略|已省略|省略しました|省略されました))$/i;
/** 编辑过的消息末尾那一截。 */
const EDITED_TAIL = /\s*<(?:This message was edited|已编辑|編集済み|このメッセージは編集されました)>$/i;

function parseHead(raw) {
  const m = IOS_HEAD.exec(raw) || ANDROID_HEAD.exec(raw);
  if (!m) return null;
  const [, date, pre, hh, mm, post, rest] = m;
  const time = normalizeTime(hh, mm, pre || post || '');
  if (!time) return null;
  return { date, time, rest, ios: m[0].startsWith('[') };
}

/** 形状探测：前 60 个非空行里至少三行、且过半是 WhatsApp 的时间头。 */
export function looksLikeWhatsAppText(text) {
  const lines = String(text || '').split(/\r?\n/).map(tidyLine).filter((l) => l.trim()).slice(0, 60);
  if (lines.length < 3) return false;
  const hits = lines.filter((l) => parseHead(l)).length;
  return hits >= 3 && hits * 2 >= lines.length;
}

/** 文件名里的对方 / 群名：`WhatsApp Chat with Alice.txt`、`WhatsApp Chat - Alice.zip`、`与Alice的WhatsApp聊天.txt`…。 */
export function whatsAppNameFromFilename(filename) {
  const base = String(filename || '').split(/[\\/]/).pop().replace(/\.(txt|zip)$/i, '').trim();
  const pats = [
    /^WhatsApp Chat (?:with|-|–)\s*(.+)$/i,
    /^(?:与|與)\s*(.+?)\s*的\s*WhatsApp\s*(?:聊天|对话|對話)/i,
    /^WhatsApp\s*(?:聊天|对话|對話)\s*[-–:：]\s*(.+)$/i,
    /^(.+?)\s*との\s*WhatsApp\s*(?:チャット|トーク)/i,
    /^WhatsApp\s*チャット\s*[-–:：]?\s*(.+)$/i,
  ];
  for (const re of pats) {
    const m = re.exec(base);
    if (m && m[1].trim()) return m[1].trim().slice(0, 80);
  }
  return null;
}

/**
 * @param {string} text
 * @param {{ filename?: string }} [opts]
 */
export function parseWhatsAppText(text, { filename = '' } = {}) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    // 系统消息与媒体占位在 iOS 上靠 U+200E 认，先看原样的再收拾
    const head = parseHead(tidyLine(line));
    if (head) {
      const sep = head.rest.indexOf(': ');
      if (sep <= 0) { rows.push({ skip: true }); continue; }   // Android 的系统消息：没有「名字:」
      const sender = head.rest.slice(0, sep).trim();
      // 时刻里没有「: 」（冒号后不带空格），所以原样行里第一个「: 」就是名字后面那个
      const rawSep = line.indexOf(': ');
      const marked = rawSep >= 0 && /^\s*[‎‏]/.test(line.slice(rawSep + 2));
      rows.push({ date: head.date, time: head.time, sender, text: tidyLine(head.rest.slice(sep + 2)), marked });
    } else if (rows.length && !rows[rows.length - 1].skip) {
      rows[rows.length - 1].text += `\n${tidyLine(line)}`;
    }
  }
  const dated = rows.filter((r) => !r.skip);
  const order = detectDateOrder(dated.map((r) => splitDate(r.date)));
  const messages = [];
  for (const r of dated) {
    const day = isoDate(order, splitDate(r.date));
    if (!day) continue;
    const body = r.text.replace(EDITED_TAIL, '').replace(/\n+$/g, '').trim();
    if (!body || r.marked || MEDIA_ONLY.test(body) || GONE_TEXT.test(body) || (SYSTEM_TEXT.test(body) && body.length < 200)) continue;
    if (/^<attached:/i.test(body)) continue;
    messages.push({ day, time: r.time, sender: r.sender.slice(0, 80), text: body.replace(/\n/g, ' ⏎ ') });
  }
  const name = whatsAppNameFromFilename(filename);
  return chatDocFrom({ app: 'WhatsApp', platform: 'whatsapp', name, counterpart: name, messages });
}
