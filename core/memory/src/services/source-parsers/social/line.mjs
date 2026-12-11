// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * LINE 的聊天导出（聊天室 → 设定 / 選單 → 傳送聊天記錄 / トーク履歴を送信）→ 一份文档（12-06，1.0 收口 B2）。
 *
 * 纯文本，开头两行是标题与保存时间，之后按天分段：
 *   [LINE] Chat history with Alice            [LINE] 花子とのトーク履歴          [LINE] 与小明的聊天记录
 *   Saved on: 11/3/2026, 19:02                保存日時：2026/11/03 19:02
 *
 *   Tue, 11/3/2026                            2026/11/03(火)                     2026.11.03 星期二
 *   19:02\tAlice\tsee you tomorrow            19:02\t花子\tまたね                 下午7:02\t小明\t明天见
 *   7:02 PM\tAlice\t"line one                 午後7:02\t花子\t…
 *   line two"
 * 消息是「时刻 \t 说话人 \t 正文」三段；多行的消息整段带引号，续行没有时刻。只有两段的是系统消息（加入、退出、撤回），不读。
 * iOS 与 Android 的差别在日期行与时刻写法（12 / 24 小时、上下午词在前或在后），两种都认。
 *
 * 不读的：贴图、照片、影片、语音、文件、通话这些方括号占位（`[Sticker]`、`[スタンプ]`、`[照片]`…）。
 * 与 WhatsApp 同一条线：别人说的也读，约束在管线（默认私密、不自动收下、提取只认关于用户本人的事实）。
 */

import { tidyLine, normalizeTime, splitDate, detectDateOrder, isoDate, chatDocFrom } from './chat-text-common.mjs';

const MARKER = '(?:[AaPp]\\.?\\s?[Mm]\\.?|上午|下午|早上|晚上|中午|凌晨|午前|午後|오전|오후)';
const MSG = new RegExp(`^(?:(${MARKER})\\s*)?(\\d{1,2}):(\\d{2})(?:\\s*(${MARKER}))?\\t([^\\t]*)(?:\\t([\\s\\S]*))?$`);
/** 日期行：一个日期，前后可以带星期（`Tue, ` / `(火)` / ` 星期二` / ` 火曜日`），整行没有别的。 */
const DATE_LINE = /^(?:[A-Za-z]{3,9},?\s+)?(\d{1,4}[\/.\-]\d{1,2}[\/.\-]\d{1,4})(?:\s*[(（][^)）]{1,12}[)）]|\s+(?:星期|週|周)\S|\s+\S{1,3}曜日|\s+[A-Za-z]{3,9})?\.?\s*$/;
const HEADER = /^\[LINE\]\s*(.+)$/;
/** 整条只有方括号占位：贴图、照片、影片、语音、文件、通话、位置… */
const PLACEHOLDER = /^\[[^\[\]\n]{1,24}\]$/;
const GONE_TEXT = /^(?:☎|📞|Missed call|不在着信|未接来电|未接來電|Canceled call|キャンセル|已取消通话)/i;

/** 标题行里的对方 / 群名。 */
export function lineNameFromHeader(header) {
  const h = String(header || '').trim();
  const pats = [
    /^Chat history (?:with|in)\s+(.+)$/i,
    /^(.+?)\s*との\s*トーク履歴$/,
    /^(?:与|與|和)\s*(.+?)\s*的\s*(?:聊天|聊天记录|聊天記錄|對話記錄)$/,
    /^(.+?)\s*的\s*(?:聊天记录|聊天記錄)$/,
    /^(.+?)님과의 대화$/,
  ];
  for (const re of pats) {
    const m = re.exec(h);
    if (m && m[1].trim()) return m[1].trim().slice(0, 80);
  }
  return null;
}

/** 形状探测：开头就是 `[LINE] ` 标题；或者（标题被删了）有日期行，且前 80 行里至少三行是「时刻\t名字\t正文」。 */
export function looksLikeLineText(text) {
  const lines = String(text || '').split(/\r?\n/).map(tidyLine).filter((l) => l.trim()).slice(0, 80);
  if (!lines.length) return false;
  if (/^\[LINE\]\s/.test(lines[0])) return true;
  const msgs = lines.filter((l) => MSG.test(l) && l.split('\t').length >= 3).length;
  return msgs >= 3 && lines.some((l) => DATE_LINE.test(l));
}

/**
 * @param {string} text
 * @param {{ filename?: string }} [opts]
 */
export function parseLineText(text, { filename = '' } = {}) {
  const raw = String(text || '').split(/\r?\n/).map(tidyLine);
  let name = null;
  let currentDate = null;
  let open = null;      // 正在读的多行消息（引号没收）
  const rows = [];
  for (const line of raw) {
    if (open) {
      open.text += `\n${line}`;
      if (/"\s*$/.test(line)) { open.text = open.text.replace(/^"/, '').replace(/"\s*$/, ''); open = null; }
      continue;
    }
    if (!line.trim()) continue;
    const head = HEADER.exec(line);
    if (head && !rows.length) { name = lineNameFromHeader(head[1]); continue; }
    const d = DATE_LINE.exec(line.trim());
    if (d) { currentDate = d[1]; continue; }
    const m = MSG.exec(line);
    if (m && currentDate) {
      const [, pre, hh, mm, post, a, b] = m;
      if (b === undefined) continue;                 // 只有两段：系统消息
      const time = normalizeTime(hh, mm, pre || post || '');
      if (!time) continue;
      const row = { date: currentDate, time, sender: a.trim(), text: b };
      rows.push(row);
      if (/^"/.test(b) && !/^".*"\s*$/s.test(b)) open = row;
      else row.text = b.replace(/^"([\s\S]*)"\s*$/, '$1');
      continue;
    }
    // 保存时间那一行、看不懂的行：跳过；紧跟在一条消息后面的无头行当续行（有的导出多行消息不带引号）
    if (rows.length && !/^(Saved on|保存日時|保存日期|儲存日期|저장한 날짜)/i.test(line)) {
      rows[rows.length - 1].text += `\n${line}`;
    }
  }
  const order = detectDateOrder(rows.map((r) => splitDate(r.date)));
  const messages = [];
  for (const r of rows) {
    const day = isoDate(order, splitDate(r.date));
    const body = String(r.text || '').trim();
    if (!day || !r.sender || !body || PLACEHOLDER.test(body) || GONE_TEXT.test(body)) continue;
    messages.push({ day, time: r.time, sender: r.sender.slice(0, 80), text: body.replace(/\n/g, ' ⏎ ') });
  }
  const fromFile = String(filename || '').split(/[\\/]/).pop().replace(/\.txt$/i, '').replace(/^\[LINE\]\s*/, '');
  const counterpart = name || lineNameFromHeader(fromFile);
  return chatDocFrom({ app: 'LINE', platform: 'line', name: counterpart, counterpart, messages });
}
