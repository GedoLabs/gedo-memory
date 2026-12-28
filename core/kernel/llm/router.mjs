// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * LLM Router
 *
 * Manages multiple LLM providers and routes requests:
 * - Claude (Anthropic): Primary for chat, analysis, planning
 * - GPT-4o (OpenAI): Embeddings, backup chat
 * - Automatic fallback on failure
 *
 * 内核化改的两处（方案 §2.2 ②，行为不变、只换来源）：
 *   · 自带模型密钥不再 import safe/own-keys.service，走 ./key-provider.mjs 的端口（sovereignty 起动时 registerKeyProvider）；
 *   · 人格方言不再 import persona/spec：调用方自己渲染好、经 options.dialect 传进来（见 withDialect）。
 * 另加 streamTask（任务级流式路由，给运行时契约的 stream() 用）；出站同意闸经 ./outbound-guard.mjs 调用时取用。
 */

import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AnthropicProvider } from './anthropic.provider.mjs';
import { ClaudeFastProvider, claudeFastLaneEnabled } from './claude-fast.provider.mjs';
import { OpenAIEnhancedProvider } from './openai-enhanced.provider.mjs';
import { GedoProvider } from './gedo.provider.mjs';
import { TwinProvider, twinEndpointConfig } from './twin.provider.mjs';
import { BailianProvider } from './bailian.provider.mjs';
import { getTask, resolveRoute, validateTaskOutput, parseJsonLoose, isSovereignMode } from './tasks.mjs';
import { laneForTask } from './lanes.mjs';
import { strictSchemaFor } from './strict-schemas.mjs';
import { peekOwnKeyScope, warmOwnKeys } from './key-provider.mjs';
import { guardOutbound } from './outbound-guard.mjs';
import { sanitizeJsonErrorMessage } from '../platform/log-snippet.mjs';
import * as Metrics from '../platform/metrics.mjs';
import { runtimeRaw } from '../platform/runtime-config.mjs';
import { currentUserId, currentRequestCountry } from '../identity/request-user.mjs';
import { laneAllowedIn } from './regions.mjs';
import { normalizeUsage, createUsageAccumulator } from './usage-accumulator.mjs';
import { buildEntry, emitUsage, resolveAttribution, callerAccounts, explicitAttribution, messagesText, estimateTokensFromText, meterEmbedding } from './ledger.mjs';

/**
 * 区域兜底车道（11-24）：所在地不在外部车道（Anthropic / OpenAI）支持名单里的请求，外部车道换成它（见 ./regions.mjs）。
 * 临时方案：阿里百炼新加坡，只为不违反这两家的使用限制；不代表产品支持这些地区，用户也看不到任何地区提示。
 * 没配（没有 BAILIAN_API_KEY）就什么都不换——不拦人，照旧走外部车道。
 */
const REGION_FALLBACK_LANE = 'bailian';

/**
 * 只给 runTask 用的具名车道：不当对话备胎（见 _buildFallbackChain）。
 * bailian 也在这里（11-24）：它只给不支持地区的请求兜底，不在外部车道出故障时接所有人的对话。
 */
const TASK_ONLY_LANES = new Set(['cheap', 'gedo', 'twin', 'claude_fast', REGION_FALLBACK_LANE]);

/**
 * 自带模型密钥（key-provider.mjs 的端口，实现在 sovereignty，DATA_SOVEREIGNTY §15.14）开着的时候，车道这样换：
 *   · 对话的两家（anthropic / openai）**只用你的**——你没有那一家的钥匙，那一家就当不存在，绝不换成 Gedo 的钥匙
 *     （那样你以为不扣点、其实在扣；跑出来的钱也不是你同意花的那一份）；
 *   · 两条辅助车道（claude_fast / cheap）你有那一家的钥匙就用你的，没有就用 Gedo 的（量小，不计点）；
 *   · gedo / twin / bailian 是 Gedo 自己的端点，照旧。
 *
 * 第三方接入开着时它顶替上面两家：
 *   · 对话只走 main，不和官方两家互备；点名要 anthropic / openai 的车道（官方独有的工具）当不存在；
 *   · 两条辅助车道选了 light 就用它，没选用 Gedo 的（不计点）；
 *   · 钉了 mode 'only' 的调用（世界）只认官方两家，看不见它。
 */
const OWN_KEY_ONLY_LANES = new Set(['anthropic', 'openai']);
const OWN_KEY_PREFERRED_LANES = new Set(['claude_fast', 'cheap']);

/**
 * 调用方钉死「这一次用谁的钥匙」：
 *   · off  —— 不用任何人自带的钥匙，哪怕请求上下文里的人有（世界没得到「世界也用它」的授权时）；
 *   · only —— 只用给定 userId 的钥匙（不看请求上下文），没有 / 取不到 / 被拒 / 没余额就抛 OwnKeyUnavailable，
 *             **绝不退回 Gedo 的钥匙**——辅助车道、Gedo 自己的端点、断供兜底一律不算。
 * 不给 opts.ownKey 的调用一切照旧（按 currentUserId() 的自带钥匙换车道）。
 * 放在 router 自己的 AsyncLocalStorage 里，同步口（getChatProvider / _lane）经 _ownScope() 一处改判。
 */
const ownKeyMode = new AsyncLocalStorage();
const OWN_KEY_MODES = new Set(['off', 'only']);

/**
 * 在「不用自带的钥匙」里跑 fn（同步返回什么就回什么；流要逐步包，见 stepwise）。
 * connectionOnly：只避开第三方接入，官方那两家的钥匙照旧用——通话走这一条：它按分钟计点、价里已含模型，第三方的首字快慢也没有保证。
 */
export function withoutOwnKeys(fn, { connectionOnly = false } = {}) {
  return ownKeyMode.run({ mode: connectionOnly ? 'no_connection' : 'off', used: null }, fn);
}
/** 这一段是不是在 withoutOwnKeys（全避开那一种）里：计费据此照常扣点——路由和扣点看同一个标记，不会各说各话。 */
export const ownKeysBypassed = () => ownKeyMode.getStore()?.mode === 'off';
/** 这个人此刻的对话会不会发到第三方接入去（冷着、暂停、取不到也算：反正不会换成 Gedo 的）。日历工具据此不给。 */
export function connectionInUse(userId) {
  const mode = ownKeyMode.getStore()?.mode;
  return mode !== 'off' && mode !== 'no_connection' && !!(userId && peekOwnKeyScope(userId)?.connection);
}
/** 逐步在 run 里推进一条流：异步生成器的每一步都在调用 next() 的那个上下文里跑，只包「建流」那一下没有用。 */
export async function* stepwise(run, source) {
  const it = source[Symbol.asyncIterator]();
  let done = false;
  try {
    for (;;) {
      const step = await run(() => it.next());
      if (step.done) { done = true; return step.value; }
      yield step.value;
    }
  } finally {
    if (!done) await run(() => it.return?.());
  }
}

/** 「只用你的钥匙」这一次用不了（E9-3：停下说明，不悄悄换 Gedo 的）。报错里没有钥匙、没有尾号。 */
export class OwnKeyUnavailable extends Error {
  /** @param {'no_key'|'not_loaded'|'rejected'|'no_credit'} reason */
  constructor(reason, provider = null) {
    super(`own_key_unavailable: ${reason}`);
    this.name = 'OwnKeyUnavailable';
    this.code = 'own_key_unavailable';
    this.reason = reason;
    this.provider = provider;
  }
}

/** 收 opts.ownKey：{ mode: 'off' } / { mode: 'only', userId }；别的形状一律报错（不猜）。没给 → null。 */
function parseOwnKeyOpt(v) {
  if (v == null) return null;
  if (typeof v !== 'object' || !OWN_KEY_MODES.has(v.mode)) throw new TypeError('router: opts.ownKey must be { mode: "off" } or { mode: "only", userId }');
  if (v.mode === 'only' && !(typeof v.userId === 'string' && v.userId)) throw new TypeError('router: opts.ownKey.mode "only" needs a userId');
  return v.mode === 'only' ? { mode: 'only', userId: v.userId } : { mode: 'off' };
}

/** 一次「只用你的」失败了：是钥匙的事就收成 OwnKeyUnavailable，别的（超时、5xx、格式坏）原样抛。 */
function ownKeyFailure(error, scope, provider = null) {
  const msg = String(error?.message || error || '');
  const tagged = /own_key_(rejected|no_credit)\b/.exec(msg);
  if (tagged) return new OwnKeyUnavailable(tagged[1], provider);
  const providers = scope?.providers || {};
  if (!providers.anthropic && !providers.openai) {
    const errs = Object.keys(scope?.errors || {});
    if (errs.length || scope?.cold) return new OwnKeyUnavailable('not_loaded', errs[0] || null);
    if (/unavailable|No LLM provider|own_key_unavailable|no lane left/.test(msg)) return new OwnKeyUnavailable('no_key', null);
  }
  return error;
}

function providerNameOf(provider) {
  return provider?.describe?.().provider || 'unknown';
}

/**
 * 一次出站的记账上下文（./ledger.mjs）：任务名、调用方给的归属、调用方是不是自己记账。
 * runTask / streamTask 由 opts 建（顶层的 ledger / attribution，也认 opts.options 里的）；裸 chat / chatStream 由 options 建。
 */
function ledgerCtx(taskId, ...sources) {
  return { taskId: taskId || null, caller: callerAccounts(...sources), attribution: explicitAttribution(...sources) };
}

/** 交给 provider 的 options 里去掉记账的两个键（provider 不认识它们）。 */
function providerOptions(options) {
  if (!options || typeof options !== 'object' || (!('ledger' in options) && !('attribution' in options))) return options;
  const { ledger: _l, attribution: _a, ...rest } = options;
  return rest;
}

/** 工具调用的参数也是模型写出来的输出：按字数估时算进去。 */
function toolCallsText(calls) {
  return Array.isArray(calls) && calls.length ? JSON.stringify(calls.map((c) => c?.arguments ?? c?.input ?? {})) : '';
}

/**
 * 方言补丁的渲染：调用方（avatar / chat）把分身规格里的端点方言渲染好经 options.dialect 传进来，三种写法：
 *   · 字符串：不分端点，照样贴；
 *   · 函数 (providerName) => string | null：按**实际执行端点**渲染（含 fallback 切换后的端点）——旧 renderPersonaDialect 的形状；
 *   · 对象 { [providerName]: string, '*'?: string }：按端点查表。
 * 没给 / 渲染出空串 = 没有补丁。内核不认识分身，这里只管「贴在哪」。
 */
function renderDialect(dialect, providerName) {
  if (!dialect) return '';
  if (typeof dialect === 'string') return dialect;
  if (typeof dialect === 'function') return String(dialect(providerName) ?? '');
  if (typeof dialect === 'object') return String(dialect[providerName] ?? dialect['*'] ?? '');
  return '';
}

/**
 * 按"实际执行端点"注入人格方言补丁（含 fallback 切换后的端点）。
 * 仅当调用方给了 options.dialect 才生效，避免污染 JSON 抽取类任务。
 */
function withDialect(messages, providerName, options) {
  const patch = renderDialect(options?.dialect, providerName);
  if (!patch) return messages;
  let applied = false;
  return messages.map(m => {
    if (!applied && m.role === 'system') {
      applied = true;
      // 分块系统提示（prompt cache）：方言补丁只取决于执行端点，每轮逐字节相同，
      // 所以并进**第一块**（缓存断点之前）而不是整串末尾 —— 追加到末尾会把它挤进
      // 易变块，等于每轮多发一遍还拿不到缓存。
      if (Array.isArray(m._blocks) && m._blocks.length) {
        const first = m._blocks[0].text;
        const blocks = m._blocks.map((b, i) => (i === 0 ? { ...b, text: `${first}\n\n${patch}` } : b));
        // content 是给不认 _blocks 的端点（OpenAI / gedo）的整串，**可能比 _blocks 多**：跨回合缓存下
        // 每轮都变的段不在 _blocks 里（挂在本轮用户消息上，只有 Anthropic 渲染）。所以只在稳定块之后
        // 插补丁，不能拿 _blocks 重拼 —— 那样 fallback 到 OpenAI 时时间、记忆、任务会整段丢掉。
        const content = typeof m.content === 'string' && m.content.startsWith(first)
          ? `${first}\n\n${patch}${m.content.slice(first.length)}`
          : `${m.content}\n\n${patch}`;
        return { ...m, _blocks: blocks, content };
      }
      return { ...m, content: `${m.content}\n\n${patch}` };
    }
    return m;
  });
}

const PLACEHOLDER_API_KEYS = new Set([
  'your-anthropic-api-key',
  'your-openai-api-key',
  'sk-ant-your-key-here',
  'sk-your-key-here',
]);

/** Normalize env API keys — ignore blanks and env.example placeholders. */
export function resolveApiKey(envName) {
  const raw = process.env[envName];
  if (raw == null) return null;
  const value = String(raw).trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  if (PLACEHOLDER_API_KEYS.has(lower)) return null;
  if (lower.startsWith('your-') || lower.includes('your-api-key')) return null;
  return value;
}

/**
 * Map env LLM_PROVIDER / PRIMARY_LLM to router slot: anthropic | openai | bailian
 * 每次现读（12-17）：运营台开关页能改主备模型，运营台的值盖过 .env（platform/runtime-config.mjs；`.env` 里仍是 LLM_PROVIDER 优先）。
 */
function resolvePrimaryChat(config) {
  if (config.primaryChat) return config.primaryChat;
  const raw = (runtimeRaw('PRIMARY_LLM') || 'anthropic')
    .toLowerCase()
    .trim();
  const openaiAliases = new Set(['openai', 'gpt', 'gpt-4', 'gpt4', 'gpt-4o', 'gpt4o']);
  if (openaiAliases.has(raw)) return 'openai';
  // 百炼别名：bailian / dashscope / qwen
  const bailianAliases = new Set(['bailian', 'dashscope', 'qwen']);
  if (bailianAliases.has(raw)) return 'bailian';
  return 'anthropic';
}

export class LLMRouter {
  constructor(config = {}) {
    this.providers = {};
    // 主模型槽位：config.primaryChat（或之后直接赋值）钉死；没钉就每次现读（下面的 getter）——运营台开关页改了，下一次调用就换
    this._primaryFixed = config.primaryChat || null;

    const anthropicKey = resolveApiKey('ANTHROPIC_API_KEY');
    const openaiKey = resolveApiKey('OPENAI_API_KEY');

    if (anthropicKey || config.anthropic) {
      this.providers.anthropic = new AnthropicProvider({
        ...(config.anthropic || {}),
        ...(anthropicKey ? { apiKey: anthropicKey } : {}),
      });
      const d = this.providers.anthropic.describe?.() || {};
      console.log(`[LLMRouter] Anthropic provider initialized (model=${d.model || 'unknown'})`);
    }

    // claude_fast 槽位（evals/memory-bench ASSESSMENT §9.3 E1）：记忆抽取 / 复盘这类感知任务的 Claude 快模型车道。
    // 只在 CLAUDE_FAST_LANE=on 且 Anthropic key 解析得到时注册；任务经 TASK_ROUTE_* 显式选它才会用到。
    // 与 cheap / gedo / twin 一样是任务车道：runTask 直连、不经主备互切，也不进对话兜底链（_buildFallbackChain）。
    if (config.claude_fast || (claudeFastLaneEnabled() && anthropicKey)) {
      this.providers.claude_fast = new ClaudeFastProvider({
        ...(config.claude_fast || {}),
        ...(anthropicKey && !config.claude_fast?.apiKey ? { apiKey: anthropicKey } : {}),
      });
      const d = this.providers.claude_fast.describe();
      console.log(`[LLMRouter] claude_fast lane initialized (model=${d.model}, effort=${d.effort})`);
    }

    if (openaiKey || config.openai) {
      this.providers.openai = new OpenAIEnhancedProvider({
        ...(config.openai || {}),
        ...(openaiKey ? { apiKey: openaiKey } : {}),
      });
      const d = this.providers.openai.describe?.() || {};
      console.log(`[LLMRouter] OpenAI provider initialized (model=${d.model || 'unknown'}, embed=${d.embedModel || 'unknown'})`);
    }

    // Gedo Persona 自有模型端点（L1 车道）：现为本地 Ollama 原版 Qwen3，
    // 训练完成后改 GEDO_LLM_BASE_URL / GEDO_LLM_MODEL 即切换（见 gedo.provider.mjs）
    const gedoBase = (process.env.GEDO_LLM_BASE_URL || '').trim();
    if (gedoBase || config.gedo) {
      this.providers.gedo = new GedoProvider(config.gedo || {});
      const d = this.providers.gedo.describe();
      console.log(`[LLMRouter] Gedo provider initialized (model=${d.model}, baseURL=${gedoBase || 'config'})`);
    }

    // 专属模型端点：地址与密钥都配了才注册——缺一项就没有这条车道，
    // 绝不回落到 OPENAI_* 的缺省值（P8）。只给 twin.render 用，不进对话的降级链。
    if (config.twin || twinEndpointConfig().configured) {
      try {
        this.providers.twin = new TwinProvider(config.twin || {});
        console.log(`[LLMRouter] Twin provider initialized (base=${this.providers.twin.describe().model})`);
      } catch (e) {
        console.warn('[LLMRouter] Twin provider not initialized:', e?.message || e);
      }
    }

    // 阿里百炼（DashScope）Provider。生产上只当区域兜底车道（REGION_FALLBACK_LANE，11-24）：端点用新加坡
    // （BAILIAN_BASE_URL，缺省 dashscope-intl），数据不进中国大陆；廉价车道仍走下方 cheap 槽位。
    const bailianKey = resolveApiKey('BAILIAN_API_KEY');
    if (bailianKey || config.bailian) {
      this.providers.bailian = new BailianProvider({
        ...(config.bailian || {}),
        ...(bailianKey ? { apiKey: bailianKey } : {}),
      });
      const d = this.providers.bailian.describe?.() || {};
      console.log(`[LLMRouter] Bailian provider initialized (model=${d.model || 'unknown'}, embed=${d.embedModel || 'unknown'})`);
    }

    // cheap 槽位：廉价车道。
    // 生产填 GPT-6 Luna（CHEAP_MODEL=gpt-6-luna，key 默认复用 OPENAI_API_KEY——
    // 同供应商，合规零增量）；开源自托管可用 CHEAP_BASE_URL/CHEAP_API_KEY 指到任意
    // OpenAI 兼容端点（含 bailian/本地 vLLM），槽位名去供应商化。
    const cheapModel = (process.env.CHEAP_MODEL || '').trim();
    const cheapKey = resolveApiKey('CHEAP_API_KEY') || resolveApiKey('OPENAI_API_KEY');
    if (config.cheap || (cheapModel && cheapKey)) {
      this.providers.cheap = new OpenAIEnhancedProvider({
        ...(config.cheap || {}),
        ...(cheapModel ? { model: cheapModel } : {}),
        ...(cheapKey && !config.cheap?.apiKey ? { apiKey: cheapKey } : {}),
        ...(process.env.CHEAP_BASE_URL ? { baseURL: process.env.CHEAP_BASE_URL.trim() } : {}),
        // 这条车道是视觉兜底（Luna 自带视觉，本就是当初选它作 cheap 的理由之一）。
        // 自托管把 CHEAP_BASE_URL 指到别的端点时，用 CHEAP_VISION 说明它认不认图。
        visionEnv: 'CHEAP_VISION',
      });
      console.log(`[LLMRouter] Cheap provider initialized (model=${cheapModel || config.cheap?.model || 'unknown'})`);
    }

    if (Object.keys(this.providers).length === 0) {
      const hints = [];
      if (process.env.ANTHROPIC_API_KEY !== undefined && !anthropicKey) {
        hints.push('ANTHROPIC_API_KEY is set but empty/placeholder');
      }
      if (process.env.OPENAI_API_KEY !== undefined && !openaiKey) {
        hints.push('OPENAI_API_KEY is set but empty/placeholder');
      }
      console.warn(
        '[LLMRouter] No LLM providers configured. Set ANTHROPIC_API_KEY or OPENAI_API_KEY in services/backend-api/.env and restart (use npm run dev or ensure .env is loaded).',
        hints.length ? `(${hints.join('; ')})` : '',
      );
    } else {
      const primary = this.providers[this.primaryChat];
      const primaryModel = primary?.describe?.().model || 'unknown';
      const fallbackName = this.primaryChat === 'anthropic' ? 'openai' : 'anthropic';
      const hasFallback = !!this.providers[fallbackName];
      console.log(`[LLMRouter] primaryChat=${this.primaryChat} model=${primaryModel} fallback=${hasFallback ? fallbackName : 'none'}`);
    }
  }

  /** 主模型槽位（anthropic | openai | bailian）。没钉死时每次现读 PRIMARY_LLM / LLM_PROVIDER（运营台的值盖过 .env）。 */
  get primaryChat() {
    return this._primaryFixed || resolvePrimaryChat({});
  }

  set primaryChat(v) {
    this._primaryFixed = v || null;
  }

  /**
   * Get the primary chat provider
   */
  getChatProvider() {
    // 钉了「只用你的」：断供、地区兜底都不算——没有就是没有
    if (ownKeyMode.getStore()?.mode === 'only') {
      const own = this._ownScope();
      return own.providers[this.primaryChat] || own.providers.anthropic || own.providers.openai || null;
    }
    // 断供演习/自托管（GEDO_SOVEREIGN_MODE=1）：外部端点全屏蔽，本地 gedo 兜底
    if (isSovereignMode()) return this.providers.gedo || null;
    const own = this._ownScope();
    // 自带密钥走的是这个人自己和那一家的合约，不按地区换
    if (own?.connection) return own.providers.connection || null;
    if (own) return own.providers[this.primaryChat] || own.providers.anthropic || own.providers.openai || null;
    const region = this._regionPrimary();
    if (region) return region;
    return this.providers[this.primaryChat] || this.providers.anthropic || this.providers.openai;
  }

  /**
   * 所在地不在主车道的支持名单里时，这次对话用谁：另一家外部车道认这个地区就用它，否则用区域兜底车道。
   * 主车道能用、所在地不知道、或者没配兜底车道，都回 null（照旧）。
   */
  _regionPrimary() {
    const fallback = this.providers[REGION_FALLBACK_LANE];
    if (!fallback) return null;
    const country = currentRequestCountry();
    if (!country || laneAllowedIn(this.primaryChat, country)) return null;
    const other = this.primaryChat === 'anthropic' ? 'openai' : 'anthropic';
    if (this.providers[other] && laneAllowedIn(other, country)) return this.providers[other];
    return fallback;
  }

  /** 这条外部车道这次不能用（所在地不在名单里）且配了区域兜底车道。所在地不知道一律 false。 */
  _regionBlocked(name) {
    if (!this.providers[REGION_FALLBACK_LANE]) return false;
    return !laneAllowedIn(name, currentRequestCountry());
  }

  /** 这次出站的人自带了模型密钥：{ providers, errors, cold? }；没有（含没登记端口）→ null（见 OWN_KEY_*_LANES）。 */
  _ownScope() {
    const pinned = ownKeyMode.getStore();
    if (pinned?.mode === 'off') return null;
    // only：给定的那个人；他没有钥匙也回一个空 scope（报错，不回 null——null 等于「用 Gedo 的」）
    if (pinned?.mode === 'only') return peekOwnKeyScope(pinned.userId) || { providers: {}, errors: {}, missing: true };
    const scope = peekOwnKeyScope(currentUserId());
    if (!scope?.connection) return scope;
    if (pinned?.mode === 'no_connection') return null;
    const { main, light } = scope.connection;
    return { ...scope, providers: { ...(main ? { connection: main } : {}), ...(light ? { connection_light: light } : {}) } };
  }

  /**
   * 每个出站入口先把这个人的钥匙取好（实现侧缓存 30 分钟，命中时只是一次查表）。不抛：取不到时 scope 是空的，下面自然报
   * 「No LLM provider available」。同步的几个口（getChatProvider / getProvider / chatSupportsVision）读的就是这份缓存。
   */
  async warmOwnKeys() {
    const pinned = ownKeyMode.getStore();
    if (pinned?.mode === 'off') return;
    const userId = pinned?.mode === 'only' ? pinned.userId : currentUserId();
    if (userId) await warmOwnKeys(userId);
  }

  /** 一个 provider 都拿不到时的报错：自带了密钥却没取到（broker 不通、条目坏了）要说清是钥匙的事，客户端据此提示。 */
  _noProviderMessage() {
    const own = this._ownScope();
    if (!own) return 'No LLM provider available';
    if (own.connection && own.errors?.connection === 'paused') return 'own_key_paused';
    const codes = Object.values((own.connection ? { c: own.errors?.connection } : own.errors) || {}).filter(Boolean);
    return `own_key_unavailable: ${codes.length ? codes.join(',') : (own.cold ? 'not_loaded' : 'no_key_for_provider')}`;
  }

  /** 具名车道 → provider（认自带密钥）。 */
  _lane(name, own = this._ownScope()) {
    // 钉了「只用你的」：任何车道都只认他的 provider（辅助车道、Gedo 自己的端点都不退回）
    if (ownKeyMode.getStore()?.mode === 'only') return own?.providers?.[name] || null;
    if (own) {
      if (OWN_KEY_ONLY_LANES.has(name)) return own.providers[name] || null;
      if (OWN_KEY_PREFERRED_LANES.has(name) && own.connection) return own.providers.connection_light || this._gedoLane(name);
      if (OWN_KEY_PREFERRED_LANES.has(name)) return own.providers[name] || this._gedoLane(name);
    }
    return this._gedoLane(name);
  }

  /** Gedo 自己钥匙的那条车道；所在地不在它的支持名单里时换成区域兜底车道（见 _regionBlocked）。 */
  _gedoLane(name) {
    return this._regionBlocked(name) ? this.providers[REGION_FALLBACK_LANE] : this.providers[name];
  }

  // ── 路由出口的用量账（./ledger.mjs）──────────────────────────────────────────

  /** provider 实例 → 车道槽位名；自带钥匙的 provider 不在 this.providers 里，记 own:<槽位>。 */
  _routeOf(provider) {
    for (const [name, p] of Object.entries(this.providers)) if (p === provider) return name;
    const own = this._ownScope();
    for (const [name, p] of Object.entries(own?.providers || {})) if (p === provider) return `own:${name}`;
    return provider?.ownKeyProvider ? `own:${provider.ownKeyProvider}` : providerNameOf(provider);
  }

  /** 这一次实际执行的模型：结果自带的 → provider 按档位解析的 → options.model → 端点缺省。 */
  _modelOf(provider, options, reported = null) {
    if (reported) return reported;
    try { const m = provider?._lane?.(options || {})?.model; if (m) return m; } catch { /* 按缺省 */ }
    return options?.model || provider?.describe?.().model || null;
  }

  /**
   * 一次 provider 调用落一条用量（调用方带了 ledger: 'caller' 时只算不交）。记账出任何错都吞掉——绝不连累这次调用。
   * @param {{ taskId, caller, attribution }} ctx  见 ledgerCtx
   */
  _ledger(ctx, provider, options, { usage = null, model = null, inText = '', outText = '', batch = false } = {}) {
    try {
      const route = this._routeOf(provider);
      const d = provider?.describe?.() || {};
      return emitUsage(buildEntry({
        attribution: resolveAttribution(ctx?.attribution, ctx?.taskId),
        taskId: ctx?.taskId || null,
        route,
        provider: d.provider || providerNameOf(provider),
        model: this._modelOf(provider, options, model),
        lane: typeof options?.lane === 'string' ? options.lane : null,
        usage, inText, outText,
        ownKey: route.startsWith('own:'),
        local: !!(provider?.local || d.local),
        batch,
      }), { callerAccounts: !!ctx?.caller });
    } catch {
      return false;
    }
  }

  /** 一次非流式 provider 调用 + 记账。messages 是已经贴好方言的那份。 */
  async _meteredChat(provider, messages, options, ctx) {
    const res = await provider.chat(messages, providerOptions(options));
    this._ledger(ctx, provider, options, {
      usage: res?.usage ? normalizeUsage(res.usage) : null,
      model: res?.model || null,
      inText: () => messagesText(messages),
      outText: () => `${typeof res?.content === 'string' ? res.content : ''}${toolCallsText(res?.toolCalls)}`,
    });
    return res;
  }

  /**
   * 一条 provider 流 + 记账：原样转发每一块，流收口（含中途 return / 抛错 / 中止）时把这一次的用量记一条。
   * 用量块按 usage-accumulator 合；一块都没有（gedo 车道缺省不报）就按消息与吐出来的字数估。
   */
  async *_meteredStream(provider, messages, options, ctx, source = null) {
    const acc = createUsageAccumulator();
    let out = '';
    let completed = false;
    try {
      for await (const chunk of (source || provider.chatStream(messages, providerOptions(options)))) {
        if (chunk?.type === 'usage') acc.add(chunk);
        else if (chunk?.type === 'text' && typeof chunk.text === 'string') out += chunk.text;
        else if (chunk?.type === 'tool_call') out += toolCallsText([chunk.toolCall]);
        yield chunk;
      }
      completed = true;
    } finally {
      let snap = acc.hasData() ? acc.snapshot() : null;
      // 中途停下（用户按停、断流、调用方不读了）：上游的输出计数只到最后一个用量事件（多半是开头那一个），已经流出来的字比它多——
      // 取两者大的（与旧的回合记账同一个口径：output = max(API 已到的计数, 文本粗估)）
      if (snap && !completed) snap = { ...snap, outputTokens: Math.max(Number(snap.outputTokens) || 0, estimateTokensFromText(out)) };
      // 没报用量、也一个字没吐（连不上、上游当场拒）：多半没开始算钱，不估
      if (snap || out) this._ledger(ctx, provider, options, {
        usage: snap,
        model: snap?.model || null,
        inText: () => messagesText(messages),
        outText: out,
      });
    }
  }

  /**
   * 本轮对话真正会执行的那个端点认不认图。
   *
   * **必须问「会执行的那个」而不是配置里的主端点**：断供模式下 getChatProvider
   * 返回的是本地 gedo，主备互切后也可能落到另一家。判错的后果不是报错而是
   * 沉默——图片被丢掉、模型照样回话（见 vision-support.mjs 抬头）。
   */
  chatSupportsVision() {
    const provider = this.getChatProvider();
    return !!provider?.supportsVision?.();
  }

  /**
   * Get the embedding provider (always OpenAI)
   */
  getEmbedProvider() {
    return this.providers.openai;
  }

  /**
   * Get a specific provider by name
   */
  getProvider(name) {
    return this._lane(name);
  }

  /**
   * Standard chat with automatic fallback
   * options.ledger / options.attribution：记账（./ledger.mjs）；_ctx 是 runTask 交进来的记账上下文（任务名），裸调用不给。
   */
  async chat(messages, options = {}, _ctx = null) {
    await guardOutbound();
    await this.warmOwnKeys();
    const ctx = _ctx || ledgerCtx(null, options);
    const primary = this.getChatProvider();
    if (!primary) {
      throw new Error(this._noProviderMessage());
    }

    try {
      const res = await this._meteredChat(primary, withDialect(messages, providerNameOf(primary), options), options, ctx);
      this._noteUsed(primary);
      return res;
    } catch (error) {
      console.error(`[LLMRouter] Primary chat failed (${this.primaryChat}):`, error.message);

      // Try fallback（断供模式下不再切到另一个外部厂商）
      const fallbackName = this.primaryChat === 'anthropic' ? 'openai' : 'anthropic';
      const fallback = isSovereignMode() ? null : this._lane(fallbackName);

      if (fallback && fallback !== primary) {
        console.log(`[LLMRouter] Falling back to ${fallbackName}`);
        const res = await this._meteredChat(fallback, withDialect(messages, fallbackName, options), options, ctx);
        this._noteUsed(fallback);
        return res;
      }

      throw error;
    }
  }

  /**
   * Streaming chat accumulated into a single string, returned as { content } —
   * same shape as chat(). Prefer this for long JSON generations: a non-streaming
   * request leaves the socket idle while the model generates, which a local proxy
   * drops ("other side closed"); streaming keeps bytes flowing so the LLM path runs.
   */
  async chatToText(messages, options = {}, _ctx = null) {
    await guardOutbound();
    let content = '';
    let stopReason = null;
    for await (const chunk of this.chatStream(messages, options, _ctx || ledgerCtx(null, options))) {
      if (chunk.type === 'text') content += chunk.text;
      else if (chunk.type === 'stop') stopReason = chunk.reason || null;
      else if (chunk.type === 'error') throw new Error(chunk.error || 'stream error');
    }
    // 停止原因与 chat() 同名同位（stopReason）：runTask 据此把「撞上限截断」与「格式写坏」分开报
    return stopReason ? { content, stopReason } : { content };
  }

  /**
   * 任务级路由（K4 · 实施方案 P1）
   *
   * 按任务注册表（tasks.mjs）选端点执行，带 schema 校验与降级链：
   *   runTask('memory.extract', messages) → { content, json?, provenance, ... }
   *
   * - route 中 'gedo' 直连自有模型端点；'primary' 走既有主/备链（保留互切）
   * - perceive 任务（有 outputSchema）：宽容解析 JSON + ajv 校验，
   *   失败同端点重试 1 次，再失败降级下一端点
   * - GEDO_SOVEREIGN_MODE=1：路由过滤为本地端点（断供演习）
   * - provenance：{ task, provider, model, ts }——写入 K2 的调用方应随数据落库
   * - opts.maxTokens：覆盖注册表的输出上限（抽取类按输入长度放宽，见 extract.service extractionMaxTokens）
   * - 结构化输出（ASSESSMENT §9 E5）：车道声明 supportsStructuredOutput()（目前只有 claude_fast）且任务在
   *   strict-schemas 注册表里有严格 schema 时，把它交给那条车道；opts.structured === false 时这一次不交
   *   （复盘带了目标 / 待办信号那几块：schema 装不下）。ajv 校验与宽容解析照旧在后面兜底
   */
  async runTask(taskId, messages, opts = {}) {
    const pinned = parseOwnKeyOpt(opts.ownKey);
    if (pinned) return this._runPinned(pinned, () => this._runTaskMeasured(taskId, messages, opts));
    return this._runTaskMeasured(taskId, messages, opts);
  }

  /**
   * 在钉死的钥匙模式里跑一次（opts.ownKey）。only：结果带 own_key / own_key_provider；钥匙的问题收成 OwnKeyUnavailable。
   * off：结果原样（Gedo 的钥匙）。
   */
  _runPinned(pinned, fn) {
    const state = { ...pinned, used: null };
    return ownKeyMode.run(state, async () => {
      if (pinned.mode !== 'only') return fn();
      let res;
      try {
        res = await fn();
      } catch (error) {
        throw ownKeyFailure(error, this._ownScope(), this.getChatProvider()?.ownKeyProvider || null);
      }
      const used = state.used;
      const provider = used?.ownKeyProvider || providerNameOf(used);
      return { ...res, own_key: true, own_key_provider: provider === 'unknown' ? null : provider };
    });
  }

  /** 记下这一次真正出站的 provider（只在钉了钥匙模式时记，给 own_key_provider 用）。 */
  _noteUsed(provider) {
    const st = ownKeyMode.getStore();
    if (st) st.used = provider;
  }

  async _runTaskMeasured(taskId, messages, opts = {}) {
    await guardOutbound();
    await this.warmOwnKeys();
    // 度量基线（§4.0）：LLM 调用归口计时。task 维度的次数/耗时是 chat TTFB
    // 分解（H9 cron-intent 等串行调用）与降级链退化的观测抓手。
    const _llmDone = Metrics.startTimer();
    try {
      return await this._runTaskInner(taskId, messages, opts);
    } finally {
      Metrics.incr(`llm_task_total{task="${taskId}"}`);
      Metrics.observeNamed('llm_task', _llmDone());
    }
  }

  /** 一次任务调用交给 provider 的 options：档位（lanes.mjs）< 注册表 < 调用方；opts.maxTokens 只认正数。 */
  _taskOptions(taskId, task, opts = {}) {
    // 档位（lanes.mjs）：任务定义自带 lane 的走那一档；注册表 / 调用方显式给的 options 仍可覆盖。
    // 深档没配置时 provider 会退回标准档，所以这里不用判。
    const taskLane = laneForTask(taskId);
    const options = { ...(taskLane ? { lane: taskLane } : {}), ...(task.options || {}), ...(opts.options || {}) };
    // 调用方按输入长度放宽输出上限（ASSESSMENT P7）：json 车道上的截断是静默的——长 JSON 断在一半
    // 被宽容解析吞掉，表现为「这轮什么都没抽到」。只认正数，其余照注册表。
    const maxTokensOverride = Math.floor(Number(opts.maxTokens));
    if (Number.isFinite(maxTokensOverride) && maxTokensOverride > 0) options.maxTokens = maxTokensOverride;
    return options;
  }

  /**
   * 一次任务调用的降级链：注册表 / env 的路由，依次过钉死车道、调用方收窄、断供、开源权重、视觉五道滤。
   * runTask 与 streamTask 共用；滤空的三种情形各报各的错。
   */
  _taskRoute(taskId, task, opts = {}) {
    let route = resolveRoute(taskId);
    // 钉死车道的任务（twin.render）：env 覆盖也改不了——专属模型的稿换一家写就不是你的专属模型了；
    // 降级到规格路由编排代码显式切换（另一套提示），不走这里的降级链。
    if (Array.isArray(task.pinnedLanes)) {
      route = route.filter(n => task.pinnedLanes.includes(n));
      if (route.length === 0) route = [...task.pinnedLanes];
    }
    // 调用方只能**收窄**路由、不能加车道：闸 7 要同一份规格分别跑两家，闸 1 的裁判不能是参赛那家。
    // 放在主权 / 开源权重两道滤之前，那两道照样生效。
    if (Array.isArray(opts.onlyLanes) || Array.isArray(opts.excludeLanes)) {
      const before = route;
      if (Array.isArray(opts.onlyLanes)) route = route.filter(n => opts.onlyLanes.includes(n));
      if (Array.isArray(opts.excludeLanes)) route = route.filter(n => !opts.excludeLanes.includes(n));
      if (route.length === 0) {
        throw new Error(`[runTask ${taskId}] no lane left after narrowing (${before.join(',')})`);
      }
    }
    if (isSovereignMode()) {
      route = route.filter(name => name !== 'primary' && this._lane(name)?.local);
      if (route.length === 0 && this.providers.gedo) route = ['gedo'];
    }
    // 产出进训练集的任务（任务定义 openWeightsOnly）：只留自有端点，env 覆盖也绕不过。
    // 滤空就报错——静默换一家发，等于把训练语料送进闭源模型、再把它的输出写进训练集。
    if (task.openWeightsOnly) {
      route = route.filter(name => name !== 'primary' && this._lane(name)?.local);
      if (route.length === 0) {
        throw new Error(`[runTask ${taskId}] open-weights-only task has no local endpoint configured`);
      }
    }
    // 视觉任务：不认图的端点直接从降级链里摘掉。
    // 不摘会怎样：OpenAI 兼容层多半 400（还能看见），本地 Ollama 则**静默丢图
    // 照常作答** —— 一条「成功」的返回，内容全是编的。宁可整条链走空报错。
    if (task.requiresVision) {
      const before = route;
      route = route.filter(name => {
        const p = name === 'primary' ? this.getChatProvider() : this._lane(name);
        return !!p?.supportsVision?.();
      });
      if (route.length === 0) {
        throw new Error(`[runTask ${taskId}] no vision-capable endpoint in route (${before.join(',')})`);
      }
    }
    return route;
  }

  async _runTaskInner(taskId, messages, opts = {}) {
    const task = getTask(taskId) || {};
    const options = this._taskOptions(taskId, task, opts);
    const route = this._taskRoute(taskId, task, opts);
    // 记账（./ledger.mjs）：每次 provider 调用一条，失败重试、schema 不过再问的那一次也算（钱已经花了）
    const ctx = ledgerCtx(taskId, opts, opts.options);

    const errors = [];
    for (const name of route) {
      const provider = name === 'primary' ? this.getChatProvider() : this._lane(name);
      if (!provider) {
        errors.push(`${name}: unavailable`);
        continue;
      }
      const maxAttempts = task.outputSchema ? 2 : 1;
      // 调用方自己记账（ledger: 'caller'）＝它记它**拿到手的那份** usage：流式聚合（viaText 走 chatToText）不交 usage，照记；
      // 拿到了却没交出去的（JSON 坏了 / schema 不过、重问那一次之前的）在 catch 里补记——钱已经花了
      const textCtx = ctx.caller ? { ...ctx, caller: false } : ctx;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let res = null;
        const viaText = name === 'primary' && !!task.viaText;
        try {
          // 'primary' 复用既有 chat() 以保留主/备互切；具名端点直连。
          // viaText 任务在 primary 车道改走流式聚合（长 JSON 经代理易断流）
          const strictSchema = name !== 'primary' && opts.structured !== false && provider.supportsStructuredOutput?.()
            ? strictSchemaFor(taskId) : null;
          const laneOptions = strictSchema ? { ...options, strictSchema } : options;
          res = name === 'primary'
            ? (viaText
              ? await this.chatToText(messages, options, textCtx)
              : await this.chat(messages, options, ctx))
            : await this._meteredChat(provider, withDialect(messages, name, options), laneOptions, ctx);
          if (name !== 'primary') this._noteUsed(provider);
          const provenance = {
            task: taskId,
            provider: name === 'primary' ? `primary(${this.primaryChat})` : name,
            model: provider.describe?.().model || 'unknown',
            ts: new Date().toISOString(),
          };
          if (task.outputSchema) {
            let json;
            try {
              json = parseJsonLoose(res.content);
            } catch (parseError) {
              // 撞了 maxTokens：解析报的是截断点上的「Expected ',' or '}'」或 empty content（推理把预算花光），
              // 看着像模型写坏了格式。把真正的原因写进报错，日志里一眼分得开（2026-10-19 夜间巩固查了一圈才认出来）。
              // JSON.parse 的报错里引用着一截模型输出（Node 20 起），而这条 message 会一路拼进
              // 「all routes failed」进日志：先把引用段抹掉（lib/log-snippet，DATA_SOVEREIGNTY §13.0 I5）。
              const parseMsg = sanitizeJsonErrorMessage(parseError.message);
              if (res.stopReason === 'length' || res.stopReason === 'max_tokens') {
                throw new Error(`truncated at maxTokens=${options.maxTokens ?? 'default'} (${parseMsg})`);
              }
              throw new Error(parseMsg);
            }
            const check = validateTaskOutput(taskId, json);
            if (!check.ok) throw new Error(`schema invalid: ${check.errors}`);
            return { ...res, json, provenance };
          }
          return { ...res, provenance };
        } catch (error) {
          errors.push(`${name}#${attempt}: ${error.message}`);
          if (ctx.caller && res && !viaText) {
            this._ledger(textCtx, provider, options, {
              usage: res.usage ? normalizeUsage(res.usage) : null,
              model: res.model || null,
              inText: () => messagesText(messages),
              outText: () => (typeof res.content === 'string' ? res.content : ''),
            });
          }
          // 拒答（claude_fast 抛 code 'refusal'）：同一段内容在同一条车道上再问一遍还是拒，直接换下一条车道
          if (error?.code === 'refusal') break;
        }
      }
    }
    throw new Error(`[runTask ${taskId}] all routes failed: ${errors.join(' | ')}`);
  }

  /**
   * 任务级**流式**路由（运行时契约 host.kernel.llm.stream 的底座，见 ./stream.mjs）：
   * 与 runTask 同一份注册表 / 同一条降级链，但吐的是 provider 的原始流块（text / thinking / tool_call / stop / usage / done /
   * error / aborted / activity …，形状见 anthropic.provider.chatStream）。
   *   · 'primary' 走 chatStream（保留主/备互切与方言）；具名车道直连它的 chatStream；
   *   · 一条车道在**还没吐出任何用户可见的东西**（text / tool_call）之前失败（抛或吐 error 块）就换下一条；已经有东西上线
   *     就照实吐 error——换车道会重复输出；aborted 原样透出并结束；
   *   · 全部车道都失败：最后吐一个 error 块（与 chatStream 同一口径，不抛）。
   * 不做 JSON 解析 / schema 校验（流式回合的产出是文字与工具调用，不是一份 JSON）；strictSchema 也不交（那是 chat() 的事）。
   */
  async *streamTask(taskId, messages, opts = {}) {
    await guardOutbound();
    await this.warmOwnKeys();
    const task = getTask(taskId) || {};
    const options = this._taskOptions(taskId, task, opts);
    const route = this._taskRoute(taskId, task, opts);
    const ctx = ledgerCtx(taskId, opts, opts.options);

    const errors = [];
    for (const name of route) {
      const provider = name === 'primary' ? null : this._lane(name);
      if (name !== 'primary' && !provider) { errors.push(`${name}: unavailable`); continue; }
      if (name !== 'primary' && typeof provider.chatStream !== 'function') { errors.push(`${name}: no streaming`); continue; }
      // 'primary' 交给 chatStream：没有主端点时它自己会吐 own_key 口径的报错块
      const source = name === 'primary'
        ? this.chatStream(messages, options, ctx)
        : this._meteredStream(provider, withDialect(messages, name, options), options, ctx);
      let emitted = false;
      let laneError = null;
      try {
        for await (const chunk of source) {
          if (chunk.type === 'aborted') { yield chunk; return; }
          if (chunk.type === 'error') { laneError = chunk.error || 'stream error'; break; }
          if (chunk.type === 'text' || chunk.type === 'tool_call') emitted = true;
          yield chunk;
        }
      } catch (error) {
        laneError = error?.message || String(error);
      }
      if (!laneError) return;
      errors.push(`${name}: ${laneError}`);
      if (emitted) { yield { type: 'error', error: laneError }; return; }
      console.error(`[LLMRouter] streamTask ${taskId}: lane ${name} failed before any output (${laneError})`);
    }
    yield { type: 'error', error: `[streamTask ${taskId}] all routes failed: ${errors.join(' | ')}` };
  }

  // ── Batch（Gedo 分身世界连夜走的那一步；没人等着的活才用）──────────────────────────
  // 只有主车道认得 Batch 时才交；别的车道（断供、开源权重、钉死车道、视觉）一律回 null，调用方照实时走。
  // 结果过与 runTask 同一道 JSON 解析与 schema 校验。

  /** @returns {Promise<{ batch_id: string, custom_id: string, model: string } | null>} */
  async submitTaskBatch(taskId, messages, opts = {}) {
    const pinned = parseOwnKeyOpt(opts.ownKey);
    // 只用你的钥匙：不走 Batch（同自带密钥，见下）；off：在钉死的模式里交（不认请求上下文里那个人的钥匙）
    if (pinned?.mode === 'only') return null;
    if (pinned) return ownKeyMode.run({ ...pinned, used: null }, () => this._submitTaskBatch(taskId, messages, opts));
    return this._submitTaskBatch(taskId, messages, opts);
  }

  async _submitTaskBatch(taskId, messages, opts = {}) {
    await guardOutbound();
    const task = getTask(taskId) || {};
    if (Array.isArray(task.pinnedLanes) || task.openWeightsOnly || task.requiresVision || isSovereignMode()) return null;
    // 自带密钥：Batch 挂在那一把钥匙的账号下，收的时候钥匙可能已经换了 / 删了——照实时走
    if (this._ownScope()) return null;
    const route = resolveRoute(taskId);
    if (route[0] !== 'primary') return null;
    const provider = this.getChatProvider();
    if (!provider?.supportsBatch?.()) return null;
    const taskLane = laneForTask(taskId);
    const options = providerOptions({ ...(taskLane ? { lane: taskLane } : {}), ...(task.options || {}), ...(opts.options || {}) });
    const customId = `t_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const { batch_id, models } = await provider.submitBatch([
      { custom_id: customId, messages: withDialect(messages, providerNameOf(provider), options), options },
    ]);
    return { batch_id, custom_id: customId, model: models?.[customId] || provider.describe?.().model || 'unknown' };
  }

  /**
   * @param {{ batch_id: string, custom_id: string, model?: string }} ref
   * @returns {Promise<{ status: 'pending' } | { status: 'failed', error: string } | { status: 'done', res: object }>}
   */
  async collectTaskBatch(taskId, ref, opts = {}) {
    const pinned = parseOwnKeyOpt(opts.ownKey);
    if (pinned) return ownKeyMode.run({ ...pinned, used: null }, () => this._collectTaskBatch(taskId, ref, opts));
    return this._collectTaskBatch(taskId, ref, opts);
  }

  async _collectTaskBatch(taskId, ref, opts = {}) {
    await guardOutbound();
    const task = getTask(taskId) || {};
    const provider = this.getChatProvider();
    if (!provider?.batchStatus) return { status: 'failed', error: 'no_batch_provider' };
    const st = await provider.batchStatus(ref.batch_id);
    if (st.status !== 'ended') return { status: 'pending' };
    const r = await provider.batchResult(ref.batch_id, ref.custom_id);
    if (!r.ok) return { status: 'failed', error: r.error };
    // 收回来的这一条照样是一次真花了钱的调用（Batch 半价，sink 按 batch 折）；记在收的那一刻
    this._ledger(ledgerCtx(taskId, opts, opts.options), provider, { model: ref.model }, {
      usage: r.res?.usage ? normalizeUsage(r.res.usage) : null,
      model: ref.model || null,
      outText: () => (typeof r.res?.content === 'string' ? r.res.content : ''),
      batch: true,
    });
    const provenance = { task: taskId, provider: `primary(${this.primaryChat})`, model: ref.model || 'unknown', ts: new Date().toISOString(), batch: true };
    if (task.outputSchema) {
      const json = parseJsonLoose(r.res.content);
      const check = validateTaskOutput(taskId, json);
      if (!check.ok) return { status: 'failed', error: 'schema_invalid' };
      return { status: 'done', res: { ...r.res, json, provenance } };
    }
    return { status: 'done', res: { ...r.res, provenance } };
  }

  /**
   * Streaming chat with automatic fallback
   */
  async *chatStream(messages, options = {}, _ctx = null) {
    await guardOutbound();
    await this.warmOwnKeys();
    const ctx = _ctx || ledgerCtx(null, options);
    const own = this._ownScope();
    const primary = this.getChatProvider();
    if (!primary) {
      yield { type: 'error', error: this._noProviderMessage() };
      return;
    }

    // 构建 fallback 链：按优先级尝试所有可用 provider（排除 primary）
    // 断供模式下仅用 gedo；否则按 primaryChat 决定 fallback 顺序
    // 钉了「只用你的」：断供兜底的本地 gedo 也不算，只在他自己的两家之间换
    const pinnedOnly = ownKeyMode.getStore()?.mode === 'only';
    const fallbackChain = isSovereignMode() && !pinnedOnly
      ? (this.providers.gedo ? ['gedo'] : [])
      : own
        ? ['anthropic', 'openai'].filter(n => own.providers[n] && own.providers[n] !== primary)
        : this._buildFallbackChain();

    // A provider signals failure two ways: by throwing, OR by yielding an
    // { type:'error' } chunk (its internal catch swallows the throw). Handle
    // both. Only fall back when nothing user-visible has been emitted yet —
    // once text/tool_call is on the wire, switching providers would duplicate
    // output, so we surface the error instead.
    let emitted = false;
    let primaryError = null;
    try {
      for await (const chunk of this._meteredStream(primary, withDialect(messages, providerNameOf(primary), options), options, ctx)) {
        // A deliberate Stop must never fail over to the other provider — that
        // would launch a second, un-aborted request against the same history,
        // exactly the cost/latency leak Stop exists to prevent. Short-circuit
        // ahead of the generic error handling below.
        if (chunk.type === 'aborted') { yield chunk; return; }
        if (chunk.type === 'error') { primaryError = chunk.error || 'stream error'; break; }
        if (chunk.type === 'text' || chunk.type === 'tool_call') emitted = true;
        yield chunk;
      }
    } catch (error) {
      primaryError = error?.message || String(error);
    }

    if (!primaryError) { this._noteUsed(primary); return; } // primary finished cleanly

    console.error(`[LLMRouter] Primary stream failed (${this.primaryChat}): ${primaryError}`);

    // 依次尝试 fallback 链中的 provider，直到有一个成功或全部失败
    if (!emitted) {
      for (const fbName of fallbackChain) {
        const fbProvider = own && (pinnedOnly || !isSovereignMode()) ? own.providers[fbName] : this.providers[fbName];
        if (!fbProvider) continue;
        console.log(`[LLMRouter] Stream falling back to ${fbName}`);
        let fbError = null;
        try {
          for await (const chunk of this._meteredStream(fbProvider, withDialect(messages, fbName, options), options, ctx)) {
            if (chunk.type === 'aborted') { yield chunk; return; }
            if (chunk.type === 'error') { fbError = chunk.error || 'stream error'; break; }
            yield chunk;
          }
        } catch (error) {
          fbError = error?.message || String(error);
        }
        // 该 fallback 成功完成，不再尝试其他
        if (!fbError) { this._noteUsed(fbProvider); return; }
        console.error(`[LLMRouter] Fallback ${fbName} also failed: ${fbError}`);
      }
    }

    // 所有 provider 都失败了，返回最后的错误
    yield { type: 'error', error: primaryError };
  }

  /**
   * 构建对话流的 fallback provider 链（排除 primaryChat）。
   * 优先级：anthropic > openai > bailian。
   *
   * **本地 gedo 车道不进对话兜底**（2026-09-27 撤下）。它是断供兜底 —— 断供模式下 getChatProvider
   * 直接就是它、兜底链也只有它（见 chatStream），与这里无关 —— 不是对话的备胎。生产上它是 CPU 跑的
   * qwen3.5:9b：一轮对话的提示约 6k token，prefill 在 8 核上就要 8 分钟，
   * 机器现在只剩 2 核，且它不认图。OpenAI 兜底一失手就掉到它身上，用户面对的是十几分钟一个字不出的
   * 「卡死」，同时两个核被占满、拖慢所有人（09-27 反馈板那条带图消息）。
   * @author zhaoliang
   * @date 2026-08-06
   * @returns {string[]} provider 名称数组，按尝试顺序排列
   */
  _buildFallbackChain() {
    // 所有已初始化的 provider 名称（cheap / claude_fast 是任务车道、gedo 是断供车道、twin 是某一个人的专属模型，都不当对话备胎）
    // 所在地不在名单里的外部车道也不当备胎（否则主车道刚按地区换掉，出错时又兜回了它）
    const available = Object.keys(this.providers).filter(n => n !== this.primaryChat && !TASK_ONLY_LANES.has(n) && !this._regionBlocked(n));
    // fallback 优先级：anthropic > openai > bailian
    // （primaryChat 已被过滤，所以这里按通用优先级排序）
    const priority = ['anthropic', 'openai', 'bailian'];
    // 按优先级排序，未在 priority 中的排在最后
    return available.sort((a, b) => {
      const ia = priority.indexOf(a);
      const ib = priority.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
  }

  /**
   * Chat with tool results
   */
  async chatWithToolResults(messages, toolResults, options = {}) {
    await guardOutbound();
    await this.warmOwnKeys();
    const primary = this.getChatProvider();
    if (!primary) {
      throw new Error(this._noProviderMessage());
    }
    const res = await primary.chatWithToolResults(messages, toolResults, providerOptions(options));
    this._ledger(ledgerCtx(null, options), primary, options, {
      usage: res?.usage ? normalizeUsage(res.usage) : null,
      model: res?.model || null,
      inText: () => `${messagesText(messages)}${JSON.stringify(toolResults ?? '')}`,
      outText: () => `${typeof res?.content === 'string' ? res.content : ''}${toolCallsText(res?.toolCalls)}`,
    });
    return res;
  }

  /**
   * Streaming with tool results
   */
  async *chatStreamWithToolResults(messages, toolResults, options = {}) {
    await guardOutbound();
    await this.warmOwnKeys();
    const primary = this.getChatProvider();
    if (!primary) {
      yield { type: 'error', error: this._noProviderMessage() };
      return;
    }
    yield* this._meteredStream(primary, [...(Array.isArray(messages) ? messages : []), { role: 'user', content: JSON.stringify(toolResults ?? '') }],
      options, ledgerCtx(null, options), primary.chatStreamWithToolResults(messages, toolResults, providerOptions(options)));
  }

  /**
   * Generate embeddings (always uses OpenAI)
   * 一次请求记一行成本（ledger.meterEmbedding，12-18）：用量取 provider 经 onUsage 交回的，没交按字数估。失败的请求不记。
   */
  async embed(text) {
    const provider = this.getEmbedProvider();
    if (!provider) {
      throw new Error('No embedding provider available (need OpenAI)');
    }
    let usage = null;
    const vec = await provider.embed(text, { onUsage: (u) => { usage = u; } });
    this._meterEmbed(provider, [text], usage);
    return vec;
  }

  /**
   * Batch embeddings
   * 一批是一次请求、记一行（不按条数）。
   */
  async embedBatch(texts) {
    const provider = this.getEmbedProvider();
    if (!provider) {
      throw new Error('No embedding provider available (need OpenAI)');
    }
    let usage = null;
    const vecs = await provider.embedBatch(texts, { onUsage: (u) => { usage = u; } });
    this._meterEmbed(provider, texts, usage);
    return vecs;
  }

  /** 嵌入的成本行：记账出错绝不连累调用方 */
  _meterEmbed(provider, texts, usage) {
    try {
      const model = provider.describe?.()?.embedModel || provider.embedModel || null;
      meterEmbedding({ provider: 'openai', model, texts, usage });
    } catch { /* 记账不连累嵌入 */ }
  }

  /**
   * Check if any provider is available
   */
  isAvailable() {
    // 专属模型端点不算「有模型可用」：它只替某一个人成文，撑不起任何别的调用
    return Object.keys(this.providers).some(n => n !== 'twin');
  }

  /**
   * Get status of all providers
   */
  getStatus() {
    const models = {};
    for (const [name, provider] of Object.entries(this.providers)) {
      const d = provider.describe?.();
      if (d) models[name] = d;
    }
    return {
      available: this.isAvailable(),
      primaryChat: this.primaryChat,
      providers: Object.keys(this.providers),
      models,
      keys: {
        anthropic: !!resolveApiKey('ANTHROPIC_API_KEY'),
        openai: !!resolveApiKey('OPENAI_API_KEY'),
        gedo: !!(process.env.GEDO_LLM_BASE_URL || '').trim(),
        bailian: !!resolveApiKey('BAILIAN_API_KEY'),
        cheap: !!this.providers.cheap,
      },
      sovereign: isSovereignMode(),
      // 不支持地区的请求换去哪条车道（./regions.mjs）；没配就是 null（照旧走外部车道）
      region_fallback: this.providers[REGION_FALLBACK_LANE] ? REGION_FALLBACK_LANE : null,
      hint: this.isAvailable()
        ? null
        : 'Create services/backend-api/.env with ANTHROPIC_API_KEY=... then restart via npm run dev',
    };
  }
}

// Singleton instance
let _router = null;

export function getLLMRouter(config) {
  if (!_router || config) {
    _router = new LLMRouter(config || {});
  }
  return _router;
}

export default { LLMRouter, getLLMRouter };
