// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 第三方模型接入的传输层：一个交给 OpenAI / Anthropic SDK 的 `fetch`。SDK 和两个 provider 照旧拼请求、解析流；
 * 「对面不是官方接口」这件事全在这一层处理：
 *
 *   出去：只带白名单里的请求头（SDK 会自动带上环境变量里的组织号、令牌和机器信息，那些是 Gedo 的）；模型名换回平台原名；
 *         删掉只有官方接口认的字段；思考内容按平台的要求带回去；
 *   连接：guardedFetch（拨号时校验地址）、只许 https、不跟跳转、只许 443 和 1024 以上的端口、有时限和大小上限；
 *   回来：失败一律换成 `own_key_<码>`（上游的原文不进日志、不给客户端）；流中途的错误也一样；算出这次花了多少。
 *
 * 参数怪癖（max_tokens / temperature / 带工具关推理…）在这里自学，**只记在这一条接入上**：openai-model-quirks 的学习表是
 * 全进程按模型名共用的，让用户填的地址往里写，等于让它改 Gedo 自己车道的参数。
 */
import { guardedFetch, egressPolicyFromEnv } from '../platform/guarded-egress.mjs';
import { classifyEgressError } from '../contract/egress-error.mjs';
import { classifyConnectionFailure, connectionCostUsd, connectionPortAllowed } from '../contract/model-connection.mjs';

export const TRANSPORT_LIMITS = Object.freeze({
  errorBytes: 16 * 1024, bodyBytes: 24 * 1024 * 1024, headersMs: 120_000, idleMs: 120_000, totalMs: 15 * 60_000, reasoningEntries: 200, quirkRetries: 4,
});

const errorBody = (code) => JSON.stringify({ type: 'error', error: { type: 'connection_error', code: `own_key_${code}`, message: `own_key_${code}` } });
const STATUS_OF = { rejected: 401, no_credit: 402, model_not_found: 404, rate_limited: 429, blocked_address: 400, bad_request: 400, unreachable: 502, upstream_error: 502, paused: 503 };
const errorResponse = (code) => new Response(errorBody(code), { status: STATUS_OF[code] || 502, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } });

/** 从 400 的正文里认出「这个字段不收」，回这条接入要记的怪癖。只认很具体的说法。 */
function quirkOf(text, body) {
  const t = String(text || '');
  if (body.max_tokens != null && /max_completion_tokens/i.test(t)) return 'completion_tokens';
  if (body.temperature != null && /temperature/i.test(t)) return 'no_temperature';
  if (body.stream_options && /stream_options|include_usage/i.test(t)) return 'no_stream_options';
  if (body.response_format && /response_format|json_object|json mode/i.test(t)) return 'no_response_format';
  if (body.reasoning_effort != null && /reasoning/i.test(t)) return 'no_reasoning_effort';
  if (body.tool_choice && body.tool_choice !== 'auto' && body.tool_choice?.type !== 'auto' && /tool_choice/i.test(t)) return 'auto_tool_choice';
  if (body.output_config && /output_config|effort/i.test(t)) return 'no_output_config';
  if (body.thinking && /thinking/i.test(t)) return 'no_thinking';
  return null;
}

function applyQuirks(body, quirks, protocol) {
  if (quirks.has('completion_tokens') && body.max_tokens != null) { body.max_completion_tokens = body.max_tokens; delete body.max_tokens; }
  if (quirks.has('no_temperature')) delete body.temperature;
  if (quirks.has('no_stream_options')) delete body.stream_options;
  if (quirks.has('no_response_format')) delete body.response_format;
  if (quirks.has('no_reasoning_effort')) delete body.reasoning_effort;
  if (quirks.has('no_output_config')) delete body.output_config;
  if (quirks.has('no_thinking')) { delete body.thinking; body.messages = dropThinking(body.messages, body.messages.length); }
  if (quirks.has('auto_tool_choice') && body.tool_choice) body.tool_choice = protocol === 'anthropic' ? { type: 'auto' } : 'auto';
  return body;
}

const isThinking = (b) => b?.type === 'thinking' || b?.type === 'redacted_thinking';
/** 前 upto 条消息里的思考块去掉（去完空了的那条留一个空格文字块，消息不能是空的）。 */
function dropThinking(messages, upto) {
  return messages.map((m, i) => {
    if (i >= upto || m.role !== 'assistant' || !Array.isArray(m.content) || !m.content.some(isThinking)) return m;
    const content = m.content.filter((b) => !isThinking(b));
    return { ...m, content: content.length ? content : [{ type: 'text', text: ' ' }] };
  });
}

/** 这一轮从哪条消息开始：最后一条不是工具结果的用户消息。思考块只在这一轮之内带回去。 */
function turnStart(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    if (Array.isArray(m.content) && m.content.some((b) => b?.type === 'tool_result')) continue;
    return i;
  }
  return 0;
}

function stripCacheTtl(node) {
  if (Array.isArray(node)) return node.map(stripCacheTtl);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'input') out[k] = v;                                        // 工具参数是用户的数据，不碰
    else if (k === 'cache_control' && v?.ttl) out[k] = { type: v.type };
    else out[k] = stripCacheTtl(v);
  }
  return out;
}

/** 只有官方接口认的字段在这里去掉：拒答兜底、思考绑定声明、上下文清理、一小时缓存（各平台收不收都没核实过）。 */
function prepareAnthropic(body) {
  delete body.fallbacks;
  delete body.context_management;
  if (body.thinking?.block_binding) { const { block_binding: _b, ...rest } = body.thinking; body.thinking = rest; }
  // 不能声明「对不上就丢」，那就自己丢：以前几轮的思考块不带（历史可能被改过，带着会整个 400）
  body.messages = dropThinking(body.messages || [], turnStart(body.messages || []));
  for (const k of ['system', 'messages', 'tools']) if (Array.isArray(body[k])) body[k] = stripCacheTtl(body[k]);
  return body;
}

function prepareOpenAI(body, { platform, caps, reasoning }) {
  if (body.response_format && caps?.json !== true) delete body.response_format;   // 没说支持就不带，提示词里已经要 JSON、后面有宽容解析
  if (platform === 'openrouter' && body.reasoning_effort != null) { body.reasoning = { effort: body.reasoning_effort }; delete body.reasoning_effort; }
  body.messages = (body.messages || []).map((m) => {
    const kept = m.role === 'assistant' && m.tool_calls?.length ? reasoning.get(m.tool_calls[0].id) : null;
    return kept ? { ...m, ...kept } : m;
  });
  return body;
}

const goodJson = (s) => { try { JSON.parse(s || '{}'); return true; } catch { return false; } };

/** 收齐一次回复里的思考内容：DeepSeek 用 reasoning_content、OpenRouter 用 reasoning_details，带工具续轮时要原样带回。 */
function reasoningCollector(store, limit) {
  let content = ''; const details = []; let firstCall = null;
  return {
    add(d) {
      if (typeof d?.reasoning_content === 'string') content += d.reasoning_content;
      if (Array.isArray(d?.reasoning_details)) details.push(...d.reasoning_details);
      const id = d?.tool_calls?.find((c) => c?.id)?.id;
      if (!firstCall && id) firstCall = id;
    },
    done() {
      if (!firstCall || (!content && !details.length)) return;
      store.set(firstCall, { ...(content ? { reasoning_content: content } : {}), ...(details.length ? { reasoning_details: details } : {}) });
      while (store.size > limit) store.delete(store.keys().next().value);
    },
  };
}

function withCost(usage, prices) {
  const cost = connectionCostUsd(usage, prices);
  return cost == null ? usage : { ...usage, own_cost_usd: cost };
}

/** SSE 的一条 data → 改过的 data（字符串）。state 随这一次流。 */
function rewriteEvent(data, st) {
  if (data === '[DONE]') { st.ended = true; return data; }
  let ev;
  try { ev = JSON.parse(data); } catch { st.failed = true; return errorBody('upstream_error'); }
  if (!ev || typeof ev !== 'object') return null;
  if (ev.error) {
    st.failed = true;
    const inner = typeof ev.error === 'object' ? ev.error : {};
    return errorBody(classifyConnectionFailure(Number(inner.code) || 0, JSON.stringify(ev.error)));
  }
  if (st.protocol === 'anthropic') {
    if (ev.type === 'message_start' && ev.message?.usage) st.usage = { ...ev.message.usage };
    if (ev.type === 'message_delta' && ev.usage) {
      for (const [k, v] of Object.entries(ev.usage)) if (v != null) st.usage[k] = v;
      ev.usage = { ...ev.usage, ...withCost(st.usage, st.prices) };
    }
    if (ev.type === 'message_stop') st.ended = true;
    return JSON.stringify(ev);
  }
  if (!Array.isArray(ev.choices)) ev.choices = [];
  const c = ev.choices[0];
  if (c?.delta) {
    st.reasoning.add(c.delta);
    if (c.delta.tool_calls?.length) st.sawTool = true;
  }
  if (c?.finish_reason) {
    if (c.finish_reason === 'error') { st.failed = true; return errorBody('upstream_error'); }
    if (c.finish_reason === 'stop' && st.sawTool) c.finish_reason = 'tool_calls';   // 有的平台调了工具也报 stop
    st.ended = true;
  }
  if (ev.usage) ev.usage = withCost(ev.usage, st.prices);
  return JSON.stringify(ev);
}

/** 上游的响应体 → 按时限和大小读。idle：两块之间最多等多久。 */
async function* readLimited(body, { limits, signal, startedAt }) {
  const reader = body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const wait = Math.min(limits.idleMs, limits.totalMs - (Date.now() - startedAt));
      let timer;
      const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), Math.max(0, wait)); });
      let r;
      try { r = await Promise.race([reader.read(), timeout]); } finally { clearTimeout(timer); }
      if (r.done) return;
      bytes += r.value.byteLength;
      if (bytes > limits.bodyBytes) throw new Error('response too large');
      yield r.value;
      if (signal?.aborted) return;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function readText(res, ctx) {
  if (!res.body) return '';
  const dec = new TextDecoder();
  let out = '';
  for await (const chunk of readLimited(res.body, ctx)) out += dec.decode(chunk, { stream: true });
  return out + dec.decode();
}

function rewriteStream(res, ctx, st) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  async function* lines() {
    let buf = '';
    for await (const chunk of readLimited(res.body, ctx)) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { yield buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); }
    }
    if (buf) yield buf;
  }
  // Anthropic 的 SDK 按 event 名认错误；OpenAI 的看 data.error。两种都给全
  const fail = (body) => enc.encode(`event: error\ndata: ${body}\n\n`);
  async function* out() {
    let event = null;
    try {
      for await (const line of lines()) {
        if (line.startsWith('event:')) { event = line.slice(6).trim(); continue; }
        if (!line.startsWith('data:')) continue;                         // 注释（保活）、空行、id
        const data = rewriteEvent(line.slice(5).trim(), st);
        if (st.failed) { ctx.onError(/own_key_([a-z_]+)/.exec(data)[1]); yield fail(data); return; }
        if (data != null) yield enc.encode(`${event && st.protocol === 'anthropic' ? `event: ${event}\n` : ''}data: ${data}\n\n`);
        event = null;
      }
      // 没有收尾就断了：不能当成正常说完
      if (!st.ended && !ctx.signal?.aborted) { ctx.onError('upstream_error'); yield fail(errorBody('upstream_error')); return; }
      st.reasoning?.done();
    } catch {
      if (ctx.signal?.aborted) return;
      ctx.onError('unreachable');
      yield fail(errorBody('unreachable'));
    }
  }
  return new Response(ReadableStream.from(out()), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/**
 * @param {object} o
 * @param {'openai'|'anthropic'} o.protocol
 * @param {string} o.platform      'openrouter' / 'vercel' / … / 'custom'
 * @param {string} o.apiKey
 * @param {string} o.model         发给平台的原名
 * @param {{ json?: boolean, reasoning?: boolean }} [o.caps]
 * @param {{ input: number, output: number, cache_read?: number, cache_write?: number }|null} [o.prices] 美元 / 百万 token
 * @param {(code: string) => void} [o.onError]
 * @param {() => object} [o.policy]       出站策略（缺省读环境变量，不放行内网）
 * @param {object} [o.egress]             交给 guardedFetch 的其余选项（测试传 fetchImpl / dnsLookup；开发机传 proxyUrl）
 */
export function createConnectionFetch({ protocol, platform, apiKey, model, caps = {}, prices = null, onError = () => {}, policy = () => egressPolicyFromEnv(process.env), egress = {}, limits: over = {} }) {
  const limits = { ...TRANSPORT_LIMITS, ...over };
  const quirks = new Set();
  const reasoning = new Map();
  const note = (code) => { try { onError(code); } catch { /* 记状态不连累这次调用 */ } };
  const refuse = (code) => { note(code); return errorResponse(code); };

  const headersFor = () => ({
    'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': 'Mozilla/5.0 (compatible; api-client)',
    ...(protocol === 'anthropic' ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } : {}),
    // 预置平台的 Messages 接口两种写法都收；自定义的 Anthropic 兼容地址只给 x-api-key
    ...(protocol === 'openai' || platform !== 'custom' ? { authorization: `Bearer ${apiKey}` } : {}),
  });

  return async function connectionFetch(input, init = {}) {
    const url = new URL(typeof input === 'object' && 'url' in input ? input.url : String(input));
    if (url.protocol !== 'https:' || !connectionPortAllowed(url.port)) return refuse('blocked_address');
    const signal = init.signal ?? null;
    const startedAt = Date.now();
    const ctx = { limits, signal, startedAt, onError: note };
    const source = typeof init.body === 'string' ? JSON.parse(init.body) : null;

    for (let attempt = 0; ; attempt += 1) {
      let body = null;
      if (source) {
        body = { ...source, model };
        body = protocol === 'anthropic' ? prepareAnthropic(body) : prepareOpenAI(body, { platform, caps, reasoning });
        body = applyQuirks(body, quirks, protocol);
      }
      let res;
      // 只管「等响应头」这一段：拿到就撤（AbortSignal.timeout 撤不掉，会把后面的长流一起掐断）
      const waiting = new AbortController();
      const headerTimer = setTimeout(() => waiting.abort(), limits.headersMs);
      try {
        res = await guardedFetch(url, {
          method: body ? 'POST' : 'GET', headers: headersFor(), redirect: 'manual', ...(body ? { body: JSON.stringify(body) } : {}),
          signal: signal ? AbortSignal.any([signal, waiting.signal]) : waiting.signal,
        }, { ...egress, policy: policy(), requireHttps: true, maxRedirects: 0 });
      } catch (e) {
        if (signal?.aborted) throw e;                                      // 用户按了停：SDK 认得，照旧当中止
        return refuse(classifyEgressError(e) === 'blocked_address' ? 'blocked_address' : 'unreachable');
      } finally {
        clearTimeout(headerTimer);
      }
      if (!res.ok) {
        const text = await readText(res, { ...ctx, limits: { ...limits, bodyBytes: limits.errorBytes, idleMs: 10_000 } }).catch(() => '');
        const quirk = body && (res.status === 400 || res.status === 422) ? quirkOf(text, body) : null;
        if (quirk && !quirks.has(quirk) && attempt < limits.quirkRetries) { quirks.add(quirk); continue; }
        return refuse(classifyConnectionFailure(res.status, text));
      }
      if (body?.stream) {
        if (!/text\/event-stream/i.test(res.headers.get('content-type') || '') || !res.body) { res.body?.cancel?.().catch(() => {}); return refuse('upstream_error'); }
        return rewriteStream(res, ctx, { protocol, prices, usage: {}, reasoning: reasoningCollector(reasoning, limits.reasoningEntries), ended: false, failed: false, sawTool: false });
      }
      let json;
      try { json = JSON.parse(await readText(res, ctx)); } catch (e) {
        if (signal?.aborted) throw e;
        return refuse(e instanceof SyntaxError ? 'upstream_error' : 'unreachable');
      }
      if (body) {
        if (json?.error) return refuse(classifyConnectionFailure(Number(json.error.code) || 0, JSON.stringify(json.error)));
        if (protocol === 'openai') {
          const msg = json?.choices?.[0]?.message;
          if (!msg) return refuse('upstream_error');
          for (const tc of msg.tool_calls || []) if (tc.function && !goodJson(tc.function.arguments)) tc.function.arguments = '{}';
          const collector = reasoningCollector(reasoning, limits.reasoningEntries);
          collector.add(msg); collector.done();
        } else if (!Array.isArray(json?.content)) return refuse('upstream_error');
        if (json.usage) json.usage = withCost(json.usage, prices);
      }
      return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
}
