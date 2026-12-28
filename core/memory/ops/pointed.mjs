// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 用户这一句指着的一份资料、一条笔记、一条记忆，给得了智伴什么（界面上的「问问这份资料」「讲一遍」「问问这件事」）。
 *
 * 规矩只有这一份：真引擎（./added.mjs）、旧树、假实现（../contract/fake.mjs）
 * 都从这里来，取数的库由它们递进来。这里只回数据；写给智伴的那几行在。
 *
 * 没有这一条、不是本人的、忘掉的、不让 AI 提起的、平行人生和世界里的，一律回 null：外面分不出是哪一种，也就试不出别人的编号在不在。
 */
import { dayKeyOf } from '../../kernel/platform/index.mjs';
import { whenOf } from './when.mjs';
import { FICTIONAL_TAGS } from '../src/memory/types.mjs';

/** 一份资料至多给这么多字。一次带好几份的，调用方往小里给（max）。 */
export const POINTED_SOURCE_CHARS = 6000;
/** 长的：开头这么多，看得出是什么；其余的留给对得上他这句话的几段。 */
const OPENING_CHARS = 800;
const MAX_PARTS = 5;
/** 剩得比这还少，不塞半截。 */
const MIN_PART_CHARS = 200;
/** 一条笔记、一条记忆至多这么多字。 */
const TEXT_CHARS = 4000;

/** 块的位置 → 一个短标记（语言中立）：p. 3 / pp. 3–5 / slide 4 / sheet: Budget。 */
export function locLabel(loc) {
  if (!loc || !loc.kind) return null;
  if (loc.kind === 'sheet') return `sheet: ${loc.from}${loc.to ? ` – ${loc.to}` : ''}`;
  const span = loc.to && loc.to !== loc.from ? `${loc.from}–${loc.to}` : `${loc.from}`;
  if (loc.kind === 'slide') return `slide${loc.to && loc.to !== loc.from ? 's' : ''} ${span}`;
  return `${loc.to && loc.to !== loc.from ? 'pp.' : 'p.'} ${span}`;
}

/** 截到 n 个字，不把一个表情劈成两半。 */
const cut = (text, n) => text.slice(0, /[\ud800-\udbff]/.test(text[n - 1] || '') && text.length > n ? n - 1 : n);

/** 一共几页、几张：看正文里最后一个页记号（chunking.mjs 的 LOC_RE）。没有页的回 null。 */
function pagesOf(text) {
  const last = [...text.matchAll(/^=== (page|slide) (\d+) ===$/gm)].at(-1);
  return last ? { kind: last[1], n: Number(last[2]) } : null;
}

/** 这一段里开头已经给过的去掉：接得上的从接上的地方往下给，接不上就整段给（多几百字不碍事）。 */
function afterOpening(part, opening) {
  if (opening.includes(part)) return '';
  const tail = opening.trimEnd().slice(-40);
  const at = part.indexOf(tail);
  return at < 0 ? part : part.slice(at + tail.length);
}

/** 平行人生、推演、世界里的：不是你的事实。 */
const isFictional = (ep) => ep.source === 'world' || ep.nature === 'sim' || (ep.tags || []).some((t) => FICTIONAL_TAGS.includes(t));

/**
 * @param {{
 *   sources: { getSource, readText, closedToAi },
 *   searchOne: (userId: string, sourceId: string, opts: { q: string, limit: number }) => Promise<Array<{ i: number, text: string, loc?: object }>>,
 *   notes: { getNote, noteExpired, listEvents },
 *   listEpisodes: (userId: string) => object[],
 *   timezoneOf: (userId: string) => string,
 * }} deps  searchOne＝只在这一份里挑段落（最对得上的在前）；listEpisodes 要给全：含旧版本、含「不让 AI 提起」的
 */
export function createPointed({ sources, searchOne, notes, listEpisodes, timezoneOf }) {
  async function source(userId, id, { q, max }) {
    const meta = sources.getSource(userId, id);
    if (!meta) return null;
    const got = { type: 'source', id: meta.id, title: meta.title || meta.origin?.filename || null, kind: meta.type || null, collection_id: meta.collection_id || null };
    // 用户指着它问，不等于放行：标了敏感的、关掉「发给模型」的、导入的编程会话，只说有这一份，不给正文
    const closed = sources.closedToAi(meta);
    const text = closed ? '' : String(sources.readText(userId, id) || '').trim();
    if (!text) return { ...got, no_text: closed ?? (['failed', 'canceled'].includes(meta.status) ? 'failed' : 'unread'), chars: 0, pages: null, whole: false, parts: [] };

    const size = { no_text: null, chars: text.length, pages: pagesOf(text) };
    if (text.length <= max) return { ...got, ...size, whole: true, parts: [{ where: null, text }] };
    const hits = q ? await searchOne(userId, id, { q, limit: MAX_PARTS }) : [];
    const opening = cut(text, hits.length ? Math.min(OPENING_CHARS, max) : max);
    let left = max - opening.length;
    const parts = [];
    for (const hit of hits) {
      if (left < MIN_PART_CHARS) break;
      const part = cut(afterOpening(String(hit.text || ''), opening).trim(), left);
      if (!part) continue;
      parts.push({ i: hit.i, where: locLabel(hit.loc), text: part });
      left -= part.length;
    }
    parts.sort((a, b) => a.i - b.i);
    return { ...got, ...size, whole: false, parts: [{ where: 'start', text: opening }, ...parts.map(({ where, text: t }) => ({ where, text: t }))] };
  }

  /**
   * 这条笔记是智伴归纳的，还是他自己写的。行上没存，看它的账：建它的是系统（「AI 综述」），或者有一次正文是智伴读了外面的内容
   * 替他写的（written_by，对话里替他存的），就是归纳的；后来他自己改过，也还是。
   * 从旧综述搬来的（origin_mindmap_id）也是归纳的；从资料上的「提炼笔记」搬来的是他手写的，虽然账上也记着系统搬的。
   * 账上查不到的，算他自己写的。
   */
  function authorOf(userId, n) {
    if (n.origin_mindmap_id) return 'gedo';
    const log = notes.listEvents(userId, { entityId: n.id, limit: Infinity });
    return log.some((e) => e.written_by === 'gedo' || (e.event === 'created' && e.actor === 'system')) ? 'gedo' : 'user';
  }

  function note(userId, id) {
    const n = notes.getNote(userId, id);
    if (!n || n.status === 'archived') return null;
    const body = String(n.body || '');
    return {
      type: 'note', id: n.id, title: n.title || null, kind: n.type || null, written_by: authorOf(userId, n),
      text: cut(body, TEXT_CHARS), chars: body.length, expired: notes.noteExpired(n, { timezone: timezoneOf(userId) }),
    };
  }

  function memory(userId, id) {
    const all = new Map(listEpisodes(userId).map((ep) => [ep.id, ep]));
    let ep = all.get(id);
    for (let i = 0; i < 32 && ep?.superseded_by; i += 1) ep = all.get(ep.superseded_by);   // 指着改之前的那一版：换成现在在用的
    if (!ep || ep.status === 'superseded' || ep.ai_excluded === true || isFictional(ep)) return null;
    const tz = timezoneOf(userId);
    const { date } = whenOf(ep, tz);
    const text = String(ep.content_raw || '').trim();
    return {
      type: 'memory', id: ep.id,
      // date 说得到哪一级就给到哪一级；说不准是 null，said 是他当时的说法（「大学时期」）。noted：没写哪天的事，date 是记下的那天
      // today：账号时区的今天，写「是今年的」用
      date, said: date ? null : ep.event_time?.label || null, noted: !ep.event_time?.value && !ep.event_time?.label, today: dayKeyOf(new Date(), tz),
      text: cut(text, TEXT_CHARS), chars: text.length, dimensions: ep.dimensions || [], expired: ep.status === 'expired',
    };
  }

  /**
   * @param {string} userId
   * @param {{ type: 'source'|'note'|'memory', id: string }} ref
   * @param {{ q?: string, max?: number }} [opts]  q＝他这句话，长资料按它挑段落；max＝这份资料至多给多少字
   * @returns {Promise<object|null>}
   *   source { id, title, kind, collection_id, no_text, chars, pages, whole, parts: [{ where, text }] }
   *          no_text: 不给正文的原因 sensitive（标了敏感）| off（关掉了发给模型）| coding（编程会话）| unread（还没读完）| failed（没读出来）
   *          parts: whole 时就一段整份的；不是整份的，第一段是开头（where: 'start'），后面按在文中的先后
   *   note   { id, title, kind, written_by, text, chars, expired } —— written_by: user | gedo（智伴归纳的、读了外面的内容替他写的，里面有别人的字）
   *   memory { id, date, said, noted, today, text, chars, dimensions, expired } —— id 是现在在用的那一版
   */
  return async function read(userId, { type, id } = {}, { q = '', max = POINTED_SOURCE_CHARS } = {}) {
    if (!userId || typeof id !== 'string' || !id) return null;
    if (type === 'source') return source(userId, id, { q: String(q || '').trim(), max: Math.min(POINTED_SOURCE_CHARS, Math.max(MIN_PART_CHARS, Number(max) || POINTED_SOURCE_CHARS)) });
    if (type === 'note') return note(userId, id);
    return type === 'memory' ? memory(userId, id) : null;
  };
}
