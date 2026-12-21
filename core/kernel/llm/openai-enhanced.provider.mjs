// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Enhanced OpenAI Provider
 * 
 * Secondary LLM provider for GEDO V2:
 * - Chat completions with streaming
 * - Function calling (tool use)
 * - Embeddings (text-embedding-3-small)
 * - Backup for Claude when needed
 */

import OpenAI from 'openai';
import { LLMProvider } from './provider.mjs';
import { toOpenAIImage } from './image-blocks.mjs';
import { resolveProxyUrl, applyProxy } from './proxy.mjs';
import { resolveVisionFlag } from './vision-support.mjs';
import { runtimeRaw } from '../platform/runtime-config.mjs';
import { normalizeUsage } from './usage-accumulator.mjs';
import { applyModelQuirks, learnFromError } from './openai-model-quirks.mjs';
import { LOAD_TOOLS, toolNameOf, stripDeferMark, withoutToolDefer, isToolReferenceContent, toolReferencesAsText } from './tool-defer.mjs';

/** 模型怪癖的自愈重试上限。一个模型可能有多个怪癖，而 API 一次只报一个；
 *  `learnFromError` 只在学到**新**怪癖时才返回 true，所以这里不会空转。 */
const MAX_QUIRK_RETRIES = 3;

/** 嵌入请求的用量交给调用方（opts.onUsage）；回调出错不连累嵌入 */
function reportEmbedUsage(opts, response) {
  if (typeof opts?.onUsage !== 'function') return;
  try { opts.onUsage(response?.usage ?? null); } catch { /* 记账不连累嵌入 */ }
}

export class OpenAIEnhancedProvider extends LLMProvider {
  constructor(config = {}) {
    super(config);
    this.apiKey = config.apiKey || process.env.OPENAI_API_KEY;
    // 2026-09-12：兜底档从 gpt-4o（2024）换到 gpt-5.6-terra。terra 是 5.6 家族的均衡档
    // （$2/$12 per 1M，对比 gpt-4o 的 $2.5/$10：输入更便宜、输出贵两成，模型新两年）。
    // 没选 sol($5/$30) / gpt-6-astra($10/$50)：这条车道只在 Anthropic 失手时才跑，付旗舰价
    // 买不到相称的收益。5.6 家族的参数怪癖（max_completion_tokens + 固定 temperature）由
    // openai-model-quirks.mjs 垫平，名字表已含 /^gpt-5/。
    // 2026-10-02：换到 gpt-6-sol（GPT-6 的均衡档，$2/$10，比 terra 输出便宜）。没选 gpt-6.1-sol：
    // 它不收 reasoning_effort:'none'，而本 provider 走 Chat Completions，带工具必须 none。
    // 没给 config.model 就每次现读 OPENAI_MODEL（12-17 运营台开关页能改，运营台的值盖过 .env；见下面的 getter）。子类（cheap / gedo / bailian / twin）都传了 model，钉死
    this.model = config.model || null;
    // 流式 usage 上报开关（W-1）。默认开；OpenAI 兼容层的子类可关。
    this.streamUsage = config.streamUsage !== false;
    this.embedModel = config.embedModel || process.env.OPENAI_EMBED_MODEL || 'text-embedding-3-small';
    this.maxTokens = config.maxTokens || Number(process.env.OPENAI_MAX_TOKENS) || 4096;
    const baseURL = config.baseURL || process.env.OPENAI_BASE_URL || undefined;

    if (!this.apiKey) {
      console.warn('[OpenAIEnhancedProvider] No API key provided');
    }

    const clientOpts = {
      apiKey: this.apiKey,
      // 重试次数：默认 2 次，提升到 3 次以应对百炼等国内 API 的临时性连接波动
      maxRetries: 3,
      // 请求超时：默认 600 秒（10 分钟）过长，缩短到 120 秒以快速触发 fallback
      timeout: 120000,
    };
    if (baseURL) clientOpts.baseURL = baseURL;

    // Same proxy handling as Anthropic; auto-skipped when baseURL is a
    // localhost endpoint (e.g. Ollama's OpenAI-compatible API stays direct).
    applyProxy(clientOpts, {
      proxyUrl: resolveProxyUrl({ explicitEnvVar: 'OPENAI_PROXY', configProxyUrl: config.proxyUrl }),
      baseURL,
      label: 'OpenAIEnhancedProvider',
    });

    this.client = new OpenAI(clientOpts);
    // 视觉开关：显式 config > 环境变量 > 模型名。`visionEnv` 让复用本类的槽位
    // （cheap / gedo / bailian）各认各的变量，别互相盖 —— 同一个类，三条车道。
    this.vision = resolveVisionFlag(config.vision, config.visionEnv || 'OPENAI_VISION');
    // 端点要求每次都带的请求字段（非流式与流式都并进去，调用方的 extraParams 仍可覆盖）。
    // 目前只有 bailian 用：Qwen 混合思考模型缺省开思考，多轮还要回传 reasoning_content，所以每次都要 enable_thinking:false。
    this.requestDefaults = config.requestDefaults && typeof config.requestDefaults === 'object' ? { ...config.requestDefaults } : null;
  }

  get model() {
    return this._model || runtimeRaw('OPENAI_MODEL') || 'gpt-6-sol';
  }

  set model(v) {
    this._model = v || null;
  }

  describe() {
    return { provider: 'openai', model: this.model, embedModel: this.embedModel, vision: this.supportsVision() };
  }

  /**
   * Standard chat completion (non-streaming)
   */
  async chat(messages, options = {}) {
    try {
      const model = options.model || this.model;
      const tools = this._requestTools(options.tools);
      const params = {
        model,
        // 与流式同一套转换：非流式此前是**原样透传**，于是 Anthropic 方言的图片块
        // （以及 system 上给 prompt cache 用的 _blocks 这种内部字段）会直接发出去。
        // 走同一个函数，两条路径就不会再判出不同结果。
        messages: this._convertMessages(messages, new Set(tools.map(toolNameOf))),
        // token 上限与 temperature 由模型怪癖垫片决定：GPT-5 / o 系只认
        // max_completion_tokens，且只接受默认 temperature；gpt-5.6 带工具还得关推理（见 openai-model-quirks）。
        ...applyModelQuirks(model, options.maxTokens || this.maxTokens, options.temperature ?? 0.7, {
          tools: tools.length > 0,
          noThink: !!options.noThink && !options.keepThink,
        }),
        ...(this.requestDefaults || {}),
        // 端点特定参数直通（如 gedo 端点的 reasoning_effort，Ollama/vLLM 均识别）
        ...(options.extraParams || {}),
      };

      if (options.json) {
        params.response_format = { type: 'json_object' };
      }

      if (tools.length > 0) {
        params.tools = tools;
        params.tool_choice = options.toolChoice || 'auto';
      }

      // Per-request timeout (overrides client default) so callers can fail fast.
      const reqOpts = options.timeout ? { timeout: options.timeout } : undefined;
      const response = await this.client.chat.completions.create(params, reqOpts);
      const choice = response.choices[0];

      return {
        content: choice.message.content || '',
        toolCalls: (choice.message.tool_calls || []).map(tc => ({
          id: tc.id,
          name: tc.function.name,
          arguments: JSON.parse(tc.function.arguments || '{}'),
        })),
        stopReason: choice.finish_reason,
        usage: response.usage,
        // 对数概率原样带回；没请求就没有，别的调用方不受影响
        ...(choice.logprobs ? { logprobs: choice.logprobs } : {}),
        ...((response.prompt_logprobs || choice.prompt_logprobs) ? { promptLogprobs: response.prompt_logprobs || choice.prompt_logprobs } : {}),
      };
    } catch (error) {
      // 自愈：认出「max_tokens 不支持 / temperature 只能默认」这两种 400 就学下
      // 并**重试一次**。名字白名单总会腐烂，而这类故障不报警（路由 fallback 成功了，
      // 用户看不出差别，只有账单知道）—— 第一次付一次往返，之后这个模型就走对了。
      const tries = options._quirkRetry || 0;
      if (tries < MAX_QUIRK_RETRIES && learnFromError(options.model || this.model, error)) {
        return this.chat(messages, { ...options, _quirkRetry: tries + 1 });
      }
      console.error('[OpenAIEnhancedProvider] chat error:', error);
      throw error;
    }
  }

  /**
   * Streaming chat completion
   * Returns an async generator that yields chunks
   */
  async *chatStream(messages, options = {}) {
    const streamModel = options.model || this.model;
    const tools = this._requestTools(options.tools);
    const params = {
      model: streamModel,
      // 转换 Anthropic block 格式 → OpenAI 格式（tool_use/tool_result）
      // 不转换则第二轮（带工具结果）会 400
      messages: this._convertMessages(messages, new Set(tools.map(toolNameOf))),
      ...applyModelQuirks(streamModel, options.maxTokens || this.maxTokens, options.temperature ?? 0.7, {
        tools: tools.length > 0,
        noThink: !!options.noThink && !options.keepThink,
      }),
      stream: true,
      // 流式默认**不返回** usage —— 必须显式要。不开这个开关，计费就只能靠
      // 字符数估算（旧口径正是如此，输入侧少算一个数量级）。
      // `streamUsage=false` 是给 OpenAI 兼容层留的退路：本地 Ollama/vLLM 之类
      // 端点对未知参数的容忍度不一，而 gedo 车道是断供兜底，不值得为一份
      // 计价上恒为 0 的用量数据去冒断链的险（见 gedo.provider.mjs）。
      ...(this.streamUsage === false ? {} : { stream_options: { include_usage: true } }),
      ...(this.requestDefaults || {}),
    };

    if (tools.length > 0) {
      params.tools = tools;
      // Translate the normalized tool_choice into OpenAI's shape.
      const tc = options.toolChoice;
      params.tool_choice = tc === 'any' ? 'required'
        : tc?.tool ? { type: 'function', function: { name: tc.tool } }
        : (typeof tc === 'string' ? tc : 'auto');
    }

    try {
      // 流式请求：传入 signal 和 maxRetries，确保连接建立阶段的重试
      // （SDK 默认仅在连接建立阶段重试，流传输开始后不重试）
      const stream = await this.client.chat.completions.create(params, {
        signal: options.signal,
        // 流式请求的重试次数：覆盖 client 默认值，应对临时性连接中断
        maxRetries: 3,
      });

      const toolCalls = {};
      // usage 随 include_usage 附在**最后一个** chunk 上（choices 为空），
      // 排在 finish_reason 之后 —— 所以 done 必须推迟到循环外发，否则消费方
      // 以 done 为界，用量刚好被关在门外。
      let callUsage = null;
      let finished = false;

      for await (const chunk of stream) {
        if (chunk.usage) callUsage = normalizeUsage(chunk.usage);
        const delta = chunk.choices[0]?.delta;
        const finishReason = chunk.choices[0]?.finish_reason;

        if (delta?.content) {
          yield { type: 'text', text: delta.content };
        }

        if (delta?.tool_calls) {
          // 工具参数在流：报一声「上游还活着」（原因见 anthropic.provider 的同名注释）。
          const beatNow = Date.now();
          if (beatNow - (this._lastBeat || 0) > 400) { this._lastBeat = beatNow; yield { type: 'activity' }; }
          for (const tc of delta.tool_calls) {
            const index = tc.index;
            if (!toolCalls[index]) {
              toolCalls[index] = { id: tc.id, name: '', arguments: '' };
            }
            if (tc.id) toolCalls[index].id = tc.id;
            if (tc.function?.name) toolCalls[index].name += tc.function.name;
            if (tc.function?.arguments) toolCalls[index].arguments += tc.function.arguments;
          }
        }

        if (finishReason === 'tool_calls') {
          for (const tc of Object.values(toolCalls)) {
            try {
              tc.arguments = JSON.parse(tc.arguments);
            } catch {
              tc.arguments = {};
            }
            yield { type: 'tool_call', toolCall: tc };
          }
        }

        // 撞上限：与 Anthropic 那边同一个出口（见那里的注释——截断的工具调用会静悄悄消失）。
        if (finishReason === 'length') yield { type: 'stop', reason: 'max_tokens' };

        if (finishReason === 'stop') {
          finished = true;
        }
      }
      // Defensive, mirrors the Anthropic provider: don't assume this SDK
      // always throws on an aborted signal.
      if (options.signal?.aborted) { yield { type: 'aborted' }; return; }
      if (callUsage) {
        yield {
          type: 'usage', usage: callUsage, normalized: true,
          model: options.model || this.model, provider: 'openai',
        };
      }
      if (finished) yield { type: 'done' };
    } catch (error) {
      if (error?.name === 'APIUserAbortError' || options.signal?.aborted) {
        yield { type: 'aborted' };
        return;
      }
      // 同 chat()：认出模型怪癖就学下并重试一次。流式这里额外安全，
      // 因为 400 发生在连接建立阶段 —— 还没有任何 text/tool_call 上过线，
      // 重试不会重复输出。
      const tries = options._quirkRetry || 0;
      if (tries < MAX_QUIRK_RETRIES && learnFromError(streamModel, error)) {
        yield* this.chatStream(messages, { ...options, _quirkRetry: tries + 1 });
        return;
      }
      console.error('[OpenAIEnhancedProvider] chatStream error:', error);
      yield { type: 'error', error: error.message };
    }
  }

  /**
   * Continue a conversation after tool results
   */
  async chatWithToolResults(messages, toolResults, options = {}) {
    const messagesWithResults = [
      ...messages,
      ...toolResults.map(tr => ({
        role: 'tool',
        tool_call_id: tr.id,
        content: toolMessageContent(tr.result),
      })),
    ];

    return this.chat(messagesWithResults, options);
  }

  /**
   * Streaming with tool results
   */
  async *chatStreamWithToolResults(messages, toolResults, options = {}) {
    const messagesWithResults = [
      ...messages,
      ...toolResults.map(tr => ({
        role: 'tool',
        tool_call_id: tr.id,
        content: toolMessageContent(tr.result),
      })),
    ];

    yield* this.chatStream(messagesWithResults, options);
  }

  /**
   * Text embedding
   * opts.onUsage(usage)：请求成功后把供应商回的用量（{ prompt_tokens, total_tokens }）交给调用方记账（router 用，12-18）
   */
  async embed(text, opts = {}) {
    try {
      const response = await this.client.embeddings.create({
        model: this.embedModel,
        input: text,
      });
      reportEmbedUsage(opts, response);
      return response.data[0].embedding;
    } catch (error) {
      console.error('[OpenAIEnhancedProvider] embed error:', error);
      throw error;
    }
  }

  /**
   * Batch text embeddings
   */
  async embedBatch(texts, opts = {}) {
    try {
      const response = await this.client.embeddings.create({
        model: this.embedModel,
        input: texts,
      });
      reportEmbedUsage(opts, response);
      return response.data.map(d => d.embedding);
    } catch (error) {
      console.error('[OpenAIEnhancedProvider] embedBatch error:', error);
      throw error;
    }
  }

  /**
   * Convert Anthropic-style tool to OpenAI format
   */
  _convertTool(tool) {
    if (tool.type === 'function') {
      return stripDeferMark(tool); // Already in OpenAI format（收起标记是内部字段，剥掉）
    }

    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.input_schema || tool.parameters || {
          type: 'object',
          properties: {},
        },
      },
    };
  }

  /**
   * 这次请求的工具表（OpenAI 形状）。工具表二段式（./tool-defer.mjs）在这家永远不收起：`defer` 标记剥掉、全量发，
   * `load_tools`（只有 Anthropic 收起时才有意义）不发——它要是混在调用方给的表里，也在这里拿掉。
   * @returns {object[]}
   */
  _requestTools(tools) {
    if (!Array.isArray(tools) || !tools.length) return [];
    return tools.filter(t => toolNameOf(t) !== LOAD_TOOLS).map(t => this._convertTool(t));
  }

  /**
   * 将 Anthropic 格式的消息数组转换为 OpenAI 格式。
   * 核心差异：
   * - Anthropic assistant 消息用 content blocks（tool_use）表达工具调用；
   *   OpenAI 用 message.tool_calls 数组。
   * - Anthropic user 消息用 content blocks（tool_result）回传工具结果；
   *   OpenAI 用独立的 role:'tool' 消息 + tool_call_id。
   * - Anthropic system 是独立消息；OpenAI 也是，但 content 必须是字符串。
   * 不转换则 OpenAI SDK 返回 400（"tool_use" / "tool_result" 不是合法 content type）。
   * @author zhaoliang
   * @date 2026-08-06
   * @param {Array} messages  原始消息数组（可能含 Anthropic block 格式）
   * @param {Set<string>} [available] 这次请求里有的工具名（12-20 工具表二段式：历史里残留的 tool_reference 换成文字时用）
   * @returns {Array} OpenAI 格式的消息数组
   */
  _convertMessages(messages, available = new Set()) {
    // 工具表二段式（./tool-defer.mjs）：同一轮里前一次可能是 Claude 收起着跑的——历史里 load_tools 那一对调用和结果
    // 在这家没有意义（没有这件工具、tool_reference 也不认），整对丢掉；别处残留的 tool_reference 换成一句话
    messages = withoutToolDefer(messages, available);
    const result = [];
    for (const msg of messages) {
      // system 消息：确保 content 为字符串
      if (msg.role === 'system') {
        result.push({
          role: 'system',
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
        });
        continue;
      }

      // content 是字符串且无 tool_calls：直接透传（最常见路径，零开销）
      if (typeof msg.content === 'string' && !msg.tool_calls) {
        result.push({ role: msg.role, content: msg.content });
        continue;
      }

      // content 是数组：需要解析 block（Anthropic 格式）
      if (Array.isArray(msg.content)) {
        // assistant 消息：提取 text + tool_use → OpenAI tool_calls
        if (msg.role === 'assistant') {
          let text = '';
          const toolCalls = [];
          for (const block of msg.content) {
            if (block.type === 'text') {
              text += block.text;
            } else if (block.type === 'tool_use') {
              toolCalls.push({
                id: block.id,
                type: 'function',
                function: {
                  name: block.name,
                  arguments: JSON.stringify(block.input || {}),
                },
              });
            }
          }
          const converted = { role: 'assistant' };
          // content 为空时 OpenAI 要求传 null 而非空字符串
          converted.content = text || null;
          if (toolCalls.length) converted.tool_calls = toolCalls;
          result.push(converted);
          continue;
        }

        // user 消息含 tool_result block：拆成独立的 role:'tool' 消息
        if (msg.role === 'user') {
          let hasToolResult = false;
          const textParts = [];
          const imageParts = [];
          for (const block of msg.content) {
            if (block.type === 'tool_result') {
              hasToolResult = true;
              // OpenAI 要求每条 tool 结果是独立消息，tool_call_id 关联到对应的 assistant tool_call
              result.push({
                role: 'tool',
                tool_call_id: block.tool_use_id,
                content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
              });
            } else if (block.type === 'text') {
              textParts.push(block.text);
            } else if (block.type === 'image' || block.type === 'image_url') {
              // vision 图片：仓内规范形状是 Anthropic 的 `image`，在这条边界上
              // 转成 OpenAI 的 `image_url`（见 ./image-blocks.mjs）。转不出来
              // （source 缺字段）就整块丢掉——发半个图片块只会换来一个 400。
              const part = toOpenAIImage(block);
              if (part) imageParts.push(part);
            }
          }
          // 有图片时构造多模态 content（文本 + 图片）
          if (imageParts.length) {
            const multimodalContent = [];
            if (textParts.length) multimodalContent.push({ type: 'text', text: textParts.join('\n') });
            multimodalContent.push(...imageParts);
            result.push({ role: 'user', content: multimodalContent });
          } else if (textParts.length) {
            // 纯文本（无图片）
            result.push({ role: 'user', content: textParts.join('\n') });
          }
          // 纯 tool_result 消息（无文本、无图片）且无 tool_result block 时兜底
          if (!hasToolResult && !textParts.length && !imageParts.length) {
            result.push({ role: 'user', content: '' });
          }
          continue;
        }
      }

      // 兜底：其他情况直接透传
      result.push(msg);
    }
    return result;
  }
}

/** role:'tool' 那条的 content：字符串原样，load_tools 的块数组换成一句话（这家不认 tool_reference），其余 JSON 串起来。 */
function toolMessageContent(result) {
  if (typeof result === 'string') return result;
  if (isToolReferenceContent(result)) return toolReferencesAsText(result);
  return JSON.stringify(result);
}

export default OpenAIEnhancedProvider;
