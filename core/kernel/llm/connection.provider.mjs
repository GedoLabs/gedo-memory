// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 第三方模型接入的 provider：用户自己的聚合平台或自定义地址。
 *
 * 两种协议各包一个现成的 provider：请求怎么拼、流怎么解析照旧用它们的，这里只换三样——
 *   · 模型固定成用户选的那个（调用方点名的模型、深浅档都不看；那些是 Gedo 自己的模型名）；
 *   · SDK 的 client 换成自己的 `fetch`（connection-transport.mjs），不重试、不带环境变量里的组织号和令牌；
 *   · 对外的 provider 名是平台名，不是 'anthropic' / 'openai'：钉模型、分身方言这些只认官方那两家的判断就不会误伤。
 */
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { AnthropicProvider } from './anthropic.provider.mjs';
import { OpenAIEnhancedProvider } from './openai-enhanced.provider.mjs';
import { resolveLane, supportsForcedToolChoice } from './lanes.mjs';
import { canonicalModelName } from '../contract/model-connection.mjs';
import { createConnectionFetch } from './connection-transport.mjs';
import { resolveProxyUrl } from './proxy.mjs';

/** 交给 SDK 的占位：真密钥只在传输层的闭包里，由它写进请求头。provider 整个打印出来也看不到。 */
const SDK_KEY = 'set-by-connection-transport';

/** 会思考的模型：思考算在输出上限里，调用方给的小上限会让正文一个字都出不来。上限不是预算，抬高不多花钱。 */
const REASONING_FLOOR = 4096;
const DEFAULT_MAX_TOKENS = 16_000;

/** 调用方 options → 这条接入能用的：模型和档位去掉，输出上限按模型能力夹住。 */
function fit(options = {}, cfg) {
  const { model: _m, lane: _l, effort: _e, ...rest } = options;
  let max = Number(rest.maxTokens) || DEFAULT_MAX_TOKENS;
  if (cfg.caps.reasoning) max = Math.max(max, REASONING_FLOOR);
  if (cfg.caps.max_output > 0) max = Math.min(max, cfg.caps.max_output);
  return { ...rest, maxTokens: max };
}

const describeOf = (p) => ({ provider: p.connection.platform, model: p.model, vision: p.supportsVision() });

/** 用量块上的 provider 名换成平台名（answered_by 拿它和本该答的端点比，对不上会记成「换了端点」）。 */
async function* relabel(source, provider) {
  for await (const chunk of source) yield chunk?.type === 'usage' ? { ...chunk, provider: provider.connection.platform } : chunk;
}

class OpenAIConnection extends OpenAIEnhancedProvider {
  constructor(cfg, fetchImpl) {
    super({ apiKey: SDK_KEY, baseURL: cfg.baseURL, model: canonicalModelName(cfg.model), vision: cfg.caps.vision === true, maxTokens: DEFAULT_MAX_TOKENS, proxyUrl: '' });
    this.connection = cfg;
    this.client = new OpenAI({ apiKey: SDK_KEY, baseURL: cfg.baseURL, organization: null, project: null, maxRetries: 0, timeout: 15 * 60_000, fetch: fetchImpl });
  }

  describe() { return describeOf(this); }
  _lane(options) { return { lane: 'standard', model: this.model, effort: null, maxTokens: fit(options, this.connection).maxTokens }; }
  supportsBatch() { return false; }
  _forces(tc) { return tc === 'any' || tc === 'required' || !!tc?.tool || !!tc?.name || tc?.type === 'function'; }

  chat(messages, options) {
    const o = fit(options, this.connection);
    if (this._forces(o.toolChoice) && !supportsForcedToolChoice(this.model)) o.toolChoice = 'auto';
    return super.chat(messages, o);
  }

  async *chatStream(messages, options) {
    const o = fit(options, this.connection);
    if (this._forces(o.toolChoice) && !supportsForcedToolChoice(this.model)) {
      // 与 anthropic.provider 同一个信号：调用方据此在提示里点名工具
      yield { type: 'tool_choice_softened', requested: o.toolChoice?.tool ? { tool: o.toolChoice.tool } : 'any', model: this.model };
      o.toolChoice = 'auto';
    }
    yield* relabel(super.chatStream(messages, o), this);
  }
}

class AnthropicConnection extends AnthropicProvider {
  constructor(cfg, fetchImpl) {
    super({ apiKey: SDK_KEY, baseURL: cfg.baseURL, model: canonicalModelName(cfg.model), vision: cfg.caps.vision === true, maxTokens: DEFAULT_MAX_TOKENS, proxyUrl: '' });
    this.connection = cfg;
    this.client = new Anthropic({ apiKey: SDK_KEY, authToken: null, baseURL: cfg.baseURL, maxRetries: 0, timeout: 15 * 60_000, fetch: fetchImpl });
  }

  describe() { return describeOf(this); }
  isDirect() { return false; }
  supportsBatch() { return false; }
  _lane(options) { return { ...resolveLane({ ...fit(options, this.connection), model: this.model }), explicitModel: false }; }
  async *chatStream(messages, options) { yield* relabel(super.chatStream(messages, options), this); }
}

/** 开发机的本地代理（生产不走代理，见 guarded-egress.mjs）。 */
const devProxy = () => (process.env.NODE_ENV === 'production' ? null : resolveProxyUrl({ explicitEnvVar: 'OWN_KEYS_PROXY' }));

/**
 * @param {object} c
 * @param {string} c.platform
 * @param {'openai'|'anthropic'} c.protocol
 * @param {string} c.baseURL       SDK 的 base：OpenAI 兼容的带 /v1，Anthropic 兼容的不带
 * @param {string} c.apiKey
 * @param {string} c.model         平台上的原名
 * @param {{ tools?: boolean, vision?: boolean, json?: boolean, reasoning?: boolean, max_output?: number }} [c.caps]
 * @param {object|null} [c.prices]
 * @param {(code: string) => void} [c.onError]
 * @param {object} [c.transport]   测试：交给 createConnectionFetch 的 { policy, egress, limits }
 */
export function createConnectionProvider({ platform, protocol, baseURL, apiKey, model, caps, prices = null, onError, transport = {} }) {
  if (!apiKey || !baseURL || !model) throw new TypeError('connection: apiKey, baseURL and model are required');
  const cfg = { platform, protocol, baseURL, model, caps: caps || {} };
  const proxyUrl = devProxy();
  const fetchImpl = createConnectionFetch({
    protocol, platform, apiKey, model, caps: cfg.caps, prices, onError, ...transport,
    egress: { ...(proxyUrl ? { proxyUrl } : {}), ...(transport.egress || {}) },
  });
  const provider = protocol === 'anthropic' ? new AnthropicConnection(cfg, fetchImpl) : new OpenAIConnection(cfg, fetchImpl);
  provider.ownKey = true;
  provider.ownKeyProvider = platform;
  return provider;
}
