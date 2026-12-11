// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 自家会话解析。
 *
 * 吃的是 `.gmp` 里的 `conversations.jsonl` sidecar（E7 导出的那个形状），也吃用户
 * 单独上传的同一个文件。与 chatgpt / claude / gemini 三个解析器并列 —— **自家的
 * 导出没有理由走通用猜测**：那条兜底（detectConversations）靠字段名启发式认消息，
 * 遇到我们自己写的结构会把 `role_id`、`kind` 之类一起猜进正文。
 *
 * 输出形状与另外三个解析器一致（`{title, updated_at, text}`），于是下游
 * chunkConversations / memory.import 一行都不用改。
 */

/** 一条会话渲染成原文。与复盘抽取同一套「我 / AI」称呼，两条路读到的东西才一样。 */
function renderConversation(conv) {
  const msgs = Array.isArray(conv.messages) ? conv.messages : [];
  return msgs
    .map((m) => {
      const body = String(m?.content || '').trim();
      if (!body) return null;
      return `${m.role === 'user' ? '我' : 'AI'}: ${body}`;
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * 三种包法都认：会话数组、`{items:[…]}`、以及**单条会话对象**。
 *
 * 最后那种不是理论情况：`conversations.jsonl` 只有一条会话时它就是一行合法 JSON，
 * `JSON.parse` 直接给回一个对象 —— 不认它，「只导了一条会话的包」会整条静默丢掉。
 */
function asConversationArray(json) {
  if (Array.isArray(json)) return json;
  if (json && typeof json === 'object') {
    if (Array.isArray(json.items)) return json.items;
    if (Array.isArray(json.conversations)) return json.conversations;
    if (Array.isArray(json.messages)) return [json];
  }
  return [];
}

/**
 * @param {unknown} json 会话数组 / `{items:[…]}` / 单条会话对象
 * @returns {Array<{title:string,updated_at:number,text:string}>}
 */
export function parseGedoConversations(json) {
  return asConversationArray(json)
    .filter(c => c && typeof c === 'object')
    .map((conv) => ({
      title: String(conv.title || '').slice(0, 120),
      updated_at: Date.parse(conv.updated_at || conv.created_at || '') || 0,
      text: renderConversation(conv),
      // 逐条消息与时刻（B4，进原文层用）：E7 导出的 messages[].ts
      messages: (Array.isArray(conv.messages) ? conv.messages : [])
        .map((m) => ({
          role: m?.role === 'user' ? 'user' : 'assistant',
          text: String(m?.content || '').trim(),
          at: Date.parse(m?.ts || m?.created_at || '') || 0,
          id: m?.id || null,
        }))
        .filter((m) => m.text),
    }))
    .filter(c => c.text);
}

/**
 * 形状探测：`messages[].role` + `kind ∈ {chat,line}`。
 *
 * 两个条件都要，缺一个就会误吃别人的导出 —— `messages[].role` 这个形状在
 * OpenAI 系的各种文件里到处都是，单凭它认「这是 Gedo 的会话」太松。
 */
export function looksLikeGedo(json) {
  const first = asConversationArray(json).find(Boolean);
  if (!first || typeof first !== 'object') return false;
  if (first.kind !== 'chat' && first.kind !== 'line') return false;
  const msgs = first.messages;
  return Array.isArray(msgs) && msgs.some(m => m && (m.role === 'user' || m.role === 'assistant'));
}
