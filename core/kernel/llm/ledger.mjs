// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 新写
/**
 * 路由出口的用量账：**每一次真出站的模型调用落一行，记到人头上**。
 *
 * 在此之前 router 每次调用只记一个次数（Metrics.incr），记账全靠调用方自己调 recordUsage——对话、交办、出图这些前台
 * 调用记了，后台的（对话后抽记忆、记忆整理、早报、复盘、标题、分类判断……）一行都没有，算力账看不见。现在：
 *
 *   · router 的每个出站口（chat / chatToText / chatStream / runTask / streamTask / chatWithToolResults / 批的收取）在
 *     **每一次 provider 调用**结束时攒一条 entry 交给登记进来的 sink（account 的计费落一行用量账）。失败重试、schema
 *     不过再问一遍、主备互切，每一次都是真花了钱的调用，各记各的。
 *   · **谁**：调用方给的 attribution.userId → 外层 withUsageAttribution 的 → 请求 / 批任务的用户上下文（currentUserId）；
 *     都没有就是 null（sink 记在「平台」名下，单列、不摊到人）。
 *   · **哪一项**：attribution.feature → 外层的 → 任务名（runTask / streamTask 的 taskId）→ 'llm.chat'。
 *   · **已经自己记账的调用方**：同一次调用不记两遍，两种做法——
 *       1. 缺省（对话回合、交办、后台单、分身回访客……）：调用时经 `attribution.feature` 带上自己的功能名，router 照记；
 *          调用方记点的那一行带 costAtRouter（account 契约），只剩功能名和点数，token 与成本记 0。钱只在路由这几行算一次。
 *       2. 成本行带着自己的维度、得留在调用方那一行的（导入抽取按资料 source_id 算成本、按块数算摄取预算；世界按 world_id 记账）：
 *          那一次调用带 `ledger: 'caller'`，router **不交 sink**，调用方的那一行自己带 token 与成本。它只记它拿到手的那份 usage——
 *          流式聚合（runTask 的 viaText 走 chatToText，不交 usage）与拿到了却没交出去的（JSON 坏了 / schema 不过、重问前那一次）
 *          router 照记。
 *   · **没量到的按字数估**：provider 没回 usage（gedo 车道缺省不回、个别兼容端点）就按消息与回复的字数估 token，
 *     entry.estimated = true。成本由 sink 按价目表算（内核不认识价目表——那是 account 的契约）。
 *
 * 模型以外的出站花费（转写、合成、媒体传输、搜索、云浏览器、没记点的出图）经 meterUsage 交同一个 sink，同样记到人头（第 4 步 ②）。
 *
 * 内核不认识任何模块：sink 由组合根或旧进程（server.mjs）起动时登记，没登记就什么都不做（测试、开源构建）。
 * sink 抛错只记一次警告，绝不连累调用方。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentUserId } from '../identity/request-user.mjs';

/** 调用方自己记账的那一次调用：opts.ledger / options.ledger 给这个值。 */
export const LEDGER_CALLER = 'caller';

let sink = null;
let sinkBy = null;
let warned = false;

/**
 * 登记用量账的落点（后登记的覆盖先前的——起动期的单例端口）；传 null 撤掉。
 * @param {(entry: LlmUsageEntry) => void} fn
 */
export function registerUsageLedger(fn, { by = 'account' } = {}) {
  if (fn == null) { sink = null; sinkBy = null; return null; }
  if (typeof fn !== 'function') throw new TypeError('llm.registerUsageLedger: sink must be a function (entry) => void');
  sink = fn; sinkBy = by; warned = false;
  return fn;
}

export function usageLedgerRegisteredBy() { return sinkBy; }

// ── 归属：这次调用替谁、做的哪一项 ──────────────────────────────────────────

const attributionStore = new AsyncLocalStorage();

/**
 * 在 fn 里发出的模型调用都记在 { userId, feature } 名下（批任务替某个人跑、或想给一串后台调用起个功能名时用）。
 * 嵌套时内层覆盖外层给了的那几个键；userId 给 null 是「明说记在平台名下」，不给（undefined）才往外层 / 请求上下文找。
 */
export function withUsageAttribution(attr, fn) {
  const outer = attributionStore.getStore() || {};
  const next = { ...outer };
  if (attr && typeof attr === 'object') {
    if (attr.userId !== undefined) next.userId = attr.userId || null;
    if (typeof attr.feature === 'string' && attr.feature) next.feature = attr.feature;
  }
  return attributionStore.run(next, fn);
}

export function currentUsageAttribution() {
  return attributionStore.getStore() || null;
}

/**
 * 一次调用记在谁名下、哪一项。explicit 是调用方在这次调用上给的 { userId?, feature? }。
 * @returns {{ userId: string|null, feature: string }}
 */
export function resolveAttribution(explicit, taskId) {
  const e = explicit && typeof explicit === 'object' ? explicit : {};
  const scope = attributionStore.getStore() || {};
  let userId;
  if (e.userId !== undefined) userId = e.userId || null;
  else if (scope.userId !== undefined) userId = scope.userId || null;
  else userId = currentUserId();
  const feature = (typeof e.feature === 'string' && e.feature) || scope.feature || taskId || 'llm.chat';
  return { userId: userId || null, feature };
}

// ── 没量到时按字数估 ──────────────────────────────────────────────────────────

// 中日韩字一个约一个 token；别的字符（拉丁字母、数字、标点、空白）约四个一个 token
const CJK_RE = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/g;

/** 按字数估 token：中日韩字算 1，其余 4 个字符算 1（向上取整）。 */
export function estimateTokensFromText(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (!s) return 0;
  const cjk = (s.match(CJK_RE) || []).length;
  return cjk + Math.ceil((s.length - cjk) / 4);
}

function blockText(b) {
  if (!b || typeof b !== 'object') return typeof b === 'string' ? b : '';
  if (typeof b.text === 'string') return b.text;
  if (b.type === 'tool_use') return JSON.stringify(b.input ?? {});
  if (b.type === 'tool_result') return typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? b.content.map(blockText).join('\n') : '');
  return '';   // 图片块：按字数估不出来，不算
}

/** 一组 router 消息里的全部文字（system 整串、本轮上下文、文字块、工具往返），给按字数估输入用。 */
export function messagesText(messages) {
  if (!Array.isArray(messages)) return '';
  const parts = [];
  for (const m of messages) {
    if (!m) continue;
    if (typeof m._turnContext === 'string') parts.push(m._turnContext);
    if (typeof m.content === 'string') parts.push(m.content);
    else if (Array.isArray(m.content)) for (const b of m.content) parts.push(blockText(b));
    if (Array.isArray(m.toolCalls)) parts.push(JSON.stringify(m.toolCalls));
  }
  return parts.join('\n');
}

/**
 * 一条 entry（交给 sink 的形状）。
 * @typedef {object} LlmUsageEntry
 * @property {string|null} user_id      记在谁名下；null＝平台
 * @property {string} feature           哪一项（功能名 / 任务名）
 * @property {string|null} task         任务名（runTask / streamTask 的 taskId；裸 chat 是 null）
 * @property {string} route             router 的车道槽位：anthropic / openai / bailian / cheap / claude_fast / gedo / twin；自带钥匙的是 own:<槽位>
 * @property {string} provider          供应商（provider.describe().provider）
 * @property {string|null} model        实际执行的模型
 * @property {string|null} lane         档位（options.lane：economy / deep / fast；没给是 null）
 * @property {number} input_tokens      未缓存的输入
 * @property {number} output_tokens
 * @property {number} cache_read_tokens
 * @property {number} cache_write_tokens   含 1 小时档
 * @property {number} cache_write_1h_tokens 其中 1 小时档
 * @property {boolean} estimated        token 是按字数估的（provider 没回用量）
 * @property {boolean} own_key          跑在这个人自带的钥匙上（平台不付钱）
 * @property {number|null} [own_cost_usd] 第三方接入这次花了多少美元；null＝平台没给单价（不拿 Gedo 的价目表猜）
 * @property {boolean} local            自托管端点（gedo / twin）
 * @property {boolean} batch            Batch 收回来的（半价）
 * @property {number} max_prompt_tokens 这一次请求的提示长度（按提示长度换价卡的模型据此判长价）
 * @property {string} at                ISO 时刻
 */

/**
 * 攒一条 entry。usage 是归一后的形状（usage-accumulator 的 normalizeUsage / snapshot）。
 * 拿不到用量（全 0）时按字数估：inText 是这次请求的文字，outText 是回复的文字（都可以是回字符串的函数）。
 */
export function buildEntry({ attribution, taskId = null, route, provider, model = null, lane = null, usage = null, inText = '', outText = '', ownKey = false, local = false, batch = false, at = null }) {
  const u = usage || {};
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
  let input = num(u.inputTokens);
  let output = num(u.outputTokens);
  const cacheRead = num(u.cacheReadTokens);
  const cacheWrite = num(u.cacheWriteTokens);
  const cacheWrite1h = Math.min(cacheWrite, num(u.cacheWrite1hTokens));
  let estimated = false;
  if (!(input || output || cacheRead || cacheWrite)) {
    // 文字可以给函数（只在要估的时候才拼：大多数调用 provider 回了用量，不必每次把整份提示拼一遍）
    input = estimateTokensFromText(typeof inText === 'function' ? inText() : inText);
    output = estimateTokensFromText(typeof outText === 'function' ? outText() : outText);
    estimated = true;
  }
  return {
    user_id: attribution?.userId || null,
    feature: attribution?.feature || taskId || 'llm.chat',
    task: taskId || null,
    route: String(route || 'unknown'),
    provider: String(provider || 'unknown'),
    model: model || null,
    lane: lane || null,
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    cache_write_1h_tokens: cacheWrite1h,
    estimated,
    own_key: !!ownKey,
    // 第三方接入：平台回的（或按平台单价算的）花费；不知道是 null。官方两家的钥匙没有这一格，account 照价目表估
    ...(route === 'own:connection' || route === 'own:connection_light' ? { own_cost_usd: typeof u.costUsd === 'number' ? u.costUsd : null } : {}),
    local: !!local,
    batch: !!batch,
    max_prompt_tokens: input + cacheRead + cacheWrite,
    at: at || new Date().toISOString(),
  };
}

/** 有没有东西可记：估出来也是 0 的（请求没发出去、什么都没回）不记。 */
export function entryHasUsage(entry) {
  return !!entry && (entry.input_tokens > 0 || entry.output_tokens > 0 || entry.cache_read_tokens > 0 || entry.cache_write_tokens > 0);
}

/** 交给 sink：sink 抛错 / 拒绝只警告一次，绝不连累调用方。 */
function deliver(entry) {
  if (!sink) return false;
  const warn = (e) => {
    if (warned) return;
    warned = true;
    console.warn(`[llm.ledger] usage sink failed (${sinkBy || 'unknown'}): ${e?.message || e} — 之后同类错误不再打印`);
  };
  try {
    const r = sink(entry);
    if (r && typeof r.then === 'function') r.then(null, warn);   // 异步的 sink（模块 api 都是 async）：拒绝也不许冒成未处理
    return true;
  } catch (e) {
    warn(e);
    return false;
  }
}

/**
 * 交给 sink。callerAccounts 为真（这次调用带了 ledger: 'caller'）时不交——调用方自己那一行带着这次的用量。
 * @returns {boolean} 交出去了没有
 */
export function emitUsage(entry, { callerAccounts = false } = {}) {
  if (callerAccounts || !sink || !entryHasUsage(entry)) return false;
  return deliver(entry);
}

// ── 模型以外的出站花费（12-13，统计计划第 4 步 ②）────────────────────────────

/**
 * 按量计费的非模型出站：转写（秒）、合成（字）、媒体传输（人·秒）、电话线路（秒）、搜索（次）、云浏览器（秒）、
 * 出图（张，花了钱却没记点的那几张：审核拦下、出图后出错、安全重试的第一张）。'llm' 不在这里——模型调用走 router 的 emitUsage；
 * 不经 router、在别处跑的模型（对话线在 LiveKit Inference 上跑的大模型，12-17）用 meterUsage 的 `kind: 'llm'` + tokens，见下。
 */
export const METER_KINDS = Object.freeze(['stt', 'tts', 'transport', 'carrier', 'search', 'browser', 'image']);

/**
 * 记一笔非模型的出站花费，交给同一个 sink（account 落一行只记成本、不记点的用量）。
 * 内核不认识价目表：只给量与单位，成本由 sink 按 account 的价目表折；调用方确知花了多少的（出图）给 costUsd。
 * 归属同 resolveAttribution：给了 userId（含 null＝平台）就用给的，否则外层 withUsageAttribution → 请求用户；功能名缺省 `<kind>.usage`。
 *
 * `kind: 'llm'`（12-17）：不经 router、在别处跑的模型调用（对话线在 LiveKit Inference 上的大模型）。带 `tokens: { input, output, cacheRead? }`
 * （input 不含缓存命中），交出去的是与 router 同形的 token 行（buildEntry，route 取 entry.route，缺省 'external'），account 按模型价目表折。
 * 没有 tokens 或 token 全是 0 → false（不按字数估：没有文字可估）。
 * @param {{ kind: string, provider?: string, model?: string, quantity?: number, unit?: string, tokens?: { input?: number, output?: number, cacheRead?: number }, route?: string, costUsd?: number, estimated?: boolean, userId?: string|null, feature?: string }} entry
 * @returns {boolean} 交出去了没有（没登记 sink、kind 不认、量与成本都是 0 → false）
 */
export function meterUsage(entry) {
  if (!sink || !entry || typeof entry !== 'object') return false;
  const kind = typeof entry.kind === 'string' ? entry.kind : '';
  if (kind === 'llm') return meterTokens(entry);
  if (!METER_KINDS.includes(kind)) return false;
  const q = Number(entry.quantity);
  const quantity = Number.isFinite(q) && q > 0 ? q : 0;
  const c = entry.costUsd == null ? NaN : Number(entry.costUsd);
  const costGiven = Number.isFinite(c) && c >= 0;
  if (!(quantity > 0 || (costGiven && c > 0))) return false;
  const explicit = {};
  if (entry.userId !== undefined) explicit.userId = entry.userId;
  if (typeof entry.feature === 'string') explicit.feature = entry.feature;
  const { userId, feature } = resolveAttribution(explicit, `${kind}.usage`);
  const out = {
    kind,
    user_id: userId,
    feature,
    provider: entry.provider ? String(entry.provider) : null,
    model: entry.model ? String(entry.model) : null,
    quantity,
    unit: entry.unit ? String(entry.unit) : null,
    estimated: !!entry.estimated,
    at: entry.at || new Date().toISOString(),
  };
  if (costGiven) out.cost_usd = c;
  return deliver(out);
}

/** meterUsage 的 `kind: 'llm'` 那一支：拼成 router 同形的 token 行交 sink。 */
function meterTokens(entry) {
  const t = entry.tokens && typeof entry.tokens === 'object' ? entry.tokens : null;
  if (!t) return false;
  const n = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);
  const usage = { inputTokens: n(t.input), outputTokens: n(t.output), cacheReadTokens: n(t.cacheRead) };
  if (!(usage.inputTokens || usage.outputTokens || usage.cacheReadTokens)) return false;
  const explicit = {};
  if (entry.userId !== undefined) explicit.userId = entry.userId;
  if (typeof entry.feature === 'string') explicit.feature = entry.feature;
  const attribution = resolveAttribution(explicit, 'llm.usage');
  const out = buildEntry({
    attribution, route: entry.route || 'external', provider: entry.provider || 'unknown', model: entry.model ? String(entry.model) : null, usage, at: entry.at || null,
  });
  if (entry.estimated) out.estimated = true;
  return emitUsage(out);
}

// ── 嵌入（12-18，运营台 4c：嵌入调用进成本账）──────────────────────────────────

/** 嵌入行的功能名：今天的嵌入都是记忆在用（写入、回填、检索的查询向量）。 */
export const EMBED_FEATURE = 'memory.embed';

/**
 * 一次嵌入请求记一行，交同一个 sink（与 router 同形的 token 行：只有输入 token，输出 0）。**只记成本，不记点**——
 * sink（account 的 recordLlmCall）对这种行一律 0 点、不进额度，与模型调用的路由行同一条路。
 *
 * **一次调用一行，不按条数记**：批量（embedBatch、回填）是一次请求，记一行，token 是这一批的合计。
 * 计量只放在真正发请求的那一层（内核 router.embed / embedBatch、记忆引擎自己的 embedding-providers），两层互不调用，
 * 同一次嵌入只记一次；同一层里 embed 转调 embedBatch（或反过来）的，只在外面那一次记。
 *
 * usage：供应商回的用量（OpenAI 兼容的 { prompt_tokens, total_tokens }、Ollama 批量端点的 prompt_eval_count，或归一后的 inputTokens）；
 * 没回就按 estimateTokensFromText 估这一批送出去的文字、标 estimated。
 * 归属同 resolveAttribution：给了 userId（含 null＝平台）就用给的，否则外层 withUsageAttribution → 请求用户 → 平台；
 * 功能名缺省 EMBED_FEATURE，外层作用域的功能名不改它（成本页按功能名把嵌入单列）。
 * local：自托管端点（本机 Ollama）——sink 按自托管内部单价折（缺省 0），只记量。
 * @param {{ provider?: string, model?: string|null, texts?: string|string[], usage?: object|null, local?: boolean, route?: string, userId?: string|null, feature?: string, at?: string|null }} entry
 * @returns {boolean} 交出去了没有（没登记 sink、没有文字也没有用量 → false）
 */
export function meterEmbedding({ provider = 'unknown', model = null, texts = [], usage = null, local = false, route = 'embed', userId, feature, at = null } = {}) {
  if (!sink) return false;
  const list = (Array.isArray(texts) ? texts : [texts]).filter((t) => t != null);
  const u = usage && typeof usage === 'object' ? usage : {};
  const reported = [u.prompt_tokens, u.input_tokens, u.inputTokens, u.total_tokens, u.prompt_eval_count].map(Number).find((n) => Number.isFinite(n) && n > 0) || 0;
  const explicit = { feature: (typeof feature === 'string' && feature) || EMBED_FEATURE };
  if (userId !== undefined) explicit.userId = userId;
  const entry = buildEntry({
    attribution: resolveAttribution(explicit, EMBED_FEATURE),
    route, provider, model, local, at,
    usage: { inputTokens: reported },
    inText: () => list.map(String).join('\n'),
  });
  return emitUsage(entry);
}

/** opts / options 上的 ledger 开关：'caller'＝调用方自己记账。 */
export function callerAccounts(...sources) {
  return sources.some((s) => s && typeof s === 'object' && s.ledger === LEDGER_CALLER);
}

/** opts / options 上调用方给的归属（先给的优先）。 */
export function explicitAttribution(...sources) {
  for (const s of sources) {
    if (s && typeof s === 'object' && s.attribution && typeof s.attribution === 'object') return s.attribution;
  }
  return null;
}

export default {
  LEDGER_CALLER, registerUsageLedger, usageLedgerRegisteredBy, withUsageAttribution, currentUsageAttribution, resolveAttribution,
  estimateTokensFromText, messagesText, buildEntry, entryHasUsage, emitUsage, METER_KINDS, meterUsage, EMBED_FEATURE, meterEmbedding, callerAccounts, explicitAttribution,
};
