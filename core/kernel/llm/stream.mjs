// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 新写（第 1 轮内核搬入）：运行时契约 「host.kernel.llm.stream」的适配器——把 router 的流式能力变成契约事件
/**
 * stream(task, request, { signal }) → AsyncIterable<LlmEvent>
 *   request  = { system: [{ text, cache? }], systemText?: string, messages: [{ role: 'user' | 'assistant', content: string | Block[], turnContext?: string }],
 *                tools: ToolSpec[], toolChoice?: { name } | 'any' | 'none' }
 *     systemText  给了就是 system 那条的整串 content（不认 _blocks 的端点读它；跨回合缓存下它比块多出本轮那一段）；没给 = 块的 text 用空行连
 *     turnContext 只认 user 消息上的非空字符串 → router 消息的 _turnContext（anthropic.provider 渲染成那条的第一个 text 块）
 *     Block  = { type: 'text', text } | { type: 'tool_use', id, name, input } | { type: 'tool_result', tool_use_id, content, is_error? }（图片块原样穿过）
 *     ToolSpec 取 name / description / input_schema（运行时 tools.mjs 的 scope / classify / execute 不下发）；`defer: true`（这件可以收起，
 *              工具表二段式 ./tool-defer.mjs）原样带下去，收不收由 provider 定。system 块上的 `deferIndex: true` 同理带下去
 *   LlmEvent = { type: 'text', text } | { type: 'thinking', thinking } | { type: 'tool_use', id, name, input }
 *            | { type: 'stop', reason: 'end' | 'tool_use' | 'max_tokens' | 'refusal', usage: { input_tokens, output_tokens, … } }
 *
 * 底下是 router.streamTask(task, messages, { options })：按任务名查注册表（route / options / lane），主车道带主备互切，
 * 具名车道按路由串降级。provider 的原始流块在这里归一：
 *   · system 块数组 → 一条 role:'system' 消息，_blocks 带 cache 标（anthropic.provider 据此打缓存断点），content 是整串（给不认 _blocks 的端点）；
 *   · toolChoice { name } → provider 认的 { tool: name }；'any' / 'none' 原样；
 *   · thinking 块的字段名从 text 改成 thinking；tool_call → tool_use（toolCall.arguments → input）；
 *   · provider 的 stop（Anthropic 在 usage 之前吐，OpenAI 只在撞上限时吐）先攒着，流收口时与 usage 合成**恰好一个** stop 收尾；
 *     没有显式 stop 就按「发过 tool_use → tool_use，否则 end」推断；
 *   · usage 经 usage-accumulator 累加（主备互切时可能不止一块），字段名照 Anthropic 口径：input_tokens 是**未缓存**那截，
 *     缓存读 / 写单列（cache_read_input_tokens / cache_creation_input_tokens），另带 model / provider 给计量；
 *   · error 块 → 抛 Error（code 'llm_error'）；aborted → 抛 name 'AbortError'（运行时据此收 aborted 终态）；
 *     activity / thinking_block 缺省丢掉（要的人用第三参开，见下）；tool_choice_softened 并进收尾的 stop（softened: true）。
 *
 * 第三个参数除 signal 外还认 dialect（方言补丁，见 router.withDialect）与 options（额外的 provider options，覆盖任务定义的）、
 * ledger / attribution（路由出口的用量账，./ledger.mjs：attribution 是这一轮记在谁、哪一项名下；成本行要留在调用方那一行的带 ledger: 'caller'）——
 * 契约只要求 signal，多的是给 chat / avatar 这类知道自己要什么的调用方。
 * activity: true 时把端点的心跳块 { type: 'activity' } 透出来（语音回合的 12 秒停摆看门狗靠它：大卡片写参数超过 12 秒不被误杀）；
 * 缺省丢掉，别的消费方不变（chat 车道 11-03 点名）。
 * thinkingBlocks: true 时把整块思考 { type: 'thinking_block', block } 透出来（11-16 runtime 车道点名）：block 原样是 provider 给的
 *（Anthropic 是 { type: 'thinking', thinking, signature } 或 { type: 'redacted_thinking', data }），调用方在带工具的续轮把它放回
 * assistant 内容的最前面——保留思考的那几代模型上，丢了它工具续轮会被拒。增量的 { type: 'thinking' } 照发，两者不互斥。
 * 强制 tool_choice 被 provider 软化成 auto（思考开着的模型不接受强制）时，收尾的 stop 多带 softened: true 与 softenedRequested
 *（原来要求的那个），调用方据此决定要不要催一句；没软化就不带这两个键，stop 的形状与以前一样。
 */

import { randomUUID } from 'node:crypto';
import { getLLMRouter } from './router.mjs';
import { createUsageAccumulator } from './usage-accumulator.mjs';

export const LLM_STOP_REASONS = Object.freeze(['end', 'tool_use', 'max_tokens', 'refusal']);

const STOP_MAP = Object.freeze({
  end_turn: 'end', stop_sequence: 'end', pause_turn: 'end', stop: 'end', end: 'end',
  tool_use: 'tool_use', tool_calls: 'tool_use',
  max_tokens: 'max_tokens', length: 'max_tokens',
  refusal: 'refusal', content_filter: 'refusal',
});

/** provider 的停止原因 → 契约的四种；没有显式原因就按发没发过 tool_use 推断。 */
export function mapStopReason(raw, sawToolUse) {
  if (raw != null && STOP_MAP[String(raw)]) return STOP_MAP[String(raw)];
  return sawToolUse ? 'tool_use' : 'end';
}

/** 契约 request → router / provider 的 messages（system 一条在前，带 _blocks）。 */
export function toRouterMessages(request) {
  if (!request || typeof request !== 'object') throw new TypeError('llm.stream: request must be an object');
  const out = [];
  const system = Array.isArray(request.system) ? request.system : [];
  const blocks = system
    .filter((b, i) => {
      if (b == null) return false;
      if (typeof b.text !== 'string') throw new TypeError(`llm.stream: system[${i}].text must be a string`);
      return b.text.length > 0;
    })
    .map((b) => ({ text: b.text, ...(b.cache ? { cache: true } : {}), ...(b.deferIndex ? { deferIndex: true } : {}) }));
  // systemText（11-16 runtime 点名）：给了就作整串 content——跨回合缓存下 _blocks 是 stable + session，整串是 stable + volatile，
  // 不认 _blocks 的端点（OpenAI / gedo）读整串；没给照旧用块的 text 连起来。没有块却给了 systemText：只出整串、不带 _blocks
  const systemText = typeof request.systemText === 'string' && request.systemText.length ? request.systemText : null;
  if (blocks.length) out.push({ role: 'system', content: systemText ?? blocks.map((b) => b.text).join('\n\n'), _blocks: blocks });
  else if (systemText) out.push({ role: 'system', content: systemText });
  const messages = Array.isArray(request.messages) ? request.messages : [];
  if (!messages.length) throw new TypeError('llm.stream: request.messages must have at least one message');
  messages.forEach((m, i) => {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) throw new TypeError(`llm.stream: messages[${i}].role must be user | assistant`);
    if (typeof m.content !== 'string' && !Array.isArray(m.content)) throw new TypeError(`llm.stream: messages[${i}].content must be a string or a block array`);
    // turnContext（11-16 runtime 点名）：本轮上下文挂在本轮 user 消息上，anthropic.provider 渲染成那条的第一个 text 块，别的端点忽略
    const tc = m.role === 'user' && typeof m.turnContext === 'string' && m.turnContext.length ? m.turnContext : null;
    out.push({ role: m.role, content: m.content, ...(tc ? { _turnContext: tc } : {}) });
  });
  return out;
}

/** ToolSpec[] → provider 认的工具声明（只带 name / description / input_schema 与收起标记 defer；两家 provider 的 _convertTool 都认这形）。 */
export function toRouterTools(tools) {
  if (tools == null) return [];
  if (!Array.isArray(tools)) throw new TypeError('llm.stream: request.tools must be an array');
  return tools.map((t, i) => {
    if (!t || typeof t.name !== 'string' || !t.name) throw new TypeError(`llm.stream: tools[${i}].name is required`);
    return {
      name: t.name,
      description: typeof t.description === 'string' ? t.description : '',
      input_schema: t.input_schema || t.parameters || { type: 'object', properties: {} },
      ...(t.defer === true ? { defer: true } : {}),
    };
  });
}

/** 契约的 toolChoice → provider 的：{ name } → { tool: name }；'any' / 'none' 原样；没给 → undefined。 */
export function toRouterToolChoice(tc) {
  if (tc == null || tc === 'auto') return undefined;
  if (tc === 'any' || tc === 'none') return tc;
  if (typeof tc === 'object') {
    const name = tc.name ?? tc.tool;
    if (typeof name === 'string' && name) return { tool: name };
  }
  throw new TypeError('llm.stream: toolChoice must be { name } | "any" | "none"');
}

function llmError(message) {
  const e = new Error(String(message || 'stream error'));
  e.code = 'llm_error';
  return e;
}

function abortError() {
  const e = new Error('llm.stream: aborted');
  e.name = 'AbortError';
  e.code = 'aborted';
  return e;
}

/** usage-accumulator 的快照 → 契约的 usage（Anthropic 字段名口径）。 */
function usageOut(acc) {
  const s = acc.snapshot();
  return {
    input_tokens: s.inputTokens,
    output_tokens: s.outputTokens,
    cache_read_input_tokens: s.cacheReadTokens,
    cache_creation_input_tokens: s.cacheWriteTokens,
    // 一小时档的缓存写入（ttl '1h' 的断点）：是 cache_creation_input_tokens 里的一部分，不是另加的；有才带（11-16 runtime 点名）
    ...(s.cacheWrite1hTokens > 0 ? { cache_creation_1h_input_tokens: s.cacheWrite1hTokens } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.provider ? { provider: s.provider } : {}),
  };
}

/**
 * 绑在一个 router 上的 stream（测试塞假 provider 的 router；组合根用缺省的 getLLMRouter()）。
 * @param {{ streamTask: Function }} router
 */
export function createStream(router) {
  if (!router || typeof router.streamTask !== 'function') throw new TypeError('llm.createStream: router with streamTask() is required');
  return async function* stream(task, request, { signal = null, dialect, options: extra, activity = false, thinkingBlocks = false, ledger, attribution } = {}) {
    if (typeof task !== 'string' || !task.trim()) throw new TypeError('llm.stream: task name is required');
    const messages = toRouterMessages(request);
    const tools = toRouterTools(request.tools);
    const toolChoice = toRouterToolChoice(request.toolChoice);
    const options = {
      ...(extra && typeof extra === 'object' ? extra : {}),
      ...(signal ? { signal } : {}),
      ...(tools.length ? { tools } : {}),
      ...(toolChoice !== undefined ? { toolChoice } : {}),
      ...(dialect ? { dialect } : {}),
    };

    const usage = createUsageAccumulator();
    let stopReason = null;
    let stopDetails = null;
    let sawToolUse = false;
    let softened = null;

    // 记账（./ledger.mjs）：attribution 是 { userId?, feature? }；成本行要留在调用方那一行的带 ledger: 'caller'（路由不交 sink）
    const ledgerOpts = { ...(ledger ? { ledger } : {}), ...(attribution && typeof attribution === 'object' ? { attribution } : {}) };
    for await (const ev of router.streamTask(task, messages, { options, ...ledgerOpts })) {
      switch (ev?.type) {
        case 'text':
          if (ev.text) yield { type: 'text', text: ev.text };
          break;
        case 'thinking': {
          const thinking = ev.thinking ?? ev.text;
          if (thinking) yield { type: 'thinking', thinking };
          break;
        }
        case 'tool_call': {
          const tc = ev.toolCall || {};
          sawToolUse = true;
          yield { type: 'tool_use', id: tc.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`, name: tc.name, input: tc.arguments ?? tc.input ?? {} };
          break;
        }
        case 'stop':
          if (ev.reason != null) stopReason = ev.reason;
          if (ev.details) stopDetails = ev.details;
          break;
        case 'usage':
          usage.add(ev);
          break;
        case 'error':
          throw llmError(ev.error);
        case 'aborted':
          throw abortError();
        case 'activity':
          if (activity) yield { type: 'activity' };   // 只给要的人（第三参 activity: true）
          break;
        case 'thinking_block':
          if (thinkingBlocks && ev.block) yield { type: 'thinking_block', block: ev.block };   // 只给要的人（第三参 thinkingBlocks: true）
          break;
        case 'tool_choice_softened':
          softened = ev.requested ?? true;
          break;
        default:
          break;   // done：契约外
      }
    }
    if (signal?.aborted) throw abortError();
    yield {
      type: 'stop',
      reason: mapStopReason(stopReason, sawToolUse),
      usage: usageOut(usage),
      ...(stopDetails ? { details: stopDetails } : {}),
      ...(softened != null ? { softened: true, softenedRequested: softened } : {}),
    };
  };
}

/** 缺省的 stream：绑在进程单例 router 上（router 在第一次调用时才建，import 期不读密钥）。 */
export function stream(task, request, opts) {
  return createStream(getLLMRouter())(task, request, opts);
}

export default { stream, createStream, mapStopReason, toRouterMessages, toRouterTools, toRouterToolChoice, LLM_STOP_REASONS };
