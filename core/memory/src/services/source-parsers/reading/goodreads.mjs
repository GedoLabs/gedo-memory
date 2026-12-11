// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Goodreads 书单导出（CSV）→ 一份按书架分节的文档（10-27）。
 * 导出路径：goodreads.com → My Books → Import and export → Export Library，下载 CSV。
 *
 * 表头（逐字）：Book Id,Title,Author,Author l-f,Additional Authors,ISBN,ISBN13,My Rating,Average Rating,
 * Publisher,Binding,Number of Pages,Year Published,Original Publication Year,Date Read,Date Added,Bookshelves,
 * Bookshelves with positions,Exclusive Shelf,My Review,Spoiler,Private Notes,Read Count,…
 *
 * 只取用户自己的东西：书名、作者、自己的评分、读完的日期、书架、自己写的书评与私人笔记；
 * 平均分、ISBN、出版社这些是书的资料，不是关于这个人的事，不写。
 * 依据：bookwyrm-social/bookwyrm tests/data/goodreads.csv（真实导出的表头）。
 */
import { csvRecords } from '../social/linkedin-archive.mjs';

const MUST = ['title', 'author', 'my rating', 'exclusive shelf'];

/** 文本是不是这份 CSV：第一行表头里有那几列。 */
export function looksLikeGoodreadsCsv(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const head = s.slice(0, Math.max(0, s.search(/\r?\n/))).toLowerCase().split(',').map((h) => h.trim());
  return MUST.every((m) => head.includes(m));
}

const SHELF_ORDER = ['currently-reading', 'read', 'to-read'];

/**
 * @returns {{ kind: 'doc', text: string, title: string, warnings: string[], goodreads: { books: number } }}
 */
export function parseGoodreadsCsv(text) {
  const rows = csvRecords(text, ['Title', 'Exclusive Shelf']);
  const books = rows.map((r) => ({
    title: String(r['title'] || '').trim(),
    author: String(r['author'] || '').trim(),
    rating: Number(r['my rating']) || 0,
    read: String(r['date read'] || '').trim(),
    added: String(r['date added'] || '').trim(),
    shelf: String(r['exclusive shelf'] || '').trim() || 'read',
    shelves: String(r['bookshelves'] || '').split(',').map((x) => x.trim()).filter(Boolean),
    review: String(r['my review'] || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim(),
    notes: String(r['private notes'] || '').trim(),
  })).filter((b) => b.title);
  if (!books.length) {
    const err = new Error('Goodreads 导出里没有书');
    err.code = 'NO_CONTENT';
    throw err;
  }
  const byShelf = new Map();
  for (const b of books) {
    if (!byShelf.has(b.shelf)) byShelf.set(b.shelf, []);
    byShelf.get(b.shelf).push(b);
  }
  const shelves = [...byShelf.keys()].sort((a, b) => {
    const ia = SHELF_ORDER.indexOf(a); const ib = SHELF_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  const out = shelves.map((shelf) => {
    const list = byShelf.get(shelf)
      .sort((a, b) => (b.read || b.added).localeCompare(a.read || a.added))
      .map((b) => {
        const facts = [
          b.author && `by ${b.author}`,
          b.rating && `my rating ${b.rating}/5`,
          b.read && `read ${b.read}`,
          b.shelves.length && `shelves: ${b.shelves.join(', ')}`,
        ].filter(Boolean).join(' · ');
        const extra = [b.review && `My review: ${b.review}`, b.notes && `Private notes: ${b.notes}`].filter(Boolean).join('\n');
        return `- ${b.title}${facts ? ` — ${facts}` : ''}${extra ? `\n  ${extra.replace(/\n/g, '\n  ')}` : ''}`;
      });
    return `# Goodreads: ${shelf}\n\n${list.join('\n')}`;
  }).join('\n\n');
  return { kind: 'doc', text: out, title: 'Goodreads', warnings: [], goodreads: { books: books.length } };
}
