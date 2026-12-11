// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Day One 日记导出 → 一份按日期排的文档（10-27）。
 * 导出路径：iOS 设置 → Import/Export → Export → JSON；Mac：File → Export → JSON。得到一个 zip：
 * 每本日记一个 `<日记名>.json`，旁边是 photos/ videos/ 等附件目录（不读）。
 *
 *   { metadata: { version }, entries: [{ uuid, creationDate, modifiedDate, text, tags, starred,
 *                                         location: { placeName, localityName, country, latitude, longitude } }] }
 *
 * · 每篇以 `# 日期 · 地点` 开头：分块器认 `#` 标题，检索命中能说出「那是哪天的日记」。
 * · 地点只写地名与城市、国家，**不写经纬度**——够回忆用，不给精确坐标。
 * · 正文里的图片引用（`![](dayone-moment://…)`）去掉：附件不读，留着只是乱码。
 * 此前单传 JSON 时短日记会被「成品记忆清单」探测认走、直接进确认队列，长的整份被拍平。
 * 依据：github.com/marcdonald/obsidian-day-one-importer src/schema.ts（按真实导出写的 zod 结构）。
 */

const MOMENT = /!\[[^\]]*\]\(dayone-moment:[^)]*\)/g;

function looksLikeEntry(e) {
  return !!(e && typeof e === 'object' && typeof e.uuid === 'string' && typeof e.creationDate === 'string' && 'text' in e);
}

/** 形状探测：`entries[]` 的元素带 uuid + creationDate + text。 */
export function looksLikeDayOne(json) {
  const first = Array.isArray(json?.entries) ? json.entries.find(Boolean) : null;
  return looksLikeEntry(first);
}

function placeOf(loc) {
  if (!loc || typeof loc !== 'object') return '';
  return [loc.placeName, loc.localityName, loc.country]
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter((s, i, arr) => s && arr.indexOf(s) === i)
    .join(', ');
}

/**
 * @param {object|object[]} json  一本日记，或 zip 里几本拼起来的数组
 * @returns {{ kind: 'doc', text: string, title: string, warnings: string[], dayone: { entries: number } }}
 */
export function parseDayOne(json) {
  const books = Array.isArray(json) ? json : [json];
  const entries = books
    .flatMap((b) => (Array.isArray(b?.entries) ? b.entries : []))
    .filter(looksLikeEntry)
    .map((e) => ({
      at: Date.parse(e.creationDate) || 0,
      text: String(e.text || '').replace(MOMENT, '').replace(/\n{3,}/g, '\n\n').trim(),
      place: placeOf(e.location),
      tags: Array.isArray(e.tags) ? e.tags.filter((t) => typeof t === 'string' && t.trim()) : [],
    }))
    .filter((e) => e.text)
    .sort((a, b) => a.at - b.at);
  if (!entries.length) {
    const err = new Error('Day One 导出里没有带文字的日记');
    err.code = 'NO_CONTENT';
    throw err;
  }
  const text = entries.map((e) => {
    const day = e.at ? new Date(e.at).toISOString().slice(0, 10) : 'undated';
    const head = [day, e.place].filter(Boolean).join(' · ');
    const tags = e.tags.length ? `\n\n#${e.tags.join(' #')}` : '';
    return `# ${head}\n\n${e.text}${tags}`;
  }).join('\n\n');
  return { kind: 'doc', text, title: 'Day One', warnings: [], dayone: { entries: entries.length } };
}
