// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * ChatGPT 官方导出解析（自 memory-import.service 迁入，逻辑原样）。
 * 导出路径：设置 → 数据控制 → 导出数据 → 邮件收 zip（内含 conversations.json）。
 * conversations.json = 会话数组，消息存 mapping 树（编辑/重答产生分支），按 create_time 线性化。
 */

/**
 * messages：逐条消息与它的时刻（B4，进原文层用；text 照旧给抽取）。
 * @returns {Array<{title:string,updated_at:number,text:string,messages:Array<{role:'user'|'assistant',text:string,at:number,id:string|null}>}>}
 */
export function parseChatGPTConversations(json) {
  const arr = Array.isArray(json) ? json : [];
  return arr.map(conv => {
    const nodes = Object.values(conv.mapping || {})
      .map(n => n?.message)
      .filter(m => m && (m.author?.role === 'user' || m.author?.role === 'assistant'))
      .filter(m => Array.isArray(m.content?.parts))
      .sort((a, b) => (a.create_time || 0) - (b.create_time || 0));
    const messages = nodes
      .map(m => ({
        role: m.author.role === 'user' ? 'user' : 'assistant',
        text: m.content.parts.filter(p => typeof p === 'string').join('\n').trim(),
        at: m.create_time ? Math.round(m.create_time * 1000) : 0,
        id: m.id || null,
      }))
      .filter(m => m.text);
    const text = messages.map(m => `${m.role === 'user' ? '我' : 'AI'}: ${m.text}`).join('\n');
    return {
      title: String(conv.title || '').slice(0, 120),
      updated_at: (conv.update_time || conv.create_time || 0) * 1000,
      text,
      messages,
    };
  }).filter(c => c.text);
}

/** 形状探测：数组元素带 mapping 树即视为 ChatGPT 导出。 */
export function looksLikeChatGPT(json) {
  const first = Array.isArray(json) ? json.find(Boolean) : null;
  return !!(first && typeof first === 'object' && first.mapping && typeof first.mapping === 'object');
}
