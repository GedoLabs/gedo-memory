// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Mistral Vibe（2026-05 前叫 Le Chat）导出解析（10-27）。
 * 导出路径：admin.mistral.ai/account/export → Export（整个账号）；单段会话在会话的 ⋯ 菜单里 Export chat。
 *
 * zip 里每段会话一个 `chat-<chatId>.json`，内容是**裸的消息数组**、没有标题：
 *   [{ id, version, chatId, role, createdAt, content, contentChunks: [{ text, type }] | null }]
 * · 用户的消息 `contentChunks` 为 null，正文在 `content`；回答的最后一块与 `content` 逐字相同——只取一份。
 * · 编辑过的消息同一个 id 有几个 `version`，留最大的那个。
 * · 没有标题：用第一句用户消息的第一行。
 * 此前整包只读了最大的那一个 JSON，导出了一百段只进来一段。
 * 依据：Mistral 帮助中心「How do I export my data」；github.com/Tomaz12345/llm-archive adapters/mistral.py。
 */

/** zip 里认这个文件名。 */
export const MISTRAL_CHAT_ENTRY = /(^|\/)chat-[^/]+\.json$/i;

function bodyOf(m) {
  if (typeof m?.content === 'string' && m.content.trim()) return m.content.trim();
  return (Array.isArray(m?.contentChunks) ? m.contentChunks : [])
    .filter((c) => c && (c.type === 'text' || c.type == null) && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
    .trim();
}

function oneChat(records) {
  const latest = new Map();
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const key = r.id || `${r.createdAt}-${latest.size}`;
    const prev = latest.get(key);
    if (!prev || (Number(r.version) || 0) >= (Number(prev.version) || 0)) latest.set(key, r);
  }
  const messages = [...latest.values()]
    .map((r) => {
      const role = r.role === 'user' ? 'user' : r.role === 'assistant' ? 'assistant' : null;
      const text = bodyOf(r);
      return role && text ? { role, text, at: Date.parse(r.createdAt || '') || 0, id: typeof r.id === 'string' ? r.id : null } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.at - b.at);
  if (!messages.length) return null;
  const firstAsk = messages.find((m) => m.role === 'user')?.text || '';
  return {
    title: (firstAsk.split('\n').map((l) => l.trim()).find(Boolean) || '').slice(0, 120),
    updated_at: Math.max(...messages.map((m) => m.at)),
    text: messages.map((m) => `${m.role === 'user' ? '我' : 'AI'}: ${m.text}`).join('\n'),
    messages,
  };
}

function isChatArray(arr) {
  const first = Array.isArray(arr) ? arr.find(Boolean) : null;
  return !!(first && typeof first === 'object' && 'chatId' in first && 'role' in first && ('contentChunks' in first || 'content' in first));
}

/**
 * 一段会话（消息数组）或多段（数组的数组，zip 里拼起来的）。
 * @returns {Array<{title:string,updated_at:number,text:string,messages:Array<{role:'user'|'assistant',text:string,at:number,id:string|null}>}>}
 */
export function parseMistralChats(json) {
  const chats = isChatArray(json) ? [json] : (Array.isArray(json) ? json.filter(isChatArray) : []);
  return chats.map(oneChat).filter(Boolean);
}

/** 形状探测：消息带 `chatId` 与 `contentChunks`（别家没有这一对）；也认 zip 拼起来的数组的数组。 */
export function looksLikeMistral(json) {
  if (isChatArray(json)) return true;
  return Array.isArray(json) && json.length > 0 && json.every(isChatArray);
}
