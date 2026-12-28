// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 第三方模型接入里跟「模型名」和「报错」有关的纯函数。零依赖，不出网。
 *
 * 平台上的模型名带厂商前缀和小数点（`anthropic/claude-sonnet-5.5`、`openai/gpt-6-sol`），而 lanes.mjs / openai-model-quirks.mjs
 * 按官方写法认（`sonnet-5-5`、`^gpt-6`）。直接拿平台名去判会全部认错：Claude 收到它不收的强制 tool_choice，GPT-6 收到它不收的
 * max_tokens。所以判据一律先过 canonicalModelName；**发给平台的仍是原名**（换回去的那一步在 llm/connection-transport.mjs）。
 */

/** 平台的模型名 → 判据用的名字。 */
export function canonicalModelName(raw) {
  let m = String(raw || '').trim().toLowerCase().replace(/^~/, '');
  m = m.slice(m.lastIndexOf('/') + 1);                 // 厂商前缀（可能不止一段）
  m = m.replace(/[:@].*$/, '');                        // :batch、:free、@us-east-1
  if (m.includes('claude')) m = m.replace(/^.*?(claude)/, '$1').replace(/(\d)\.(\d)/g, '$1-$2');
  return m;
}

export const isClaudeName = (raw) => canonicalModelName(raw).startsWith('claude');

/**
 * 接入出错的枚举码。客户端只收到 `own_key_<码>`，上游的原文不出进程（自定义地址时那是读别人响应的通道）。
 */
export const CONNECTION_ERROR_CODES = Object.freeze([
  'rejected', 'no_credit', 'model_not_found', 'rate_limited', 'blocked_address', 'unreachable', 'upstream_error', 'bad_request', 'paused',
]);

/** 上游的一次 HTTP 失败 → 码。text 是响应正文（只在这里看一眼，不往外传）。各平台的口径见计划文档「报错」一节。 */
export function classifyConnectionFailure(status, text = '') {
  const s = Number(status) || 0;
  const t = String(text || '').slice(0, 4000);
  if (s === 402 || s === 412) return 'no_credit';
  if (/insufficient_(user_)?quota|credit balance is too low|exceeded your current quota|billing_hard_limit|insufficient[_ ](credits|balance|funds)|余额不足/i.test(t)) return 'no_credit';
  if (s === 429) return 'rate_limited';
  if (s === 404 || /\b20012\b|model_not_found|model[^.\n]{0,80}(does not exist|not found|not exist)|no available channel for model|模型不存在/i.test(t)) return 'model_not_found';
  if (s === 401 || s === 403) return 'rejected';
  if (s >= 500 || s === 408) return 'upstream_error';
  if (s >= 300 && s < 400) return 'blocked_address';   // 不跟跳转
  if (s >= 400) return 'bad_request';
  return 'upstream_error';
}

/** 报错文字里的码（`own_key_no_credit`，前后可能有 SDK 加的状态码）。没有回 null。 */
export function connectionErrorCode(e) {
  const m = /own_key_([a-z_]+)/.exec(String(e?.message || e || ''));
  return m && CONNECTION_ERROR_CODES.includes(m[1]) ? m[1] : null;
}

/** 一次调用花了多少美元：平台回的实际花费 → 平台列表的单价 × 用量 → 不知道（null，不拿别家的价猜）。 */
export function connectionCostUsd(usage, prices = null) {
  if (!usage || typeof usage !== 'object') return null;
  if (typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0) return usage.cost;
  const ok = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (!prices || !ok(prices.input) || !ok(prices.output)) return null;
  const n = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
  const openai = usage.prompt_tokens != null || usage.completion_tokens != null;
  const read = n(openai ? usage.prompt_tokens_details?.cached_tokens : usage.cache_read_input_tokens);
  const write = openai ? 0 : n(usage.cache_creation_input_tokens);
  const input = openai ? Math.max(0, n(usage.prompt_tokens) - read) : n(usage.input_tokens);
  const output = n(openai ? usage.completion_tokens : usage.output_tokens);
  const readPrice = ok(prices.cache_read) ? prices.cache_read : prices.input;
  const writePrice = ok(prices.cache_write) ? prices.cache_write : prices.input;
  return (input * prices.input + output * prices.output + read * readPrice + write * writePrice) / 1e6;
}

/** 端口：443（没写）或 1024 以上。1024 以下的别的端口没有正常的模型接口，只会被拿来探别人的服务。 */
export const connectionPortAllowed = (port) => port === '' || port === '443' || Number(port) >= 1024;
