// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Grok（xAI）账号数据导出解析（10-27）。
 * 导出路径：accounts.x.ai/data → Download account data，下载链接走邮件。
 *
 * 整份导出在 zip 里的 `…/prod-grok-backend.json`（外层目录名会变）：
 *   { conversations: [{ conversation: { id, title, create_time, modify_time },
 *                        responses: [{ response: { _id, sender, message, create_time } }] }],
 *     projects, tasks, media_posts }
 * 同一个包里的 `prod-mc-auth-mgmt-api.json` / `prod-mc-billing.json` 是账号与账单，**不读**。
 *
 * · 作者只看 `sender`（human / assistant / 旧行的 ASSISTANT）；`model` 在用户的消息上也有值，不能拿来判。
 * · `create_time` 是 Mongo 形的 `{ $date: { $numberLong: "<ms>" } }`，也见过 ISO 串。
 * · 一问一答偶尔同一毫秒：同刻时用户在前。
 * · 回答里内嵌的卡片 / 产物标签（`<grok:render …>`、`<xaiArtifact …>`）去掉标签留正文。
 * 依据：github.com/Superkikim/nexus-ai-chat-importer
 * （按 256 段真实会话的导出整理）。
 */

/** zip 里认这一个文件。 */
export const GROK_BACKEND_ENTRY = /(^|\/)prod-grok-backend\.json$/i;

function timeOf(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  if (typeof v === 'string') return Date.parse(v) || Number(v) || 0;
  const d = v.$date;
  if (d != null) return typeof d === 'object' ? Number(d.$numberLong) || 0 : timeOf(d);
  return 0;
}

function cleanBody(s) {
  return String(s || '')
    .replace(/<grok:render\b[\s\S]*?<\/grok:render>/gi, '')
    .replace(/<\/?xaiArtifact\b[^>]*>/gi, '')
    .trim();
}

/**
 * @returns {Array<{title:string,updated_at:number,text:string,messages:Array<{role:'user'|'assistant',text:string,at:number,id:string|null}>}>}
 */
export function parseGrokExport(json) {
  const list = Array.isArray(json?.conversations) ? json.conversations : [];
  return list.map((item) => {
    const meta = item?.conversation || {};
    const messages = (Array.isArray(item?.responses) ? item.responses : [])
      .map((r) => r?.response || r)
      .map((r) => {
        const sender = String(r?.sender || '').toLowerCase();
        const role = sender === 'human' || sender === 'user' ? 'user' : sender === 'assistant' ? 'assistant' : null;
        const text = cleanBody(r?.message);
        return role && text ? { role, text, at: timeOf(r.create_time), id: typeof r._id === 'string' ? r._id : null } : null;
      })
      .filter(Boolean)
      .sort((a, b) => (a.at - b.at) || (a.role === b.role ? 0 : a.role === 'user' ? -1 : 1));
    const text = messages.map((m) => `${m.role === 'user' ? '我' : 'AI'}: ${m.text}`).join('\n');
    // modify_time 会落后于最后一条消息（实测最多四天半），取两者较晚的那个
    const last = messages.length ? messages[messages.length - 1].at : 0;
    return {
      title: String(meta.title || '').slice(0, 120),
      updated_at: Math.max(timeOf(meta.modify_time), timeOf(meta.create_time), last),
      text,
      messages,
    };
  }).filter((c) => c.text);
}

/** 形状探测：`conversations[]` 的元素是 `{ conversation, responses }` 这一对。 */
export function looksLikeGrok(json) {
  const first = Array.isArray(json?.conversations) ? json.conversations.find(Boolean) : null;
  return !!(first && typeof first === 'object' && first.conversation && Array.isArray(first.responses));
}
