// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 新写（12-20，E3 第 2 步）：主对话工具表二段式在 provider 这一层的机制——
/**
 * 工具表二段式：低频工具平时只列名字，用的时候再装载（Anthropic `defer_loading` + 我们自己的 `load_tools`）。
 *
 * 分工：
 *   · 编排层照旧给**全量**工具表，只在要收起的工具上打 `defer: true`（谁打、打哪些由灰度 {@link toolDeferFor} 与名单决定）；
 *   · **收不收由 provider 按每次请求决定**——Anthropic 直连官方接口、模型支持（lanes.supportsToolDefer）时，打了标的换成
 *     `defer_loading: true`，再加一件常驻的协议工具 `load_tools`（{@link loadToolsDefinition}）；
 *     其余情况（网关、不支持的模型、非流式调用、OpenAI / 百炼 / gedo / 专属模型）剥掉标记、发全量，与没有这件事时一样。
 *   · 回退按每次调用判，同一轮里 Claude 和别家可能交替：不收起的那次请求把历史里 `load_tools` 那一对调用和结果丢掉
 *     （{@link withoutToolDefer}）；收起的那次把历史里指向「这次没收起 / 这次没有」的工具的 `tool_reference` 换成一句话
 *     （{@link sanitizeToolReferences}），免得 API 因「Tool reference not found」整个请求 400。
 *
 * `load_tools` 的执行在编排层（第 3 步）：结果交 {@link toolReferenceContent}（`tool_result.content` 是块数组，不是字符串）。
 * 用户在「+」里点名的那件（`options.toolChoice.tool` / `options.forcedTool`）这次不收起。
 *
 * 系统提示里的索引（收起的工具名和一句用途）也只在真收起时才该出现：编排层把它放进 system 那条的 `_blocks`、
 * 块上带 `deferIndex: true`，整串 `content` 里不放——anthropic.provider 只在这次真收起时渲染这一块，不认 `_blocks` 的端点读整串、看不见它。
 * 别放在第一块：router 的方言补丁并进 `_blocks[0]`，那一块被跳过补丁也跟着没了。
 */
import { inRollout } from '../platform/rollout.mjs';
import { runtimeEnv } from '../platform/runtime-config.mjs';

/** 常驻的协议工具名。 */
export const LOAD_TOOLS = 'load_tools';

/** 工具声明上「这件可以收起」的标记（编排层打，provider 消化掉，不出站）。 */
export const DEFER_MARK = 'defer';

/** 工具声明的名字（Anthropic 形状 `name`，OpenAI 形状 `function.name`）。 */
export function toolNameOf(tool) {
  return tool?.name || tool?.function?.name || '';
}

/** 打了收起标记没有。 */
export function isDeferMarked(tool) {
  return !!tool && tool[DEFER_MARK] === true;
}

/** 去掉收起标记（没有就原样回，不复制）。 */
export function stripDeferMark(tool) {
  if (!tool || typeof tool !== 'object' || !Object.hasOwn(tool, DEFER_MARK)) return tool;
  const { [DEFER_MARK]: _drop, ...rest } = tool;
  return rest;
}

/**
 * 常驻协议工具 `load_tools` 的声明（Anthropic 形状）。names 的取值是这次请求里**打了标**的全部工具名
 *（不扣掉被点名强制的那件）：同一个人每次一样，声明的字节就稳，前缀缓存不因某一轮点名了工具而重写。
 * @param {string[]} names
 */
export function loadToolsDefinition(names) {
  return {
    name: LOAD_TOOLS,
    description: '装载收起的工具：names 写要用的工具名（可以一次装几件），装上后这一轮就能照常调用它。只在用户这句话明确要用其中某件时才装；拿不准就别装，正常回答。',
    input_schema: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string', enum: [...names] },
          minItems: 1,
          description: '要装载的工具名',
        },
      },
      required: ['names'],
    },
  };
}

/** `load_tools` 的结果：交给 `tool_result.content` 的块数组（provider 原样透传，不 stringify）。 */
export function toolReferenceContent(names) {
  return (Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n).map((n) => ({ type: 'tool_reference', tool_name: n }));
}

/** 这份工具结果是不是 `load_tools` 那种块数组（至少一个 tool_reference，其余只许 text）。 */
export function isToolReferenceContent(result) {
  return Array.isArray(result)
    && result.some((b) => b?.type === 'tool_reference')
    && result.every((b) => b?.type === 'tool_reference' || b?.type === 'text');
}

/** tool_reference 在不收起的请求里换成的一句话（模型看得懂，别家也收）。 */
function referenceText(name, available) {
  return available ? `Tool loaded: ${name}. Call it directly.` : `Tool not available: ${name}.`;
}

/**
 * 把一份工具结果（字符串或块数组）里的 tool_reference 换成文字。不收起的请求、别家的转换用。
 * @param {Set<string>} [available] 这次请求里有的工具名
 */
export function toolReferencesAsText(content, available = new Set()) {
  if (!Array.isArray(content) || !content.some((b) => b?.type === 'tool_reference')) return content;
  const text = content.map((b) => (b?.type === 'tool_reference' ? referenceText(b.tool_name, available.has(b.tool_name)) : b?.type === 'text' ? b.text : '')).filter(Boolean).join('\n');
  return text || 'No tools loaded.';
}

/**
 * 按这次的决定给工具表定稿（已转成 Anthropic 形状、标记已剥，标记另由 marked 给）。
 * 不收的：被点名的（keep）、`load_tools` 自己、带 cache_control 的（与 defer_loading 同在一件上 400）、服务端工具（有 type 的）。
 * 一件都没收起就原样回、不加 `load_tools`（API 要求至少一件不收起，`load_tools` 就是那一件）。
 *
 * @param {object[]} tools 转好的声明
 * @param {Set<string>} marked 打了标的名字
 * @param {{ keep?: Array<string|null|undefined> }} [o]
 * @returns {{ tools: object[], deferred: string[] }}
 */
export function deferToolList(tools, marked, { keep = [] } = {}) {
  const list = Array.isArray(tools) ? tools : [];
  if (!marked?.size || !list.length) return { tools: list, deferred: [] };
  const keepSet = new Set(keep.filter((n) => typeof n === 'string' && n));
  const present = new Set(list.map(toolNameOf));
  const deferred = [];
  const out = list.map((t) => {
    const name = toolNameOf(t);
    if (!marked.has(name) || keepSet.has(name) || name === LOAD_TOOLS || t.cache_control || (t.type && t.type !== 'custom')) return t;
    deferred.push(name);
    return { ...t, defer_loading: true };
  });
  if (!deferred.length) return { tools: list, deferred: [] };
  if (!present.has(LOAD_TOOLS)) out.push(loadToolsDefinition([...marked].filter((n) => n !== LOAD_TOOLS && present.has(n))));
  return { tools: out, deferred };
}

/** 历史里 `load_tools` 那几次调用的 id（Anthropic 块形状与 OpenAI tool_calls 形状都认）。 */
function loadToolsCallIds(messages) {
  const ids = new Set();
  for (const m of messages) {
    if (m?.role !== 'assistant') continue;
    if (Array.isArray(m.content)) for (const b of m.content) if (b?.type === 'tool_use' && b.name === LOAD_TOOLS && b.id) ids.add(b.id);
    if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) if (c?.function?.name === LOAD_TOOLS && c.id) ids.add(c.id);
  }
  return ids;
}

/** 历史里有没有 tool_result 带着 tool_reference。 */
function hasToolReference(messages) {
  return messages.some((m) => m?.role === 'user' && Array.isArray(m.content)
    && m.content.some((b) => b?.type === 'tool_result' && Array.isArray(b.content) && b.content.some((x) => x?.type === 'tool_reference')));
}

const SPOKEN = new Set(['text', 'tool_use']);

/**
 * 不收起的那次请求用：丢掉历史里 `load_tools` 那一对调用和结果；别处残留的 tool_reference 换成一句话。
 * assistant 那条丢完只剩思考块（或空了）就整条不要；user 那条丢完空了也不要。没有可改的就原样回（同一个数组）。
 * system 消息原样穿过。
 *
 * @param {object[]} messages
 * @param {Set<string>} [available] 这次请求里有的工具名（换文字时说「已经能直接用」还是「这次没有」）
 */
export function withoutToolDefer(messages, available = new Set()) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  const ids = loadToolsCallIds(messages);
  if (!ids.size && !hasToolReference(messages)) return messages;   // 绝大多数请求：一次扫描、零复制
  let changed = false;
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') { out.push(m); continue; }
    if (m.role === 'tool' && ids.has(m.tool_call_id)) { changed = true; continue; }
    if (m.role === 'assistant' && ids.size) {
      let next = m;
      if (Array.isArray(m.content) && m.content.some((b) => b?.type === 'tool_use' && ids.has(b.id))) {
        const content = m.content.filter((b) => !(b?.type === 'tool_use' && ids.has(b.id)));
        if (!content.some((b) => SPOKEN.has(b?.type) && (b.type !== 'text' || b.text))) { changed = true; continue; }
        next = { ...next, content };
      }
      if (Array.isArray(m.tool_calls) && m.tool_calls.some((c) => ids.has(c?.id))) {
        const toolCalls = m.tool_calls.filter((c) => !ids.has(c?.id));
        const hasText = typeof next.content === 'string' ? !!next.content : Array.isArray(next.content) && next.content.length > 0;
        if (!toolCalls.length && !hasText) { changed = true; continue; }
        next = { ...next };
        if (toolCalls.length) next.tool_calls = toolCalls; else delete next.tool_calls;
      }
      if (next !== m) changed = true;
      out.push(next);
      continue;
    }
    if (m.role === 'user' && Array.isArray(m.content)) {
      let touched = false;
      const content = [];
      for (const b of m.content) {
        if (b?.type === 'tool_result' && ids.has(b.tool_use_id)) { touched = true; continue; }
        if (b?.type === 'tool_result' && Array.isArray(b.content) && b.content.some((x) => x?.type === 'tool_reference')) {
          touched = true;
          content.push({ ...b, content: toolReferencesAsText(b.content, available) });
          continue;
        }
        content.push(b);
      }
      if (!touched) { out.push(m); continue; }
      changed = true;
      if (content.length) out.push({ ...m, content });
      continue;
    }
    out.push(m);
  }
  return changed ? out : messages;
}

/**
 * 收起的那次请求用：历史里的 tool_reference 只留指向**这次收起了**的工具的；指向这次没收起（被点名、带缓存标）或这次没有的，
 * 换成一句话——API 对找不到的引用整个请求 400。没有可改的就原样回（同一个数组）。
 *
 * @param {object[]} messages
 * @param {{ deferred: Set<string>, available: Set<string> }} o
 */
export function sanitizeToolReferences(messages, { deferred, available }) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  let changed = false;
  const out = messages.map((m) => {
    if (m?.role !== 'user' || !Array.isArray(m.content)) return m;
    let touched = false;
    const content = m.content.map((b) => {
      if (b?.type !== 'tool_result' || !Array.isArray(b.content)) return b;
      if (!b.content.some((x) => x?.type === 'tool_reference' && !deferred.has(x.tool_name))) return b;
      touched = true;
      const inner = b.content.map((x) => (x?.type === 'tool_reference' && !deferred.has(x.tool_name)
        ? { type: 'text', text: referenceText(x.tool_name, available.has(x.tool_name)) }
        : x));
      return { ...b, content: inner };
    });
    if (!touched) return m;
    changed = true;
    return { ...m, content };
  });
  return changed ? out : messages;
}

/**
 * 灰度：这个人的主对话收不收起低频工具。名单 `TOOL_DEFER_USERS`（id / 邮箱 / `*` / `beta`，写法与 `CHAT_ACTIONS_USERS` 一样），
 * 缺省空＝谁都不开。每次现读运行时视图（运营台登记了就盖过 `.env`；没登记就是 `.env`）。
 * 编排层据此决定给不给工具打 `defer` 标；provider 不看它（它只看标记、端点和模型）。
 *
 * @param {{ id?: string, email?: string } | null | undefined} user
 * @param {Record<string, string|undefined>} [env]
 * @param {{ emailOf?: (userId: string) => string, isBeta?: (userId: string) => boolean }} [deps]
 */
export function toolDeferFor(user, env = runtimeEnv(), deps = {}) {
  return !!user?.id && inRollout(env.TOOL_DEFER_USERS, user, deps);
}

export default {
  LOAD_TOOLS, DEFER_MARK, toolNameOf, isDeferMarked, stripDeferMark, loadToolsDefinition, toolReferenceContent,
  isToolReferenceContent, toolReferencesAsText, deferToolList, withoutToolDefer, sanitizeToolReferences, toolDeferFor,
};
