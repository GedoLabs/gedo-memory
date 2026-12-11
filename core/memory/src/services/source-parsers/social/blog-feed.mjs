// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 博客 / 个人主页 → 作者自己写的文章。
 *
 * 用户贴的多半是主页，不是某一篇文章。主页本身只有一排标题和摘要，读它等于读目录；真正的文章在
 * 订阅源里——绝大多数博客程序（WordPress、Ghost、Hugo、Jekyll、Substack、Medium、Blogger）都会在
 * `<head>` 里用 `<link rel="alternate" type="application/rss+xml">` 声明它，很多还带全文。所以：
 *   ① 贴的本身就是订阅源 → 直接读；
 *   ② 贴的是网页 → 找它声明的订阅源（最多试两个），读最近的文章；
 *   ③ 没有订阅源、或订阅源读不出东西 → 退回读这一页本身（与普通网页导入一样）。
 * 不去猜 /feed、/rss.xml 这类路径：声明过的才读，免得对着别人的站一连串 404。
 *
 * 认三种格式：RSS 2.0（`<item>`，正文取 content:encoded，没有退回 description）、Atom（`<entry>`，
 * content → summary）、JSON Feed（`items[]`，content_text → content_html → summary）。
 * 输出与 x-archive 同一个样子：按文章分节（`# 标题`），每篇带日期——分块器认 `#`，提取出来的记忆
 * 说得出「那是哪篇文章里写的」。新的在前，最多 BLOG_MAX_ENTRIES 篇。
 */

/** 最多读多少篇（新→旧）：再多提取也只是重复同一个人的口吻。 */
export const BLOG_MAX_ENTRIES = 30;
/** 单篇最多留多少字：长文的后半段多是代码和引用。 */
const ENTRY_MAX_CHARS = 12_000;
/** 整份最多多少字（单来源正文上限 50 万，这里留足余量）。 */
const DOC_MAX_CHARS = 200_000;
/** 一页最多试几个声明的订阅源。 */
export const MAX_FEED_CANDIDATES = 2;

const FEED_TYPES = /^application\/(rss\+xml|atom\+xml|feed\+json)$/i;

function err(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const textOf = (el) => (el ? String(el.textContent || '').trim() : '');

/** 订阅源抓取时放行的内容类型（web-fetch 默认的白名单不收 xml）。 */
export const FEED_CONTENT_TYPES = /^(application\/(rss\+xml|atom\+xml|feed\+json|xml|json)|text\/(xml|html|plain))\b/i;

/** 这段内容像不像订阅源（看内容类型，再看开头几百个字）。 */
export function looksLikeFeed(content, contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  if (/(rss|atom|feed)\+(xml|json)/.test(ct)) return true;
  const head = String(content || '').slice(0, 600).replace(/^﻿/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<(rss|feed|rdf:RDF)\b/i.test(head)) return true;
  return /^\{[\s\S]*"version"\s*:\s*"https:\/\/jsonfeed\.org\/version\//.test(head);
}

/**
 * 网页里声明的订阅源地址（按出现顺序，去重，最多 MAX_FEED_CANDIDATES 个）。
 * 只认 `rel` 含 alternate、`type` 是 RSS / Atom / JSON Feed 的 `<link>`；评论订阅（…/comments/feed）跳过。
 */
export function discoverFeedUrls(html, baseUrl) {
  const out = [];
  for (const m of String(html || '').matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const attr = (name) => {
      const a = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
      return a ? (a[2] ?? a[3] ?? a[4] ?? '').trim() : '';
    };
    if (!/\balternate\b/i.test(attr('rel')) || !FEED_TYPES.test(attr('type'))) continue;
    const href = attr('href').replace(/&amp;/g, '&');
    if (!href) continue;
    let abs;
    try { abs = new URL(href, baseUrl).toString(); } catch { continue; }
    if (!/^https?:/i.test(abs) || /\/comments?\/feed\/?$/i.test(abs) || out.includes(abs)) continue;
    out.push(abs);
    if (out.length >= MAX_FEED_CANDIDATES) break;
  }
  return out;
}

/** 日期 → `YYYY-MM-DD`；读不懂返回 null。 */
function dayOf(v) {
  const t = Date.parse(String(v || '').trim());
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * 订阅源里的正文多是 HTML（标题也常是转义过的 HTML）：去标签成纯文本。
 * 不用 doc/html 的 htmlToText——它把每个标签都换成空格，中文正文里一个 `<b>` 就多出两个空格
 * （「做了六年 推荐系统 之后」）。这里行内标签直接去掉，块级标签才换行。
 */
function bodyText(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  return decodeEntities(s
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote|pre|ul|ol|figure|section|article|table)>/gi, '\n\n')
    .replace(/<[^>]+>/g, ''))
    .split('\n').map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 标题：同样可能是转义过的 HTML，收成一行。 */
const titleText = (v) => bodyText(v).replace(/\s*\n+\s*/g, ' ');

async function parseXmlFeed(text) {
  const { DOMParser } = await import('linkedom');
  const doc = new DOMParser().parseFromString(String(text), 'text/xml');
  const first = (el, ...names) => {
    for (const n of names) {
      const hit = el.getElementsByTagName(n)[0];
      if (hit && textOf(hit)) return hit;
    }
    return null;
  };
  const items = [...doc.getElementsByTagName('item')];
  if (items.length) { // RSS 2.0 / RSS 1.0（RDF）
    const channel = doc.getElementsByTagName('channel')[0];
    return {
      title: channel ? titleText(textOf(first(channel, 'title'))) : '',
      entries: items.map((it) => ({
        title: titleText(textOf(first(it, 'title'))),
        link: textOf(first(it, 'link')),
        date: dayOf(textOf(first(it, 'pubDate', 'dc:date', 'published', 'updated'))),
        text: bodyText(textOf(first(it, 'content:encoded', 'description'))),
      })),
    };
  }
  const entries = [...doc.getElementsByTagName('entry')];
  if (entries.length) { // Atom
    const root = doc.getElementsByTagName('feed')[0];
    const linkOf = (en) => {
      const links = [...en.getElementsByTagName('link')];
      const alt = links.find((l) => !l.getAttribute('rel') || l.getAttribute('rel') === 'alternate') || links[0];
      return alt ? String(alt.getAttribute('href') || '').trim() : '';
    };
    return {
      title: root ? titleText(textOf(root.getElementsByTagName('title')[0])) : '',
      entries: entries.map((en) => ({
        title: titleText(textOf(first(en, 'title'))),
        link: linkOf(en),
        date: dayOf(textOf(first(en, 'published', 'updated'))),
        text: bodyText(textOf(first(en, 'content', 'summary'))),
      })),
    };
  }
  return null;
}

function parseJsonFeed(text) {
  let json;
  try { json = JSON.parse(String(text)); } catch { return null; }
  if (!json || !Array.isArray(json.items)) return null;
  return {
    title: String(json.title || '').trim(),
    entries: json.items.map((it) => ({
      title: titleText(it?.title || ''),
      link: String(it?.url || '').trim(),
      date: dayOf(it?.date_published || it?.date_modified),
      text: bodyText(it?.content_text || it?.content_html || it?.summary || ''),
    })),
  };
}

/**
 * 订阅源正文 → `{ title, entries: [{ title, link, date, text }] }`（新→旧，去掉空的）。读不懂返回 null。
 */
export async function parseFeed(text, contentType = '') {
  const s = String(text || '').replace(/^﻿/, '').trim();
  const feed = /json/i.test(contentType) || s.startsWith('{') ? parseJsonFeed(s) : await parseXmlFeed(s);
  if (!feed) return null;
  const entries = feed.entries
    .filter((e) => e.text || e.title)
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  return { title: feed.title, entries };
}

/**
 * 订阅源 → 解析产物（与 source-parsers 的 `doc` 同形）。一篇能用的都没有时抛 NO_CONTENT。
 * @param {{ title: string, entries: object[] }} feed
 * @param {{ siteUrl?: string }} [opts]
 */
export function feedToDoc(feed, { siteUrl = '' } = {}) {
  const entries = (feed?.entries || []).filter((e) => e.text);
  if (!entries.length) throw err('订阅源里没有可读的文章', 'NO_CONTENT');
  const lines = [];
  let chars = 0;
  let used = 0;
  for (const e of entries.slice(0, BLOG_MAX_ENTRIES)) {
    const body = e.text.length > ENTRY_MAX_CHARS ? `${e.text.slice(0, ENTRY_MAX_CHARS)}…` : e.text;
    const head = `# ${e.title || e.date || siteUrl || 'Post'}`;
    const meta = [e.date, e.link].filter(Boolean).join(' · ');
    const block = [head, ...(meta ? [meta] : []), '', body, ''].join('\n');
    if (chars + block.length > DOC_MAX_CHARS && used > 0) break;
    lines.push(block);
    chars += block.length;
    used += 1;
  }
  const warnings = entries.length > used ? ['text_truncated'] : [];
  return {
    kind: 'doc',
    text: lines.join('\n').trim(),
    title: (feed.title || '').slice(0, 160) || null,
    warnings,
    blog: { entries: used },
  };
}
