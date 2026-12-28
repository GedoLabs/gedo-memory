// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Anthropic (Claude) Provider
 * 
 * Primary LLM provider for GEDO V2:
 * - Messages API with streaming
 * - Tool use (function calling)
 * - Multi-turn conversation support
 */

import Anthropic from '@anthropic-ai/sdk';
import { LLMProvider } from './provider.mjs';
import { toAnthropicImage } from './image-blocks.mjs';
import { resolveProxyUrl, applyProxy } from './proxy.mjs';
import { resolveVisionFlag } from './vision-support.mjs';
import { runtimeRaw } from '../platform/runtime-config.mjs';
import { normalizeUsage, mergeWithinCall } from './usage-accumulator.mjs';
import {
  resolveLane, supportsForcedToolChoice, supportsEffort, hasPreservedThinking, wantsServerFallback,
  economyContextManagement, BETA_CONTEXT_MANAGEMENT,
  thinkingDisplay, thinkingOffParam, BETA_THINKING_BINDING, BETA_SERVER_FALLBACK, supportsToolDefer,
} from './lanes.mjs';
import {
  LOAD_TOOLS, toolNameOf, isDeferMarked, stripDeferMark, deferToolList, withoutToolDefer, sanitizeToolReferences,
  isToolReferenceContent, toolReferencesAsText,
} from './tool-defer.mjs';

/**
 * **采样参数被移除的模型**（2026-09-12）。Sonnet 5 / Opus 5 / Opus 4.8 / 4.7 与
 * Fable·Mythos 5 系列不再接受 `temperature` / `top_p` / `top_k` —— 发过去不是被忽略，
 * 是**整个请求 400**。而本 provider 三个调用点都无条件写 `temperature: 0.7`，
 * 所以升模型这件事不改这里就等于把 Anthropic 车道整条打死（表现同 2026-09-05 那次：
 * router 静默 fallback 到别家，用户只觉得慢，日志里才看得见 400）。
 *
 * 判据写成「哪些不收」而不是「哪些收」：新模型只会继续移除采样参数，漏写一个新模型
 * 的代价是整条车道 400；漏写一个老模型的代价只是那一轮用模型默认温度。
 * 注意 `sonnet-5` 不会误伤 `sonnet-4-5`（后者串里是 `sonnet-4-5`），`opus-5` 同理。
 * Haiku 5.5（2026-10-08 起的快档 / 通话口播）同样：temperature 只收 1、top_p 只收 0.99，
 * 别的值一律 400——通话看图那一跳写死的 0.2 就会整条打死。`haiku-5` 不会误伤 `haiku-4-5`。
 */
const NO_SAMPLING = ['fable-5', 'mythos-5', 'opus-5', 'opus-4-8', 'opus-4-7', 'sonnet-5', 'haiku-5'];

/** 该模型还收不收 temperature。 */
export function acceptsSampling(model) {
  const m = String(model || '').toLowerCase();
  return !NO_SAMPLING.some((k) => m.includes(k));
}

export class AnthropicProvider extends LLMProvider {
  constructor(config = {}) {
    super(config);
    this.apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY;
    // 模型名：config.model 钉死；没给就每次现读 ANTHROPIC_MODEL（12-17 运营台开关页能改，运营台的值盖过 .env；见下面的 getter）
    this.model = config.model || null;
    this.maxTokens =
      config.maxTokens || Number(process.env.ANTHROPIC_MAX_TOKENS) || 4096;
    const baseURL = config.baseURL || process.env.ANTHROPIC_BASE_URL || undefined;
    const timeout =
      config.timeout ??
      (process.env.ANTHROPIC_TIMEOUT_MS ? Number(process.env.ANTHROPIC_TIMEOUT_MS) : undefined);

    if (!this.apiKey) {
      console.warn('[AnthropicProvider] No API key provided');
    }

    const clientOpts = {
      apiKey: this.apiKey,
      // 重试次数：提升到 3 次，与 OpenAIEnhancedProvider 保持一致
      maxRetries: 3,
    };
    if (baseURL) clientOpts.baseURL = baseURL;
    if (timeout != null && !Number.isNaN(timeout)) clientOpts.timeout = timeout;

    // Route through an HTTP proxy when configured (local dev behind a
    // region-restricted network). No proxy env → direct (production default).
    applyProxy(clientOpts, {
      proxyUrl: resolveProxyUrl({ explicitEnvVar: 'ANTHROPIC_PROXY', configProxyUrl: config.proxyUrl }),
      baseURL,
      label: 'AnthropicProvider',
    });

    this.client = new Anthropic(clientOpts);
    this.baseURL = baseURL || null;
    // Claude 3 起全系带视觉，所以这里几乎恒为 true；留 ANTHROPIC_VISION 是给
    // 指到自建网关（ANTHROPIC_BASE_URL）却接了个纯文本模型的部署留的关闭开关。
    this.vision = resolveVisionFlag(config.vision, 'ANTHROPIC_VISION');
  }

  get model() {
    return this._model || runtimeRaw('ANTHROPIC_MODEL') || 'claude-sonnet-5-6';
  }

  set model(v) {
    this._model = v || null;
  }

  describe() {
    return { provider: 'anthropic', model: this.model, vision: this.supportsVision() };
  }

  /**
   * 是不是直连 Anthropic 官方接口（没经自建网关 / 兼容层）。
   * 要用**服务端认得的工具面**（`browser_toolset_*` 这一类）的调用方据此判能不能用：网关多半不认，
   * 认了也未必带着官方接口那一层对页面内容的分类器——那时宁可说「现在用不了」。
   */
  isDirect() {
    if (!this.baseURL) return true;
    try { return new URL(this.baseURL).hostname === 'api.anthropic.com'; } catch { return false; }
  }

  /**
   * 原样的一次 Messages 调用：内容块原样进、原样出，不经本 provider 的归一。
   *
   * 给要用服务端认得的工具面的调用方：那种声明里没有 `input_schema`，`tool_use` / `tool_result` 上带
   * `toolset_name`——`chat` / `chatStream` 会把工具声明过一遍 `_convertTool`、把回话拍平成
   * `{ content, toolCalls }`，两样都会把它弄丢。system 在 `body.system` 里给（不从 messages 里拆）。
   *
   * 走流式再取终稿：非流式的请求在模型生成期间连接上没有字节，本机代理会掐（见 router.chatToText）。
   * 不重试之外的事一概不做——没有降级链：调用方要的就是这一家、这一套工具面。
   *
   * @param {{ system?: string|object[], messages: object[], tools?: object[], tool_choice?: object, max_tokens?: number }} body
   * @param {{ lane?: string, model?: string, effort?: string, signal?: AbortSignal, timeout?: number, cacheConversation?: boolean }} [options]
   *        `cacheConversation`：在最后一条消息上挂一个 5 分钟缓存断点（多轮工具往返时前缀按 0.1× 读回）
   * @returns {Promise<{ content: object[], stop_reason: string|null, stop_details?: object, usage: object, model: string }>}
   */
  async messagesRaw(body, options = {}) {
    const lane = this._lane(options);
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const params = {
      model: lane.model,
      max_tokens: body?.max_tokens || lane.maxTokens,
      messages: options.cacheConversation ? withConversationBreakpoint(messages) : messages,
    };
    if (body?.system) params.system = body.system;
    if (Array.isArray(body?.tools) && body.tools.length) params.tools = body.tools;
    if (body?.tool_choice) params.tool_choice = body.tool_choice;
    this._applyLaneParams(params, lane);
    const message = await this.client.messages.stream(params, this._requestOpts(params, options)).finalMessage();
    if (message.stop_reason === 'refusal') {
      console.warn(`[AnthropicProvider] refusal (${message.stop_details?.category || 'unknown'}) model=${message.model || lane.model}`);
    }
    return {
      // 过一遍 JSON：SDK 在流式累加时往 tool_use 块上挂了不可枚举的缓冲，原样回传给下一次请求之前先洗掉。
      content: JSON.parse(JSON.stringify(message.content || [])),
      stop_reason: message.stop_reason ?? null,
      ...(message.stop_details ? { stop_details: message.stop_details } : {}),
      usage: message.usage || {},
      model: message.model || lane.model,
    };
  }

  /**
   * 按档位解析这次调用的模型 / effort / max_tokens（lanes.mjs）。
   * 调用方显式 `options.model` 优先；深档没配置时 `lane:'deep'` 退回标准档（旧行为）。
   */
  _lane(options) {
    return resolveLane(options, { model: this.model, maxTokens: this.maxTokens });
  }

  /**
   * 请求级的 beta 头。Opus 5.5 / 5.6、Sonnet 5.6、Fable / Mythos 这一代要两样：思考块绑定的显式声明
   *（`thinking-binding-controls`）与服务端拒答兜底（`server-side-fallback`）。
   * 走标准 `messages` 端点 + `anthropic-beta` 头，而不是换到 `client.beta.messages`：
   * 事件形状与既有流式解析一字不改。
   */
  _requestOpts(params, options = {}) {
    const betas = [];
    if (params.thinking?.block_binding) betas.push(BETA_THINKING_BINDING);
    if (params.fallbacks) betas.push(BETA_SERVER_FALLBACK);
    if (params.context_management) betas.push(BETA_CONTEXT_MANAGEMENT);
    const out = {};
    if (options.signal) out.signal = options.signal;
    if (options.timeout) out.timeout = options.timeout;
    if (betas.length) out.headers = { 'anthropic-beta': betas.join(',') };
    return out;
  }

  /**
   * 这次请求的工具表与历史。
   *
   * 编排层给全量工具表、要收起的打 `defer: true`。只有 `allowDefer`（流式对话那条路——它的调用方有装载循环）、
   * 直连官方接口（{@link isDirect}）、模型收 `defer_loading`（lanes.supportsToolDefer）三样都成立时才收起：
   * 打了标的换成 `defer_loading: true`、加常驻的 `load_tools`，历史里指向这次没收起的工具的 tool_reference 换成一句话。
   * 其余一律剥标、发全量，历史里 `load_tools` 那一对丢掉——和没有这件事时同一份请求。
   * 被点名的那件（`toolChoice.tool`，以及调用方整轮带着的 `forcedTool`）不收。
   *
   * @returns {{ messages: object[], tools: object[], deferred: string[] }} tools 已是 Anthropic 形状、不带标记
   */
  _prepareTools(messages, options = {}, lane = this._lane(options), { allowDefer = false } = {}) {
    const raw = Array.isArray(options.tools) ? options.tools : [];
    const converted = raw.map(t => this._convertTool(t));
    const marked = new Set(raw.filter(isDeferMarked).map(toolNameOf));
    if (allowDefer && marked.size && this.isDirect() && supportsToolDefer(lane.model)) {
      const tc = options.toolChoice;
      const plan = deferToolList(converted, marked, { keep: [tc?.tool, tc?.name, options.forcedTool] });
      if (plan.deferred.length) {
        return {
          messages: sanitizeToolReferences(messages, { deferred: new Set(plan.deferred), available: new Set(plan.tools.map(toolNameOf)) }),
          tools: plan.tools,
          deferred: plan.deferred,
        };
      }
    }
    const tools = converted.filter(t => toolNameOf(t) !== LOAD_TOOLS);
    return { messages: withoutToolDefer(messages, new Set(tools.map(toolNameOf))), tools, deferred: [] };
  }

  /**
   * 深档那一代模型的请求体附加项：effort、思考块绑定、服务端拒答兜底。
   * 对不支持的模型什么都不加（Haiku 4.5 不收 effort；Sonnet 5 不需要绑定声明）。
   */
  _applyLaneParams(params, lane) {
    if (lane.effort && supportsEffort(lane.model)) {
      params.output_config = { ...(params.output_config || {}), effort: lane.effort };
    }
    if (hasPreservedThinking(lane.model)) {
      // 思考一直开着（这一代关不掉）；不写 display 会拿到空的 thinking 文本，
      // 与 chatStream 里那条 Sonnet 5 的教训同源。Sonnet 5.6 例外：没要思考就不给看（lanes.thinkingDisplay）。
      params.thinking = {
        ...(params.thinking || { type: 'adaptive', display: thinkingDisplay(lane.model) }),
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      };
    }
    if (wantsServerFallback(lane.model)) params.fallbacks = 'default';
    // 省流档的上下文清理（lanes.economyContextManagement；env 打开才有）：只对带工具的请求
    const cm = economyContextManagement(lane.lane, { hasTools: Array.isArray(params.tools) && params.tools.length > 0 });
    if (cm) params.context_management = cm;
  }

  /**
   * 调用方明说不想（`options.thinking === false`）、而模型不写 thinking 就会自己想的，显式关掉
   *（Haiku 5.5，见 lanes.thinkingOffParam）。没给 thinking（undefined）的调用照旧不写。
   */
  _applyThinkingOff(params, options, lane) {
    if (options.thinking !== false || params.thinking) return;
    const off = thinkingOffParam(lane.model, lane.effort);
    if (off) params.thinking = off;
  }

  /**
   * 一次非流式调用的请求体（chat 与 Batch 共用同一份，免得两条路慢慢长歪）。
   * @returns {{ params: object, model: string }}
   */
  _buildChatParams(messages, options = {}) {
      const lane = this._lane(options);
      // 非流式（含 Batch）不收起：调用方没有装载循环。标记剥掉、历史里 load_tools 那一对丢掉
      const prepared = this._prepareTools(messages, options, lane);
      const { systemMessage, systemBlocks, userMessages } = this._splitMessages(prepared.messages, lane.lane);

      const model = lane.model;
      const params = {
        model,
        max_tokens: lane.maxTokens,
        // 采样参数只发给还收它的模型（见 NO_SAMPLING）。
        ...(acceptsSampling(model) ? { temperature: options.temperature ?? 0.7 } : {}),
        messages: userMessages,
      };

      if (systemBlocks.length) {
        params.system = systemBlocks;
      } else if (systemMessage) {
        params.system = systemMessage;
      }

      if (prepared.tools.length > 0) {
        params.tools = prepared.tools;
      }

      if (options.json) {
        // system 可能是 block 数组（缓存断点）：追加成新块而不是字符串拼接。
        const jsonRule = 'You must respond with valid JSON only.';
        if (Array.isArray(params.system)) params.system.push({ type: 'text', text: jsonRule });
        else params.system = `${params.system || ''}\n\n${jsonRule}`;
      }
      // 结构化输出（output_config.format）：只有声明支持的车道会收到（claude_fast，ASSESSMENT §9 E5）；
      // 对话主模型那条路从不传，行为不变。与 effort 同在 output_config 下，_applyLaneParams 会合并进来。
      if (options.outputFormat) {
        params.output_config = { ...(params.output_config || {}), format: options.outputFormat };
      }

      this._applyThinkingOff(params, options, lane);
      this._applyLaneParams(params, lane);
      // 开了 thinking（深档那一代总是开着）就不能带 temperature≠1，与 chatStream 同一条约束。
      if (params.thinking) delete params.temperature;
      return { params, model };
  }

  /** 一次非流式回复 → chat 的出参形状（chat 与 Batch 的结果共用）。 */
  _parseChatResponse(response, model) {
      const textBlocks = response.content.filter(b => b.type === 'text');
      const toolBlocks = response.content.filter(b => b.type === 'tool_use');
      if (response.stop_reason === 'refusal') {
        console.warn(`[AnthropicProvider] refusal (${response.stop_details?.category || 'unknown'}) model=${response.model || model}`);
      }

      return {
        content: textBlocks.map(b => b.text).join(''),
        toolCalls: toolBlocks.map(b => ({
          id: b.id,
          name: b.name,
          arguments: b.input,
        })),
        stopReason: response.stop_reason,
        ...(response.stop_details ? { stopDetails: response.stop_details } : {}),
        usage: response.usage,
      };
  }

  /**
   * Standard chat completion (non-streaming)
   */
  async chat(messages, options = {}) {
    try {
      const { params, model } = this._buildChatParams(messages, options);
      // Per-request timeout (overrides the client default) so callers like the
      // goal planner can fail fast to a fallback instead of hanging the stream.
      const response = await this.client.messages.create(params, this._requestOpts(params, options));
      return this._parseChatResponse(response, model);
    } catch (error) {
      console.error('[AnthropicProvider] chat error:', error);
      throw error;
    }
  }

  // ── Batch（Message Batches：半价，多数一小时内回来，最长 24 小时）──────────────
  // 只给没人等着的活用（Gedo 分身世界连夜走的那一步）；请求体与 chat 同一份。

  supportsBatch() {
    return !!this.client?.messages?.batches;
  }

  /**
   * 交一批。每条带调用方给的 custom_id。
   * @param {Array<{ custom_id: string, messages: object[], options?: object }>} requests
   * @returns {Promise<{ batch_id: string, models: Record<string, string> }>}
   */
  async submitBatch(requests) {
    const built = requests.map((r) => ({ custom_id: r.custom_id, ...this._buildChatParams(r.messages, r.options || {}) }));
    // 服务端降级（过载时换模型）是给有人等着的实时调用的；批里排队本身就消化过载，不带
    for (const b of built) delete b.params.fallbacks;
    // beta 头是整批一份：任一条要的都带上
    const betas = new Set();
    for (const b of built) {
      const h = this._requestOpts(b.params, {}).headers?.['anthropic-beta'];
      if (h) h.split(',').forEach((x) => betas.add(x));
    }
    const batch = await this.client.messages.batches.create(
      { requests: built.map((b) => ({ custom_id: b.custom_id, params: b.params })) },
      betas.size ? { headers: { 'anthropic-beta': [...betas].join(',') } } : {},
    );
    return { batch_id: batch.id, models: Object.fromEntries(built.map((b) => [b.custom_id, b.model])) };
  }

  /** @returns {Promise<{ status: 'in_progress'|'canceling'|'ended' }>} */
  async batchStatus(batchId) {
    const b = await this.client.messages.batches.retrieve(batchId);
    return { status: b.processing_status };
  }

  /**
   * 一批结束后按 custom_id 取那一条（结果是 JSONL 流，逐条找）。
   * @returns {Promise<{ ok: true, res: object } | { ok: false, error: string }>}
   */
  async batchResult(batchId, customId) {
    for await (const r of await this.client.messages.batches.results(batchId)) {
      if (r.custom_id !== customId) continue;
      if (r.result?.type === 'succeeded') return { ok: true, res: this._parseChatResponse(r.result.message, r.result.message?.model) };
      return { ok: false, error: r.result?.type || 'errored' };
    }
    return { ok: false, error: 'missing' };
  }

  /**
   * Streaming chat completion via SSE
   * Returns an async generator that yields chunks
   */
  async *chatStream(messages, options = {}) {
    const lane = this._lane(options);
    // 工具表二段式：这条路收起（见 _prepareTools）。真收起了，system 里带 deferIndex 的块（收起工具的索引）才渲染
    const prepared = this._prepareTools(messages, options, lane, { allowDefer: true });
    const { systemMessage, systemBlocks, userMessages, turnIndex } = this._splitMessages(prepared.messages, lane.lane, { deferIndex: prepared.deferred.length > 0 });
    // 本次调用的用量：Anthropic 分两回吐（message_start 带输入与缓存分项，
    // message_delta 带最终输出），按字段取大合并，流末一次性上报（见下方 message_stop）。
    let callUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const usageModel = lane.model;
    /**
     * 用户中止（点「停止生成」/ 客户端拆连接）的收尾：**先把已攒的用量报出去**
     * 再吐 aborted。
     *
     * 为什么必须显式做：正常流的用量只在 `message_stop` 前上报一次，而 abort
     * 永远走不到 message_stop —— 于是中止那一轮一个 usage 块都不会发出，
     * 记账侧退回字符数兜底，再被消耗计费的 0 点守卫整条吞掉：**用户已经烧掉的
     * token（含 thinking）白送**。中止前产生的 token 是真实成本，照记。
     */
    const abortWithUsage = function* () {
      if (callUsage.inputTokens || callUsage.outputTokens || callUsage.cacheReadTokens || callUsage.cacheWriteTokens) {
        yield { type: 'usage', usage: callUsage, model: usageModel, provider: 'anthropic', normalized: true };
      }
      yield { type: 'aborted' };
    };

    const streamModel = lane.model;
    const params = {
      model: streamModel,
      max_tokens: lane.maxTokens,
      ...(acceptsSampling(streamModel) ? { temperature: options.temperature ?? 0.7 } : {}),
      messages: userMessages,
      stream: true,
    };

    // 带缓存断点时必须用 block 数组形式；否则退回纯字符串（与从前一致）。
    if (systemBlocks.length) {
      params.system = systemBlocks;
    } else if (systemMessage) {
      params.system = systemMessage;
    }

    if (prepared.tools.length > 0) {
      params.tools = prepared.tools;
      // Normalized tool_choice: 'any' forces *some* tool, { tool: name } forces
      // a specific one. Used as a deterministic backstop (e.g. goal decompose).
      if (options.toolChoice === 'any') params.tool_choice = { type: 'any' };
      // 'none'：带着工具表但这一轮不许调（回合工具次数用完后的收尾那一轮）。不算强制，不与 thinking 冲突。
      else if (options.toolChoice === 'none') params.tool_choice = { type: 'none' };
      else if (options.toolChoice?.tool) params.tool_choice = { type: 'tool', name: options.toolChoice.tool };
      else if (options.toolChoice && typeof options.toolChoice === 'object') params.tool_choice = options.toolChoice;
    }
    // 强制 tool_choice 的判定两处共用：thinking（与它不兼容）与对话层缓存断点（读不回来）。
    let forcedToolChoice = !!params.tool_choice
      && (params.tool_choice.type === 'any' || params.tool_choice.type === 'tool');
    // **Opus / Sonnet 5.5、5.6 与 Fable / Mythos 不收强制 tool_choice**（any / tool 一律 400，count_tokens 与
    // Batches 也是）。软化成 auto，并把「本来想强制什么」回报给调用方——调用方（主链路）
    // 在提示里点名工具、这一轮没调到就再催一轮（CHAT_ACK_DELIVER §5.3 第 2 条）。
    // 软化之后这一轮与下一轮同为 auto + thinking，messages 层断点也就读得回来，
    // 所以下面两处「强制轮不做」的判定按软化后的状态走。
    let softenedToolChoice = null;
    if (forcedToolChoice && !supportsForcedToolChoice(streamModel)) {
      softenedToolChoice = params.tool_choice.type === 'tool' ? { tool: params.tool_choice.name } : 'any';
      params.tool_choice = { type: 'auto' };
      forcedToolChoice = false;
    }

    // ── 对话层缓存断点（options.cacheConversation，主链路工具循环传）─────────────
    // 见文件尾 withConversationBreakpoint。**强制 tool_choice 的那一轮不打**：下一轮换回
    // auto（且会开 thinking），tool_choice / thinking 一变 messages 层缓存就作废，这一轮
    // 写进去的注定读不回来，打了只是白付 0.25× 的写入溢价。
    if (options.cacheConversation && !forcedToolChoice) {
      // 历史末尾（本轮上下文之前那条消息）挂一个与稳定前缀同 TTL 的断点：下一回合的历史以它为
      // 前缀，读回后只写新增的那一问一答。没有本轮上下文（旧布局 / 其它调用方）就没有这个点。
      if (turnIndex > 0) params.messages = withBreakpointAt(params.messages, turnIndex - 1, prefixCacheControl(lane.lane));
      params.messages = withConversationBreakpoint(params.messages);
    }

    // ── 深度思考 Auto 模式（options.thinking，默认关）─────────────────────────
    // Sonnet 4.6 起用 `thinking: { type: 'adaptive' }`：模型**自行决定**何时思考、
    // 思考多深 —— 这天然就是「Auto」档，无需自研判断器，也无需 beta header。
    // （不要用已废弃的 budget_tokens。）流式事件里 thinking 以 content_block_start
    // (type=thinking) + content_block_delta (thinking_delta) 先于 text 块流出，
    // Sonnet 4.6 默认 display=summarized，流出的是可读摘要。
    // 其它 provider（openai/bailian/gedo）不读这个 option，静默忽略。
    //
    // 例外：**强制 tool_choice（any / 指定工具）与 thinking 不兼容**（API 会 400，
    // 整轮对话失败）。主链路只在第 0 轮对「拆解意图 / 模式芯片」强制工具，这类
    // 轮次本来也不需要思考 —— 静默跳过，后续自由轮照常开启。
    if (options.thinking) {
      if (!forcedToolChoice) {
        // `display: 'summarized'` 必须显式写（2026-09-12 升 Sonnet 5 时量出来的）：
        // 4.6 的默认是 summarized，5 的默认变成了 **omitted** —— thinking 块照样来、
        // 照样计费，但 `thinking_delta` 里是空串。表现就是「深度思考」那一栏从此
        // 恒空，而不是报错。同一道海盗分金题实测：4.6 默认 2686 字摘要，5 默认 0 字，
        // 5 加上这行回到 101 字（5 的摘要本就更短，这是模型行为不是被截断）。
        params.thinking = { type: 'adaptive', display: 'summarized' };
        // **开思考时 temperature 只能是 1**（API 硬约束）。上面那行默认写的是 0.7，
        // 两者一起发过去 → 400 `temperature may only be set to 1 when thinking is
        // enabled`，整轮在 Anthropic 上失败、静默 fallback 到 openai。
        //
        // 这个组合从 adaptive thinking 默认开启那天起就一直在踩，但**没人看得见**：
        // router 的 fallback 把它兜住了，用户只感觉「慢」（白烧一次往返）外加
        // 那一轮其实是另一家模型答的。2026-09-05 走查看后端日志才抓到
        // （一次交办轮 9 次 400 / 3 次 fallback）。
        //
        // 这里**删掉**而不是设成 1：默认值就是 1，不写才不会再有第二个值来源。
        // 2026-09-12 起主模型是 Sonnet 5，它根本不收 temperature（见 NO_SAMPLING），
        // 这行在主链路上已是空操作；留着是为了老模型（Sonnet 4.6 / Haiku）那条路。
        delete params.temperature;
      }
    }
    this._applyThinkingOff(params, options, lane);
    // 档位附加项（effort / 思考块绑定 / 服务端拒答兜底）。绑定声明会把 thinking 补成 adaptive：
    // 这一代模型思考本就关不掉，显式写上只是为了拿到可读摘要与绑定行为。
    this._applyLaneParams(params, lane);
    if (params.thinking) delete params.temperature;

    if (softenedToolChoice) yield { type: 'tool_choice_softened', requested: softenedToolChoice, model: streamModel };

    try {
      const stream = this.client.messages.stream(params, this._requestOpts(params, options));
      // 上游中途报错（SSE `event: error`，如 overloaded）：SDK 的异步迭代器只把错交给**那一刻正在等的读者**；消费方在两块之间
      // 慢一点（多几层生成器就会），错就丢了、迭代器按正常结束收——半句被当成一轮答完、照发 done（11-16 runtime 车道查到）。
      // 所以自己挂 'error' 记下来，循环正常收口后再看一眼。
      let streamError = null;
      // 守一下：旧树十几份测试把 client.messages.stream 换成直接回 async generator 的替身，它没有 .on——没有就与修之前一样
      if (typeof stream?.on === 'function') stream.on('error', (e) => { streamError = e; });

      let currentToolCall = null;
      let toolCallJsonStr = '';
      // 「上游还活着」的心跳。工具参数在流的那段时间，调用方**什么都看不见**——`tool_call` 要等整块
      // 收口才吐，而一张大卡片的参数能写十几秒。没有这一声，调用方分不清「模型正在写一张大卡片」
      // 与「这条请求根本没动静」（后者真发生过：请求排在另一条长流后面，96 秒没有一个字节）。
      // 限到约每 0.4 秒一次：它只是个信号，不该比正文还吵。
      let lastBeat = 0;
      const beat = function* () {
        const now = Date.now();
        if (now - lastBeat > 400) { lastBeat = now; yield { type: 'activity' }; }
      };
      // 正在流出的 thinking 块。除增量文本（yield {type:'thinking'}，供 UI 展示）
      // 外，还要**原样攒出完整块**（含 signature / redacted data）：带工具续轮时
      // assistant turn 里的 thinking 块必须一字不改地随消息历史回传（同模型），
      // 丢弃会破坏 tool_use 续轮 —— 所以块收尾时以 {type:'thinking_block'} 整块
      // 交给调用方（conversation.service 重建 assistant 消息时携带）。
      let currentThinking = null;

      for await (const event of stream) {
        if (event.type === 'content_block_start') {
          yield* beat();
          if (event.content_block.type === 'text') {
            // Text block starting
          } else if (event.content_block.type === 'tool_use') {
            currentToolCall = {
              id: event.content_block.id,
              name: event.content_block.name,
              arguments: {},
            };
            toolCallJsonStr = '';
          } else if (event.content_block.type === 'thinking') {
            currentThinking = { type: 'thinking', thinking: '', signature: '' };
          } else if (event.content_block.type === 'redacted_thinking') {
            // 加密思考块：无可读文本，但续轮同样必须原样回传。
            currentThinking = { type: 'redacted_thinking', data: event.content_block.data || '' };
          }
        } else if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta') {
            yield { type: 'text', text: event.delta.text };
          } else if (event.delta.type === 'input_json_delta') {
            toolCallJsonStr += event.delta.partial_json;
            yield* beat();
          } else if (event.delta.type === 'thinking_delta') {
            if (currentThinking && currentThinking.type === 'thinking') {
              currentThinking.thinking += event.delta.thinking || '';
            }
            if (event.delta.thinking) yield { type: 'thinking', text: event.delta.thinking };
          } else if (event.delta.type === 'signature_delta') {
            if (currentThinking && currentThinking.type === 'thinking') {
              currentThinking.signature += event.delta.signature || '';
            }
          }
        } else if (event.type === 'content_block_stop') {
          if (currentToolCall) {
            try {
              currentToolCall.arguments = JSON.parse(toolCallJsonStr);
            } catch {
              currentToolCall.arguments = {};
            }
            yield { type: 'tool_call', toolCall: currentToolCall };
            currentToolCall = null;
            toolCallJsonStr = '';
          } else if (currentThinking) {
            yield { type: 'thinking_block', block: currentThinking };
            currentThinking = null;
          }
        } else if (event.type === 'message_start') {
          yield* beat();   // 请求被上游接下了（首字之前）：这条连接是通的
          // 缓存命中只能从这里读：cache_read_input_tokens 长期为 0 就说明前缀被
          // 某个每轮变化的字节打断了（且不会报错）。GEDO_LOG_CACHE=1 打开逐轮日志。
          const u = event.message?.usage;
          if (u) {
            if (process.env.GEDO_LOG_CACHE === '1') {
              console.log(`[cache] read=${u.cache_read_input_tokens ?? 0} write=${u.cache_creation_input_tokens ?? 0} uncached=${u.input_tokens ?? 0}`);
            }
            callUsage = mergeWithinCall(callUsage, normalizeUsage(u));
          }
        } else if (event.type === 'message_stop') {
          // 用量在 done 之前上报：消费方（conversation.service 的跨轮累加器）
          // 以 done 作为本轮结束标志，晚于它发出去的东西会被丢掉。
          yield { type: 'usage', usage: callUsage, model: usageModel, provider: 'anthropic', normalized: true };
          yield { type: 'done' };
        } else if (event.type === 'message_delta') {
          if (event.usage) {
            callUsage = mergeWithinCall(callUsage, normalizeUsage(event.usage));
          }
          // 这一次是**怎么停下来的**。要紧的是 `max_tokens`：撞上限时，正在流的那个 tool_use 块
          // 不会收口，上面的 `content_block_stop` 就永远不来 —— 调用方收不到 `tool_call`，看起来
          // 跟「模型没想调工具」一模一样，于是一张卡就这么**静悄悄地没了**（通话那边真踩过：
          // 说完「我给你规划一份计划」之后再无下文）。把停止原因说出来，调用方才有得救。
          if (event.delta?.stop_reason) {
            // `refusal`（安全分类器拒答）是 HTTP 200 而不是错误：正文可能一个字都没有。
            // 类别（cyber / bio / reasoning_extraction …）随 stop_details 一起带出去，调用方决定怎么对用户说。
            const details = event.delta.stop_details || null;
            if (event.delta.stop_reason === 'refusal') {
              console.warn(`[AnthropicProvider] refusal (${details?.category || 'unknown'}) model=${streamModel}`);
            }
            yield { type: 'stop', reason: event.delta.stop_reason, ...(details ? { details } : {}) };
          }
        }
      }
      // The SDK's stream can end this loop without throwing when aborted via
      // `signal` — check explicitly rather than relying on the catch below.
      if (options.signal?.aborted) { yield* abortWithUsage(); return; }
      if (streamError) throw streamError;   // 交给下面同一条 catch：用户停止照旧收 aborted，其余吐 { type: 'error' }
    } catch (error) {
      if (error?.name === 'APIUserAbortError' || options.signal?.aborted) {
        yield* abortWithUsage();
        return;
      }
      console.error('[AnthropicProvider] chatStream error:', error);
      yield { type: 'error', error: error.message };
    }
  }

  /**
   * Continue a conversation after tool results
   */
  async chatWithToolResults(messages, toolResults, options = {}) {
    const lane = this._lane(options);
    // 非流式不收起（见 _prepareTools）
    const prepared = this._prepareTools(messages, options, lane);
    const { systemMessage, userMessages } = this._splitMessages(prepared.messages);
    const available = new Set(prepared.tools.map(toolNameOf));

    const toolResultContent = toolResults.map(tr => ({
      type: 'tool_result',
      tool_use_id: tr.id,
      content: toolResultPayload(tr.result, { available }),
    }));

    userMessages.push({ role: 'user', content: toolResultContent });
    const followUpModel = lane.model;
    const params = {
      model: followUpModel,
      max_tokens: lane.maxTokens,
      ...(acceptsSampling(followUpModel) ? { temperature: options.temperature ?? 0.7 } : {}),
      messages: userMessages,
    };

    if (systemMessage) {
      params.system = systemMessage;
    }

    if (prepared.tools.length > 0) {
      params.tools = prepared.tools;
    }
    this._applyThinkingOff(params, options, lane);
    this._applyLaneParams(params, lane);
    if (params.thinking) delete params.temperature;

    const response = await this.client.messages.create(params, this._requestOpts(params, options));

    const textBlocks = response.content.filter(b => b.type === 'text');
    const toolBlocks = response.content.filter(b => b.type === 'tool_use');

    return {
      content: textBlocks.map(b => b.text).join(''),
      toolCalls: toolBlocks.map(b => ({
        id: b.id,
        name: b.name,
        arguments: b.input,
      })),
      stopReason: response.stop_reason,
      usage: response.usage,
    };
  }

  /**
   * Streaming chat with tool results
   *
   * options.thinking 经由 chatStream 透传生效。注意：开启 thinking 时，调用方
   * 传入的 messages 里 assistant turn 若含 thinking 块（block 数组形式的
   * content），_splitMessages 会原样透传 —— 携带责任在调用方（主链路
   * conversation.service 的工具循环已按协议携带；见 streamChatResponse）。
   */
  async *chatStreamWithToolResults(messages, toolResults, options = {}) {
    const { systemMessage, userMessages } = this._splitMessages(messages);

    // load_tools 的结果（tool_reference 块数组）原样交下去；收不收起、要不要丢那一对由 chatStream 的 _prepareTools 定
    const toolResultContent = toolResults.map(tr => ({
      type: 'tool_result',
      tool_use_id: tr.id,
      content: toolResultPayload(tr.result, { passReferences: true }),
    }));

    userMessages.push({ role: 'user', content: toolResultContent });

    const newMessages = [...messages.filter(m => m.role !== 'system'), { role: 'user', content: toolResultContent }];
    yield* this.chatStream([
      ...(systemMessage ? [{ role: 'system', content: systemMessage }] : []),
      ...userMessages,
    ], options);
  }

  /**
   * Split messages into system + user/assistant messages
   * (Anthropic uses separate system parameter)
   */
  _splitMessages(messages, lane = 'standard', { deferIndex = false } = {}) {
    let systemMessage = '';
    // 分块 system（prompt cache）：调用方在 system 消息上挂 _blocks 时，这里把它
    // 渲染成 Anthropic 的 text block 数组，并在标了 cache 的块上打缓存断点。
    // 渲染顺序是 tools → system → messages，所以断点打在第一块末尾 =
    // 工具定义 + 稳定提示一起进缓存。没有 _blocks 时行为与从前完全一致。
    // 带 deferIndex 的块（收起工具的索引，./tool-defer.mjs）只在这次真收起时渲染。
    const systemBlocks = [];
    const userMessages = [];
    let turnIndex = -1;

    for (const msg of messages) {
      if (msg.role === 'system') {
        if (Array.isArray(msg._blocks) && msg._blocks.length) {
          for (const b of msg._blocks) {
            if (!b?.text) continue;
            if (b.deferIndex && !deferIndex) continue;
            systemBlocks.push({
              type: 'text',
              text: b.text,
              ...(b.cache ? { cache_control: prefixCacheControl(lane) } : {}),
            });
          }
        } else if (msg.content) {
          systemBlocks.push({ type: 'text', text: String(msg.content) });
        }
        systemMessage += (systemMessage ? '\n\n' : '') + msg.content;
      } else {
        // 本轮上下文（跨回合缓存：conversation.service 挂在本轮用户消息上）渲染成这条消息的
        // 第一个 text 块。它每轮都变，放在历史之后，前面的历史前缀才稳定得住。
        const turnContext = typeof msg._turnContext === 'string' ? msg._turnContext : '';
        if (turnContext) turnIndex = userMessages.length;
        userMessages.push({
          role: msg.role,
          content: turnContext
            ? [{ type: 'text', text: turnContext }, ...asBlocks(normalizeContent(msg.content))]
            : normalizeContent(msg.content),
        });
      }
    }

    return { systemMessage, systemBlocks, userMessages, turnIndex };
  }

  /**
   * Convert OpenAI-style tool definition to Anthropic format
   */
  _convertTool(tool) {
    if (tool.input_schema) {
      // Already in Anthropic format；收起标记（defer）是内部字段，出站前剥掉（收不收由 _prepareTools 另行决定）
      return stripDeferMark(tool);
    }

    return {
      name: tool.name || tool.function?.name,
      description: tool.description || tool.function?.description,
      input_schema: tool.parameters || tool.function?.parameters || {
        type: 'object',
        properties: {},
      },
    };
  }
}

export default AnthropicProvider;

/**
 * 一份工具结果 → tool_result 的 content。字符串原样，别的 JSON 串起来（从前就是这样）；
 * `load_tools` 的结果（tool_reference 块数组，./tool-defer.mjs）不能串：passReferences 时原样交下去，否则换成一句话。
 */
function toolResultPayload(result, { passReferences = false, available = new Set() } = {}) {
  if (typeof result === 'string') return result;
  if (isToolReferenceContent(result)) return passReferences ? result : toolReferencesAsText(result, available);
  return JSON.stringify(result);
}

/**
 * content 里的图片块统一成 Anthropic 形状。
 * 调用方（含来源导入的 OCR）可能递 OpenAI 的 `image_url`，那在这个端点上是 400；
 * 非图片块（text / tool_use / tool_result）原样穿过，字符串 content 零开销直返。
 */
function normalizeContent(content) {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const out = content.map(block => {
    if (block?.type !== 'image_url') return block;
    const converted = toAnthropicImage(block);
    if (!converted) return block;
    changed = true;
    return converted;
  });
  return changed ? out : content;
}

/**
 * 稳定前缀（工具定义 + system 稳定块）的缓存断点，**默认 1 小时 TTL**。
 *
 * 稳定块只随语言、智伴性格、自建技能、已连外部服务变，绝大多数用户逐字节相同、跨用户共用一条
 * 缓存。5 分钟档下两次对话一隔得久就整段重写：本地账本 9 月的单次调用回合 12 次里有
 * 8 次在重写这 1.1–1.5 万 token（写入 1.25×，命中只要 0.1×），而用户量不大时同一语言
 * 很难每 5 分钟就来一轮。1 小时档写入是 2×，但把「冷启动重写」压到每小时最多一次。
 *
 * 排序约束：1 小时断点必须排在 5 分钟断点之前 —— system 永远在 messages 之前，满足。
 * 流量足够密、或按量核算后发现不划算时，`ANTHROPIC_PREFIX_CACHE_TTL=5m` 退回 5 分钟档。
 *
 * **深档缺省 5 分钟**（`ANTHROPIC_DEEP_PREFIX_CACHE_TTL=1h` 可改）：工作单是一次性回合，
 * 1 小时写（Opus 5.5 是 $8/M）每张单先付一笔，而 5 分钟在 16 轮工具往返里每轮都续得上。
 * 缓存按模型分命名空间，深档与标准档各写各的，互不影响。
 */
export function prefixCacheControl(lane = 'standard') {
  if (lane === 'deep') {
    return process.env.ANTHROPIC_DEEP_PREFIX_CACHE_TTL === '1h'
      ? { type: 'ephemeral', ttl: '1h' }
      : { type: 'ephemeral' };
  }
  return process.env.ANTHROPIC_PREFIX_CACHE_TTL === '5m'
    ? { type: 'ephemeral' }
    : { type: 'ephemeral', ttl: '1h' };
}

/** 能挂 cache_control 的内容块（thinking / redacted_thinking 不能挂；空 text 块 API 本身就拒）。 */
const CACHEABLE_BLOCK_TYPES = new Set(['text', 'image', 'document', 'tool_use', 'tool_result']);

function isCacheableBlock(block) {
  if (!block || !CACHEABLE_BLOCK_TYPES.has(block.type)) return false;
  return block.type !== 'text' || !!block.text;
}

/**
 * 在最后一条消息的最后一个可缓存块上打一个 5 分钟断点（对话层缓存）。
 *
 * 为什么要有：原先只有稳定前缀一个断点，易变块 + 历史 + 本回合已有的工具往返**每一轮
 * 都原价重发** —— 本地账本里一个 10 次调用的交办回合有 20.8 万 token 未缓存。断点打在
 * 末尾、随轮次前移后，下一轮只需按 0.1× 读回上一轮的整段前缀，按 1.25× 写入新增的
 * 那一截。代价：没有下一轮的回合为这一截多付 0.25×（易变块 + 历史，通常几千 token）。
 *
 * **不改调用方的对象**：conversation.service 跨轮复用同一个 messages 数组，原地挂
 * cache_control 会让旧断点一轮轮累积，超过 4 个直接 400。所以只复制最后一条消息和被标
 * 的那个块；字符串 content 转成单个 text 块再标（与字符串形式渲染等价）。
 *
 * @param {Array<{role: string, content: string|object[]}>} messages 已拆掉 system 的消息
 * @returns {Array} 新数组；找不到可标的块时原样返回
 */
export function withConversationBreakpoint(messages) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  return withBreakpointAt(messages, messages.length - 1, { type: 'ephemeral' });
}

/**
 * 在第 index 条消息的最后一个可缓存块上挂 cacheControl，返回新数组（同样不改调用方的对象）。
 * 字符串 content 转成单个 text 块再标；index 越界或找不到可标的块时原样返回。
 */
export function withBreakpointAt(messages, index, cacheControl) {
  const msg = Array.isArray(messages) ? messages[index] : null;
  if (!msg) return messages;
  let content;
  if (typeof msg.content === 'string') {
    if (!msg.content) return messages;
    content = [{ type: 'text', text: msg.content, cache_control: cacheControl }];
  } else if (Array.isArray(msg.content)) {
    let i = msg.content.length - 1;
    while (i >= 0 && !isCacheableBlock(msg.content[i])) i -= 1;
    if (i < 0) return messages;
    content = msg.content.slice();
    content[i] = { ...content[i], cache_control: cacheControl };
  } else {
    return messages;
  }
  const out = messages.slice();
  out[index] = { ...msg, content };
  return out;
}

/** content → 块数组（字符串转成单个 text 块，空串不出块）。 */
function asBlocks(content) {
  if (Array.isArray(content)) return content;
  return typeof content === 'string' && content ? [{ type: 'text', text: content }] : [];
}
