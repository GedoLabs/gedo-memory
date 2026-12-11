// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Perplexity「Export my data」解析（10-27）。
 * 导出路径：Settings → Account → Export my data（不是每个账号都有这个按钮），下载链接走邮件。
 *
 * zip 里的 `conversations-<YYYYMMDD>_<HHMMSS>-<hash>.json`（另有一份 xlsx，不读）：
 *   { conversations: [{ context_uuid, context_title, created_at, updated_at, mode,
 *                       entries: [{ entry_uuid, query, answer, created_at }] }] }
 * 一问一答是一条 entry，没有角色字段——所以通用探测器认不出，此前整份被拍平成一段字。
 * · `context_title` 就是第一个问题全文（可能很长、多行）：取第一行当标题。
 * · 导出不带来源，回答里的 `[1][2]` 角标指向不存在的东西，去掉（链接 `[1](…)` 与引用定义 `[1]:` 不动）。
 * · `updated_at` 可能早于最后一条 entry，取两者较晚的。
 * 依据：github.com/Superkikim/nexus-ai-chat-importer
 * （按 493 段真实会话的导出整理）。
 */

/** zip 里认这个文件名：日期 + 时间 + 哈希，与 ChatGPT 的 `conversations-000.json` 分得开。 */
export const PERPLEXITY_ENTRY = /(^|\/)conversations-\d{8}_\d{6}-[0-9a-z]+\.json$/i;

const CITE_MARK = /[ \t]*\[\d{1,3}\](?![(:])/g;

const at = (s) => Date.parse(s || '') || 0;

/**
 * @returns {Array<{title:string,updated_at:number,text:string,messages:Array<{role:'user'|'assistant',text:string,at:number,id:string|null}>}>}
 */
export function parsePerplexityExport(json) {
  const list = Array.isArray(json?.conversations) ? json.conversations : [];
  return list.map((conv) => {
    const messages = [];
    const entries = (Array.isArray(conv?.entries) ? conv.entries : [])
      .slice()
      .sort((a, b) => at(a?.created_at) - at(b?.created_at));
    for (const e of entries) {
      const when = at(e?.created_at);
      const id = typeof e?.entry_uuid === 'string' ? e.entry_uuid : null;
      const q = String(e?.query || '').trim();
      const a = String(e?.answer || '').replace(CITE_MARK, '').trim();
      if (q) messages.push({ role: 'user', text: q, at: when, id });
      if (a) messages.push({ role: 'assistant', text: a, at: when, id: null });
    }
    const text = messages.map((m) => `${m.role === 'user' ? '我' : 'AI'}: ${m.text}`).join('\n');
    const last = messages.length ? messages[messages.length - 1].at : 0;
    const title = String(conv?.context_title || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
    return {
      title: title.slice(0, 120),
      updated_at: Math.max(at(conv?.updated_at), at(conv?.created_at), last),
      text,
      messages,
    };
  }).filter((c) => c.text);
}

/** 形状探测：`conversations[]` 的元素带 `entries[]`，entry 是 query / answer 一对。 */
export function looksLikePerplexity(json) {
  const first = Array.isArray(json?.conversations) ? json.conversations.find(Boolean) : null;
  if (!first || typeof first !== 'object' || !Array.isArray(first.entries)) return false;
  const e = first.entries.find(Boolean);
  return !!(e && typeof e === 'object' && ('query' in e || 'answer' in e));
}
