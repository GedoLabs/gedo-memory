// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Kindle「My Clippings.txt」→ 一份按书分节的文档（10-27）。
 * 怎么拿：Kindle 用数据线连电脑，`documents/My Clippings.txt`。
 *
 * 一条一段，段与段之间是一行 `==========`：
 *   书名 (作者)
 *   - Your Highlight on page 12 | Location 172-173 | Added on Sunday, March 1, 2020 10:00:00 AM
 *   （空行）
 *   划线的原文
 * 第二行随机器语言变：中文「- 您在第 12 页（位置 #172-173）的标注 | 添加于 2020年3月1日…」、
 * 日文「- 12ページ|位置No. 172-173のハイライト |作成日: 2020年3月1日…」。只靠关键词分划线 / 笔记 / 书签，
 * 认不出的一律当划线（书签没有正文，跳过）。
 *
 * · 同一处反复划线 Kindle 会留好几条，逐字相同的只留一条。
 * · 笔记跟在它前面那条划线后面，写成「Note: …」——那是用户自己的话，比划线更值得记。
 * 此前整份当成一篇文档，书与书、划线与笔记的边界全混在一起。
 */

const SEP = /^\s*={10}\s*$/m;
const BOOKMARK = /bookmark|书签|書籤|ブックマーク|marcador|lesezeichen|signet/i;
const NOTE = /your note|\bnote\b|笔记|筆記|メモ|\bnota\b|notiz/i;

/** 认不认：至少两段，且第一段的第二行以「- 」开头。 */
export function looksLikeKindleClippings(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const parts = s.split(SEP);
  if (parts.length < 3) return false;
  const lines = parts[0].split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length >= 2 && /^-\s/.test(lines[1]);
}

function dayOf(meta) {
  const cjk = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(meta);
  if (cjk) return `${cjk[1]}-${cjk[2].padStart(2, '0')}-${cjk[3].padStart(2, '0')}`;
  const tail = meta.split('|').pop().replace(/^[^,]*,\s*/, '').replace(/^\s*(added on|ajouté le|hinzugefügt am|añadido el)\s*/i, '');
  const t = Date.parse(tail);
  return t ? new Date(t).toISOString().slice(0, 10) : '';
}

/**
 * @returns {{ kind: 'doc', text: string, title: string, warnings: string[], kindle: { books: number, clips: number } }}
 */
export function parseKindleClippings(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const books = new Map();
  let clips = 0;
  for (const part of s.split(SEP)) {
    const lines = part.split(/\r?\n/);
    while (lines.length && !lines[0].trim()) lines.shift();
    if (lines.length < 2) continue;
    const book = lines[0].replace(/^﻿/, '').trim();
    const meta = lines[1].trim();
    if (!/^-\s/.test(meta) || BOOKMARK.test(meta)) continue;
    const body = lines.slice(2).join('\n').trim();
    if (!book || !body) continue;
    if (!books.has(book)) books.set(book, { items: [], seen: new Set() });
    const b = books.get(book);
    const isNote = NOTE.test(meta);
    const key = `${isNote ? 'n' : 'h'}:${body}`;
    if (b.seen.has(key)) continue;
    b.seen.add(key);
    b.items.push({ isNote, body, day: dayOf(meta) });
    clips += 1;
  }
  if (!clips) {
    const err = new Error('My Clippings.txt 里没有划线或笔记');
    err.code = 'NO_CONTENT';
    throw err;
  }
  const out = [...books.entries()].map(([book, { items }]) => {
    const lines = items.map((i) => (i.isNote
      ? `Note${i.day ? ` (${i.day})` : ''}: ${i.body}`
      : `> ${i.body.replace(/\n/g, '\n> ')}${i.day ? `\n(${i.day})` : ''}`));
    return `# ${book}\n\n${lines.join('\n\n')}`;
  }).join('\n\n');
  return { kind: 'doc', text: out, title: 'Kindle highlights', warnings: [], kindle: { books: books.size, clips } };
}
