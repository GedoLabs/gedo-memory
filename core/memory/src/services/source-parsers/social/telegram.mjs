// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Telegram 数据导出（桌面版 → Settings → Advanced → Export Telegram data，格式选 JSON）→ 一份文档（10-27）。
 *
 * `result.json` 的形状（core.telegram.org/import-export）：
 *   { personal_information: { user_id, first_name, phone_number, … },
 *     chats: { list: [{ name, type, id, messages: [{ id, type, date, from, from_id: 'user<id>', text }] }] } }
 * `text` 是字符串，或字符串与 `{ type, text }` 片段混排的数组。
 *
 * **只读用户自己发的话**（与 X / LinkedIn / Facebook 档案同一条线：私信与群聊里是别人的话，
 * social/x-archive.mjs 模块头）。「收藏夹」（Saved Messages，type = saved_messages）整段都是用户自己记的，全收。
 * personal_information 里的手机号、用户名一概不读，只用 user_id 认出「哪条是我发的」；导出里没带它时，
 * 认「在最多个对话里都出现的那个发送者」——用户自己出现在每一个对话里。
 * 频道（channel）不读：那是在看别人发的东西。
 */

const SKIP_TYPES = new Set(['public_channel', 'private_channel']);

/** 形状探测：整份导出（chats.list）。 */
export function looksLikeTelegramExport(json) {
  const list = json?.chats?.list;
  return Array.isArray(list) && list.some((c) => c && Array.isArray(c.messages));
}

function textOf(t) {
  if (typeof t === 'string') return t;
  if (Array.isArray(t)) return t.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  return '';
}

function selfIdOf(json, chats) {
  const uid = json?.personal_information?.user_id;
  if (uid != null) return `user${uid}`;
  const inChats = new Map();
  for (const c of chats) {
    for (const id of new Set((c.messages || []).map((m) => m?.from_id).filter(Boolean))) {
      inChats.set(id, (inChats.get(id) || 0) + 1);
    }
  }
  let best = null;
  let n = 0;
  for (const [id, k] of inChats) if (k > n) { best = id; n = k; }
  return n >= 2 ? best : null;
}

/**
 * @returns {{ kind: 'doc', text: string, title: string, warnings: string[], telegram: { chats: number, messages: number } }}
 */
export function parseTelegramExport(json) {
  const chats = (json?.chats?.list || []).filter((c) => c && Array.isArray(c.messages) && !SKIP_TYPES.has(c.type));
  const self = selfIdOf(json, chats);
  let total = 0;
  const sections = [];
  for (const c of chats) {
    const saved = c.type === 'saved_messages';
    if (!saved && !self) continue;
    const mine = c.messages
      .filter((m) => m && m.type === 'message' && (saved || m.from_id === self))
      .map((m) => ({ day: String(m.date || '').slice(0, 10), text: textOf(m.text).trim() }))
      .filter((m) => m.text);
    if (!mine.length) continue;
    total += mine.length;
    const name = saved ? 'Saved Messages' : String(c.name || '').trim() || 'Chat';
    sections.push(`# Telegram: ${name}\n\n${mine.map((m) => `${m.day}: ${m.text}`).join('\n')}`);
  }
  if (!total) {
    const err = new Error('Telegram 导出里没有认得出是你本人发的消息');
    err.code = 'NO_CONTENT';
    throw err;
  }
  return { kind: 'doc', text: sections.join('\n\n'), title: 'Telegram', warnings: [], telegram: { chats: sections.length, messages: total } };
}
