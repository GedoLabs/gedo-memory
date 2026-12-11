// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @file 阿里百炼（DashScope）Provider
 * @author zhaoliang
 * @date 2026-07-30
 *
 * 对接阿里百炼平台的 OpenAI 兼容端点，
 * 支持 Qwen 等国产模型的 Chat 和 Embedding 调用。
 *
 * 百炼（DashScope）提供 OpenAI 兼容接口，因此本 Provider 继承
 * OpenAIEnhancedProvider，仅覆盖：
 *   - 默认 baseURL / model / embedModel / apiKey 取自百炼专用环境变量
 *   - 思考链（thinking）：每次请求带 enable_thinking:false 关掉（见下方「和百炼文档对过的几处」），
 *     输出统一剥离 <think>…</think> 标签（防止思考段吃掉 token 预算）
 *
 * 环境变量：
 *   BAILIAN_API_KEY     — 百炼 API Key（必填；要和 BAILIAN_BASE_URL 同一个地域、同一个业务空间）
 *   BAILIAN_MODEL       — 聊天模型名称（默认 qwen4-max）
 *   BAILIAN_BASE_URL    — OpenAI 兼容端点（默认新加坡共享域名 https://dashscope-intl.aliyuncs.com/compatible-mode/v1；
 *                          生产填业务空间专属域名 https://<业务空间>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1）
 *   BAILIAN_VISION_MODEL — 带图时改用的模型（缺省不换：qwen4-max 自己认图）
 *   BAILIAN_EMBED_MODEL — Embedding 模型（默认 text-embedding-v3）
 *   BAILIAN_MAX_TOKENS  — 最大生成 token 数（默认 4096）
 *
 * 11-24 起生产上只当区域兜底车道（router.mjs 的 REGION_FALLBACK_LANE、regions.mjs）：所在地不在 Anthropic / OpenAI
 * 支持名单里的请求临时交给它。只用新加坡地域（推理在中国大陆以外的节点、静态数据存新加坡），数据不进中国大陆；
 * 缺省端点也因此从北京（dashscope.aliyuncs.com）改成了新加坡。
 *
 * 和百炼文档对过的几处（2026-11，alibabacloud.com/help/en/model-studio）：
 *   · 主力模型 qwen4-max（11-24 定，新加坡可用、当前旗舰、文档说适合复杂智能体任务；每分钟 5M token）。没选文档缺省推荐的
 *     qwen3.7-plus：它在新加坡每分钟只有 60 次请求，一条兜底车道就可能撞上。价格 $1.5 / $4.5 每百万 token（入 / 出）；
 *   · 这一代 Plus / Max / Flash 自己认图，不用再换视觉模型（旧缺省 qwen-vl-plus 已于 2026-10-10 下线）；
 *   · 都是混合思考、缺省开思考；开着思考时多轮要把历史里的 reasoning_content 原样回传（我们的消息转换不带它），
 *     也不能强制调某个工具——所以每次请求都带 enable_thinking:false（放请求体顶层；requestDefaults 非流式、流式都并进去）；
 *   · Qwen 不支持 tool_choice:"required"，'any' 降成 'auto'。
 */

import { OpenAIEnhancedProvider } from './openai-enhanced.provider.mjs';
import { stripThink } from './gedo.provider.mjs';

/** 新加坡地域的共享域名（百炼文档：可用，生产建议换业务空间专属域名，经 BAILIAN_BASE_URL 给）。 */
export const DEFAULT_BASE_URL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';

/** 主力模型（见文件头）。 */
export const DEFAULT_MODEL = 'qwen4-max';

/** 带图时改用的模型：缺省不换（主力模型自己认图）；设了 BAILIAN_VISION_MODEL 才换。 */
const visionModel = () => process.env.BAILIAN_VISION_MODEL || null;

/**
 * 流式的 <think> 过滤：跨 chunk 记住「在不在思考段里」，只删思考段，**不 trim**。
 * 不能逐 chunk 调 stripThink：它最后会 .trim()，每个 chunk 边上的空格都被吃掉，英文回复粘成「Theto-do has…」
 *（11-24 真实调用查出）。思考已由 enable_thinking:false 关掉，这里只是防运行时把思考段内联进正文；
 * 标签本身被拆在两个 chunk 之间的情形不处理。
 */
export function createStreamThinkFilter() {
  let inThink = false;
  return (text) => {
    let out = '';
    let rest = String(text ?? '');
    while (rest.length) {
      if (inThink) {
        const end = rest.indexOf('</think>');
        if (end < 0) return out;
        rest = rest.slice(end + '</think>'.length);
        inThink = false;
      } else {
        const start = rest.indexOf('<think>');
        if (start < 0) { out += rest; break; }
        out += rest.slice(0, start);
        rest = rest.slice(start + '<think>'.length);
        inThink = true;
      }
    }
    return out;
  };
}

/** Qwen 不支持 tool_choice:"required"：归一化写法里的 'any'（＝必须调一个工具）降成 'auto'，其余原样。 */
function qwenToolChoice(options) {
  return options?.toolChoice === 'any' ? { toolChoice: 'auto' } : {};
}

/**
 * 阿里百炼（DashScope）Provider
 *
 * @author zhaoliang
 * @date 2026-07-30
 *
 * 继承 OpenAIEnhancedProvider，对接百炼的 OpenAI 兼容端点。
 * 支持 Chat Completions（含 streaming / tool use）和 Embeddings。
 */
export class BailianProvider extends OpenAIEnhancedProvider {
  /**
   * 构造函数
   *
   * @author zhaoliang
   * @date 2026-07-30
   * @param {Object} config - 配置对象，可覆盖环境变量默认值
   * @param {string} [config.apiKey] - 百炼 API Key，默认读 BAILIAN_API_KEY 环境变量
   * @param {string} [config.model] - 聊天模型名，默认 qwen4-max 或 BAILIAN_MODEL
   * @param {string} [config.baseURL] - 百炼 OpenAI 兼容端点，默认 https://dashscope.aliyuncs.com/compatible-mode/v1
   * @param {string} [config.embedModel] - Embedding 模型名，默认 text-embedding-v3 或 BAILIAN_EMBED_MODEL
   * @param {number} [config.maxTokens] - 最大生成 token 数，默认 4096 或 BAILIAN_MAX_TOKENS
   */
  constructor(config = {}) {
    super({
      // 透传整个 config，允许外部覆盖任意字段
      ...config,
      // apiKey：优先 config → 环境变量 BAILIAN_API_KEY
      apiKey: config.apiKey || process.env.BAILIAN_API_KEY,
      // 视觉：主力模型自己认图，所以缺省认图；要关就设 BAILIAN_VISION=false（设了这个变量就按它，不再走缺省）。
      vision: typeof config.vision === 'boolean' ? config.vision : (process.env.BAILIAN_VISION ? undefined : true),
      visionEnv: 'BAILIAN_VISION',
      // model：优先 config → 环境变量 BAILIAN_MODEL → 默认 qwen4-max
      model: config.model || process.env.BAILIAN_MODEL || DEFAULT_MODEL,
      // 每次都关思考（理由见文件头）；调用方的 extraParams 仍可覆盖
      requestDefaults: { enable_thinking: false, ...(config.requestDefaults || {}) },
      // baseURL：优先 config → 环境变量 BAILIAN_BASE_URL → 新加坡共享域名（不用北京的 dashscope.aliyuncs.com）
      baseURL: config.baseURL || process.env.BAILIAN_BASE_URL || DEFAULT_BASE_URL,
      // embedModel：优先 config → 环境变量 BAILIAN_EMBED_MODEL → 默认 text-embedding-v3
      embedModel: config.embedModel || process.env.BAILIAN_EMBED_MODEL || 'text-embedding-v3',
      // maxTokens：优先 config → 环境变量 BAILIAN_MAX_TOKENS → 默认 4096
      maxTokens: config.maxTokens || Number(process.env.BAILIAN_MAX_TOKENS) || 4096,
      // 新加坡端点直连即可（生产机也在新加坡）；默认关闭代理，免得 HTTPS_PROXY / OPENAI_PROXY 等全局代理把它绕远。
      // 如需代理（特殊网络环境），可设置 BAILIAN_PROXY=http://...
      proxyUrl: config.proxyUrl || process.env.BAILIAN_PROXY || 'off',
    });
  }

  /**
   * 返回 Provider 描述信息
   *
   * @author zhaoliang
   * @date 2026-07-30
   * @returns {{ provider: string, model: string, embedModel: string }} 描述对象
   */
  describe() {
    return { provider: 'bailian', model: this.model, embedModel: this.embedModel };
  }

  /**
   * Chat 调用（覆盖父类 chat 方法）
   *
   * 针对 Qwen 系列模型的特殊处理（11-24 按百炼 2026-11 文档改过，见文件头）：
   *   1. 思考由构造时的 requestDefaults（enable_thinking:false）每次关掉，这里不再按任务单独加
   *   2. 输出统一剥离 <think>…</think> 标签（双保险：部分运行时可能内联思考段）
   *   3. 带图时只有设了 BAILIAN_VISION_MODEL 才换模型（主力模型自己认图）
   *   4. tool_choice 'any' 降成 'auto'（Qwen 不支持 required）
   *
   * @author zhaoliang
   * @date 2026-07-30
   * @param {Array} messages - 消息数组，[{ role, content }, ...]
   * @param {Object} [options={}] - 调用选项
   * @param {boolean} [options.json] - 是否要求 JSON 输出（触发 noThink）
   * @param {boolean} [options.noThink] - 是否关闭思考链
   * @param {boolean} [options.keepThink] - 是否保留思考段（显式保留时不剥离）
   * @param {Object} [options.extraParams] - 额外参数，直传端点
   * @returns {Promise<{ content: string, toolCalls?: Array }>} Chat 结果
   */
  async chat(messages, options = {}) {
    // 浅拷贝 options，避免修改原始对象
    const opts = { ...options };

    // 带图：设了 BAILIAN_VISION_MODEL 才换模型（主力模型自己认图）
    if (this._hasImageContent(messages) && !opts.model && visionModel()) {
      opts.model = visionModel();
    }
    Object.assign(opts, qwenToolChoice(opts));
    // 思考：requestDefaults 每次都带 enable_thinking:false（见文件头），这里不用再按 json / noThink 单独加

    // 调用父类 OpenAIEnhancedProvider.chat() 执行实际请求
    const res = await super.chat(messages, opts);

    // 剥离 <think>…</think> 标签
    if (typeof res.content === 'string') res.content = stripThink(res.content);

    return res;
  }

  /**
   * 流式 Chat 调用（覆盖父类 chatStream 方法）
   *
   * 与 chat 同样处理带图与 tool_choice；思考由 requestDefaults 关掉（流式也并进请求体）。
   *
   * @author zhaoliang
   * @date 2026-08-06
   * @param {Array} messages - 消息数组
   * @param {Object} [options={}] - 调用选项
   * @yields {{ type: string, [text]: string, [error]: string }} 流式 chunk
   */
  async *chatStream(messages, options = {}) {
    // 带图：设了 BAILIAN_VISION_MODEL 才换模型（主力模型自己认图）
    if (this._hasImageContent(messages) && !options.model && visionModel()) {
      options = { ...options, model: visionModel() };
    }
    // 思考由 requestDefaults 的 enable_thinking:false 关掉（流式同样并进请求体）
    options = { ...options, ...qwenToolChoice(options) };
    // 调用父类 chatStream，并剥离 <think> 段（跨 chunk、不 trim，见 createStreamThinkFilter）
    const filter = createStreamThinkFilter();
    for await (const chunk of super.chatStream(messages, options)) {
      if (chunk.type === 'text' && typeof chunk.text === 'string') {
        chunk.text = filter(chunk.text);
        if (!chunk.text) continue;
      }
      yield chunk;
    }
  }

  /**
   * 检测消息数组中是否包含图片内容（多模态 image_url）
   *
   * @author zhaoliang
   * @date 2026-08-06
   * @private
   * @param {Array} messages - 消息数组
   * @returns {boolean} 是否包含图片
   */
  _hasImageContent(messages) {
    if (!Array.isArray(messages)) return false;
    return messages.some(msg => {
      if (Array.isArray(msg.content)) {
        return msg.content.some(block => block?.type === 'image_url');
      }
      return false;
    });
  }
}

/** 默认导出 BailianProvider 类 */
export default BailianProvider;
