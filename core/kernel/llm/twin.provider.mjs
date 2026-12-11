// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 专属模型端点：跑在我们自己的推理栈上（vLLM + 每人一个 LoRA）。
 *
 * 和 gedo 端点同形（OpenAI 兼容），但有三条 gedo 没有的硬规矩：
 *   1. **缺项就不存在**（方案 P8）：地址与密钥必须显式配（TWIN_LLM_BASE_URL / TWIN_LLM_API_KEY）。
 *      父类在缺项时会回落到 OPENAI_* 的缺省值——那等于把你的语料发给 OpenAI。这里构造就报错，
 *      router 捕获后不注册这条车道。
 *   2. **只认服务端拼出的 adapter 名**：每次调用必须带 options.model = `twin-<用户 id>-v<版本>`，
 *      名字由后端按登录用户从登记表里取（persona/twin-serve.mjs），不接受客户端传入；
 *      不带就报错——裸基座不是你的专属模型，不能冒名顶上。给定文本打分要对照裸基座时显式传 allowBase。
 *   3. **不进对话的降级链**（router._buildFallbackChain 排除它），也不进任何别的任务：只有 twin.render 用它。
 *
 * 另外把 logprobs / prompt_logprobs 原样带回（父类会丢掉）——像我分要用（§5.4、闸 6）。
 * 端点不对公网开放、vLLM 关掉运行时加载接口，是部署侧的事（scripts/twin/README.md）。
 */

import { OpenAIEnhancedProvider } from './openai-enhanced.provider.mjs';
import { stripThink } from './gedo.provider.mjs';

import { ADAPTER_NAME_RE, twinEndpointConfig as endpointOf } from '../contract/shapes.mjs';

// 名字与端点配置的定义在合同目录（模块直接 import 同一份）；内核这一份缺省读 process.env
export { ADAPTER_NAME_RE };
export const twinEndpointConfig = (env = process.env) => endpointOf(env);

export class TwinProvider extends OpenAIEnhancedProvider {
  constructor(config = {}) {
    const env = twinEndpointConfig();
    const baseURL = String(config.baseURL || env.baseURL || '').trim();
    const apiKey = String(config.apiKey || env.apiKey || '').trim();
    if (!baseURL || !apiKey) {
      throw new Error('[TwinProvider] TWIN_LLM_BASE_URL and TWIN_LLM_API_KEY are both required (no fallback to OPENAI_*)');
    }
    super({
      ...config,
      baseURL,
      apiKey,
      model: config.model || env.baseModel,
      maxTokens: config.maxTokens || Number(process.env.TWIN_LLM_MAX_TOKENS) || 1024,
      streamUsage: false,
      visionEnv: 'TWIN_LLM_VISION',
    });
    this.local = true;
    this.baseModel = config.model || env.baseModel;
  }

  describe() {
    return { provider: 'twin', model: this.baseModel, local: true, vision: false };
  }

  _modelFor(options) {
    const name = options?.model;
    if (name && ADAPTER_NAME_RE.test(String(name))) return String(name);
    if (options?.allowBase === true && (!name || name === this.baseModel)) return this.baseModel;
    throw new Error('[TwinProvider] a server-side adapter name (twin-<uid>-v<n>) is required');
  }

  async chat(messages, options = {}) {
    const model = this._modelFor(options);
    const res = await super.chat(messages, {
      ...options,
      model,
      extraParams: {
        // Qwen3.5 在 vLLM 上按模板开关思考；成文与打分都不要思考段
        chat_template_kwargs: { enable_thinking: false },
        ...(options.extraParams || {}),
      },
    });
    if (typeof res.content === 'string') res.content = stripThink(res.content);
    return res;
  }

  // 流式不开放：专属模型的稿要整份过一致性检查再给你看，逐字流出来没有意义
  async *chatStream() {
    yield { type: 'error', error: '[TwinProvider] streaming is not supported' };
  }

  async embed() {
    throw new Error('[TwinProvider] embeddings are not supported');
  }
}

export default TwinProvider;
