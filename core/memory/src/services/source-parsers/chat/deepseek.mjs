// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * DeepSeek 官方导出解析（10-27）。
 * 导出路径：网页版头像 → 设置 → 数据管理 → 导出所有历史对话（下载链接 7 天有效）。
 *
 * conversations.json = 会话数组 `{ id, title, inserted_at, updated_at, mapping }`，和 ChatGPT 一样是
 * mapping 树（从 `root` 起，编辑 / 重答会分叉），但节点上的消息没有 `author.role`、也没有
 * `content.parts`，而是一串片段 `message.fragments[{ type, content }]`：
 *   REQUEST = 用户这一句；RESPONSE = 回答；THINK = 推理过程；SEARCH / TOOL_* = 联网搜索与工具。
 * 只收 REQUEST 与 RESPONSE：推理过程是模型自言自语，不是关于用户的事实，混进来只会让提取跑偏。
 *
 * 此前它被 `looksLikeChatGPT`（看到 mapping）认走、解析出 0 段，再一路落到「把字符串拼起来」——
 * 问答边界、时间全丢，推理过程也混在里面。
 * 依据：github.com/Xe/x cmd/x/cmd/importer/deepseek（按真实导出写的导入器）。
 */

/** 回答里引用搜索结果的角标 `[citation:3]`：导出不带来源，留着只是噪音。 */
const CITATION = /\s*\[citation:\d+\]/g;

function fragmentText(fragments, type) {
  return (Array.isArray(fragments) ? fragments : [])
    .filter((f) => f && f.type === type && typeof f.content === 'string')
    .map((f) => f.content)
    .join('\n')
    .replace(CITATION, '')
    .trim();
}

/** 沿主线走：从 root 起每次取最后一个孩子（最近一次编辑 / 重答）。没有 root 时按时间排全部节点。 */
function mainPath(mapping) {
  const nodes = mapping && typeof mapping === 'object' ? mapping : {};
  const path = [];
  let cur = nodes.root;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (cur.message) path.push(cur.message);
    const kids = Array.isArray(cur.children) ? cur.children : [];
    cur = kids.length ? nodes[kids[kids.length - 1]] : null;
  }
  if (path.length) return path;
  return Object.values(nodes)
    .map((n) => n?.message)
    .filter(Boolean)
    .sort((a, b) => (Date.parse(a.inserted_at || '') || 0) - (Date.parse(b.inserted_at || '') || 0));
}

/**
 * @returns {Array<{title:string,updated_at:number,text:string,messages:Array<{role:'user'|'assistant',text:string,at:number,id:string|null}>}>}
 */
export function parseDeepSeekConversations(json) {
  const arr = Array.isArray(json) ? json : [];
  return arr.map((conv) => {
    const messages = [];
    for (const m of mainPath(conv?.mapping)) {
      const at = Date.parse(m.inserted_at || '') || 0;
      const ask = fragmentText(m.fragments, 'REQUEST');
      if (ask) messages.push({ role: 'user', text: ask, at, id: null });
      const answer = fragmentText(m.fragments, 'RESPONSE');
      if (answer) messages.push({ role: 'assistant', text: answer, at, id: null });
    }
    const text = messages.map((m) => `${m.role === 'user' ? '我' : 'AI'}: ${m.text}`).join('\n');
    return {
      title: String(conv?.title || '').slice(0, 120),
      updated_at: Date.parse(conv?.updated_at || conv?.inserted_at || '') || 0,
      text,
      messages,
    };
  }).filter((c) => c.text);
}

/** 形状探测：mapping 树里的消息带 `fragments` 数组（ChatGPT 的是 `content.parts`）。 */
export function looksLikeDeepSeek(json) {
  const first = Array.isArray(json) ? json.find(Boolean) : null;
  if (!first || typeof first !== 'object' || !first.mapping || typeof first.mapping !== 'object') return false;
  return Object.values(first.mapping).some((n) => Array.isArray(n?.message?.fragments));
}
