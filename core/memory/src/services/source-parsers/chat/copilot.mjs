// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Microsoft Copilot（个人版）活动记录导出解析（10-27）。
 * 导出路径：account.microsoft.com/privacy → Copilot → Your Copilot app activity history →
 * Copilot apps → Export all activity history，当场下载一份 CSV（带 BOM）。
 *
 *   Conversation,Time,Author,Message
 *   "Git Flag Explained",2026-07-26T23:20:56,AI,"**Short answer:** …"
 *   "Git Flag Explained",2026-07-26T23:20:56,Human,"what does --no-git-tag-version do?"
 *
 * · 按 `Conversation`（会话标题）分组；导出里没有会话 id，同名的两段会并成一段。
 * · 行是**新的在前**，而一问一答的时间常常一模一样（实测一半的行与邻行同刻）——按时间排会把
 *   回答排到问题前面，所以是**倒序**，不是排序。
 * · 时间不带时区，按 UTC 读（与服务器所在时区无关）。
 * 依据：Microsoft 支持页「Manage your Copilot activity history in the privacy dashboard」；
 * github.com/vladsadovsky/llm-aggregator.ts parsers/copilotCsv.ts（按真实导出写的解析器）。
 */
import { parseCsv } from '../social/linkedin-archive.mjs';

const HEADER = ['conversation', 'time', 'author', 'message'];

/** 文本是不是这份 CSV：只看第一行表头。 */
export function looksLikeCopilotCsv(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const first = s.slice(0, s.search(/\r?\n/) === -1 ? s.length : s.search(/\r?\n/));
  const head = first.split(',').map((h) => h.trim().replace(/^"|"$/g, '').toLowerCase());
  return head.length >= HEADER.length && HEADER.every((h, i) => head[i] === h);
}

function timeOf(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  const zoned = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`;
  return Date.parse(zoned) || Date.parse(s) || 0;
}

/**
 * @returns {Array<{title:string,updated_at:number,text:string,messages:Array<{role:'user'|'assistant',text:string,at:number,id:string|null}>}>}
 */
export function parseCopilotCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = Object.fromEntries(HEADER.map((h) => [h, head.indexOf(h)]));
  if (Object.values(col).some((i) => i < 0)) return [];
  const groups = new Map();
  for (const r of rows.slice(1)) {
    const author = String(r[col.author] || '').trim().toLowerCase();
    const role = author === 'human' ? 'user' : author === 'ai' ? 'assistant' : null;
    const body = String(r[col.message] || '').trim();
    if (!role || !body) continue;
    const title = String(r[col.conversation] || '').trim();
    if (!groups.has(title)) groups.set(title, []);
    groups.get(title).push({ role, text: body, at: timeOf(r[col.time]), id: null });
  }
  return [...groups.entries()].map(([title, newestFirst]) => {
    const messages = newestFirst.reverse();
    return {
      title: title.slice(0, 120),
      updated_at: Math.max(0, ...messages.map((m) => m.at)),
      text: messages.map((m) => `${m.role === 'user' ? '我' : 'AI'}: ${m.text}`).join('\n'),
      messages,
    };
  }).filter((c) => c.text);
}
