// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 摄取预算（T1，08-30）——提取成本的三层控制里的「速率」与「兜底」两层。
 *
 * 设计前提（AI_PLATFORM_MEMORY_INTEROP §8）：**提取不向用户计费**，算运营成本。
 * 所以这里的闸一律不是「额度用完请付费」，而是：
 *
 *   · 速率（块/小时）—— 超了**排队等下一个窗口**，会员窗口更大 → 升级的主要体感
 *   · 兜底（块/计费周期）—— 防脚本滥用的护栏，刻意设到正常用户永远碰不到
 *
 * 「限速 ≠ 限量」是这套东西的产品红线：用户该看到的是「排队中」，不是「请付费」。
 *
 * ── 计量口径 ────────────────────────────────────────────────────────────────
 * 提取是**每块一次 LLM 调用**，所以块数 = LLM 调用数，直接复用 usage_event 既有的
 * `llm_calls` 列，不新增 schema（新字段要过 addUsageEvent 白名单，漏登记会静默丢
 * ——captures 那边刚踩过）。事件 feature 固定 `memory.extract`，credits 恒 0
 * （不计费），靠 force 落库。
 * 12-06 起行上另带 token、按价目表估的 estimated_cost_usd（计费那边由 usage 估）与 source_id
 * （见 recordExtractUsage）——运营台按一次导入算成本；之前写的行没有这几样。
 *
 * ⚠️ 月界的小口子：小时窗扫的是「最近 N 条事件」而非按计费周期切，跨月那一小时
 * 会把上一周期的事件算进来——方向是**偏严**（多算 = 更早触发排队），可接受。
 * 反过来按周期切会在月初漏算、偏松，那才是不能要的方向。
 *
 * 运营台「用量重置」不删账本，只追加一条标记（lib/usage-tally.mjs）：两个窗口都只数
 * 最后一条标记之后的事件——与它删行时代的效果一致（小时窗与月度兜底一起清零）。
 */

import { Store } from './store.mjs';
import { getEntitlementsForTier } from './entitlements.mjs';
import { isOSS } from './edition.mjs';
import { sinceLastReset } from './usage-tally.mjs';

const store = Store();

/** 提取用量事件的 feature 名（与 FEATURE_CREDITS 无关——它恒 0 分，不进计费表）。 */
export const EXTRACT_FEATURE = 'memory.extract';

export const HOUR_MS = 60 * 60 * 1000;

/** 小时窗扫描的事件条数上限。一次提取只落 1 条事件，2000 条足够覆盖任何真实用户的一小时。 */
const RECENT_SCAN_LIMIT = 2000;

/**
 * 当前用量：{ hour, month }（单位=块）。
 * 一次 listUsageEvents 同时算两个窗口，避免读两遍 store。
 */
export function getChunkUsage(userId, now = Date.now()) {
  const events = sinceLastReset(store.listUsageEvents(userId, { limit: RECENT_SCAN_LIMIT }));
  const period = currentPeriod(now);
  const since = now - HOUR_MS;
  let hour = 0;
  let month = 0;
  for (const e of events) {
    if (e.feature !== EXTRACT_FEATURE || e.source === 'router') continue;   // 路由出口的账（任务名也叫 memory.extract）不是块数
    const n = Number(e.llm_calls) || 0;
    if (n <= 0) continue;
    if (e.billing_period === period) month += n;
    const t = Date.parse(e.created_at || '');
    if (Number.isFinite(t) && t >= since) hour += n;
  }
  return { hour, month };
}

/** 计费周期键（与 billing.service.currentBillingPeriod 同格式 YYYY-MM）。 */
export function currentPeriod(now = Date.now()) {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * 提取前的预算判定。**纯函数式返回，不抛错**——调用方据 reason 决定排队还是停。
 *
 * @returns {{ok:true} | {ok:false, reason:'rate_limited', retryAfterMs:number, hourly:number, used:number}
 *                     | {ok:false, reason:'monthly_cap', monthly:number, used:number}}
 */
export function checkExtractBudget(userId, chunkCount, { tier, now = Date.now() } = {}) {
  if (isOSS()) return { ok: true };            // 自托管：算力是运营者自己的
  const n = Math.max(0, Number(chunkCount) || 0);
  if (n === 0) return { ok: true };

  const ent = getEntitlementsForTier(tier);
  const { hour, month } = getChunkUsage(userId, now);

  // 兜底先判：月度超了排队也没用，早说早停
  if (month + n > ent.extractChunksMonthly) {
    return { ok: false, reason: 'monthly_cap', monthly: ent.extractChunksMonthly, used: month };
  }
  if (hour + n > ent.extractChunksHourly) {
    // 等到最早一条落出小时窗即可重试；拿不到精确时刻就退回整窗，宁可多等不空转
    return {
      ok: false, reason: 'rate_limited',
      retryAfterMs: retryAfterMs(userId, now),
      hourly: ent.extractChunksHourly, used: hour,
    };
  }
  return { ok: true };
}

/**
 * 这一轮最多能提取几块（⟨09-30 I0-5⟩ 分批提取用）。
 *
 * `checkExtractBudget` 是全有全无的：一份来源要 300 块、免费档一小时只给 200，
 * 它就**永远**回 rate_limited——就算这个人一小时里一块都没用过。于是长会话的导出包
 * 永远排不上，状态一直是「排队中」。这里改成「给得出几块给几块」：管线先跑这么多、
 * 记下游标，剩下的等下一个窗口。
 *
 * @returns {{ allow: number, reason?: 'rate_limited'|'monthly_cap', retryAfterMs?: number,
 *             hourly?: number, monthly?: number, used?: number }}
 *   allow = 0 时带 reason；allow < wanted 时也带 reason（说明是哪道闸截的）。
 */
export function extractAllowance(userId, wanted, { tier, now = Date.now() } = {}) {
  const n = Math.max(0, Number(wanted) || 0);
  if (isOSS() || n === 0) return { allow: n };
  const ent = getEntitlementsForTier(tier);
  const { hour, month } = getChunkUsage(userId, now);
  const monthLeft = Math.max(0, ent.extractChunksMonthly - month);
  const hourLeft = Math.max(0, ent.extractChunksHourly - hour);
  if (monthLeft === 0) return { allow: 0, reason: 'monthly_cap', monthly: ent.extractChunksMonthly, used: month };
  if (hourLeft === 0) {
    return {
      allow: 0, reason: 'rate_limited', retryAfterMs: retryAfterMs(userId, now),
      hourly: ent.extractChunksHourly, used: hour,
    };
  }
  const allow = Math.min(n, monthLeft, hourLeft);
  if (allow === n) return { allow };
  return monthLeft <= hourLeft
    ? { allow, reason: 'monthly_cap', monthly: ent.extractChunksMonthly, used: month }
    : { allow, reason: 'rate_limited', hourly: ent.extractChunksHourly, used: hour };
}

/** 小时窗内最早一条提取事件滚出窗口所需的毫秒数（下界 1 分钟，避免忙等）。 */
export function nextWindowInMs(userId, now = Date.now()) {
  return retryAfterMs(userId, now);
}

/** 小时窗内最早一条提取事件滚出窗口所需的毫秒数（下界 1 分钟，避免忙等）。 */
function retryAfterMs(userId, now) {
  const events = sinceLastReset(store.listUsageEvents(userId, { limit: RECENT_SCAN_LIMIT }));
  const since = now - HOUR_MS;
  let earliest = Infinity;
  for (const e of events) {
    if (e.feature !== EXTRACT_FEATURE || e.source === 'router') continue;   // 路由出口的账（任务名也叫 memory.extract）不是块数
    const t = Date.parse(e.created_at || '');
    if (Number.isFinite(t) && t >= since && t < earliest) earliest = t;
  }
  if (!Number.isFinite(earliest)) return 60_000;
  return Math.max(60_000, earliest + HOUR_MS - now);
}

/**
 * 提取用量的计量器（12-06，导入成本）：每次提取调用跑完，把模型回的用量交给 add(response)。
 * 按模型分开累加——一份资料可能一部分块走 cheap、一部分降级到别的车道，价不同，合在一起没法按价目表估。
 * 拿不到用量的调用（primary 车道走流式聚合时不回 usage）不进计量器，记账时照样算进块数，只是那几块没有 token。
 */
export function createExtractMeter() {
  /** @type {Map<string, { calls: number, input_tokens: number, output_tokens: number, cache_read_tokens: number, cache_write_tokens: number }>} */
  const byModel = new Map();
  return {
    add(response) {
      const tokens = tokensOf(response?.usage);
      if (!tokens) return;
      const model = String(response?.provenance?.model || response?.model || 'unknown');
      const acc = byModel.get(model) || { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
      acc.calls += 1;
      for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']) acc[k] += tokens[k];
      byModel.set(model, acc);
    },
    /** [{ model, calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens }] */
    groups() {
      return [...byModel.entries()].map(([model, t]) => ({ model, ...t }));
    },
  };
}

/**
 * provider 原样回的 usage → 统一四项（与内核 llm/usage-accumulator 的 normalizeUsage 同口径：
 * OpenAI 的 prompt_tokens 含缓存命中、要减出来；Anthropic 的 input_tokens 本来就不含）。一项都没有 → null。
 */
function tokensOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
  let t;
  if (raw.prompt_tokens != null || raw.completion_tokens != null) {
    const cached = num(raw.prompt_tokens_details?.cached_tokens);
    t = { input_tokens: Math.max(0, num(raw.prompt_tokens) - cached), output_tokens: num(raw.completion_tokens), cache_read_tokens: cached, cache_write_tokens: 0 };
  } else {
    t = {
      input_tokens: num(raw.input_tokens ?? raw.inputTokens),
      output_tokens: num(raw.output_tokens ?? raw.outputTokens),
      cache_read_tokens: num(raw.cache_read_input_tokens ?? raw.cache_read_tokens ?? raw.cacheReadTokens),
      cache_write_tokens: num(raw.cache_creation_input_tokens ?? raw.cache_write_tokens ?? raw.cacheWriteTokens),
    };
  }
  return t.input_tokens || t.output_tokens || t.cache_read_tokens || t.cache_write_tokens ? t : null;
}

/**
 * 记一次提取用量。**credits 恒 0**（提取不计费），force 落库供预算统计。
 * 必须在提取真正跑完后调用——提前记会把失败的块也算进预算。
 *
 * 导入成本（12-06）：带 meter 时每个模型记一行，行上有 token 与 usage（计费那边按价目表估出 estimated_cost_usd）；
 * 计量器没覆盖到的块（拿不到用量的调用）另记一行、只有块数。几行的 llm_calls 加起来仍是 chunkCount，预算口径不变。
 * sourceId：这一笔属于哪份资料（来源 id；外部会话写入用会话批次 id），运营台据此按一次导入汇总成本。
 * 返回第一行的记账结果（旧调用方只看它）。
 */
export function recordExtractUsage(userId, chunkCount, { model = null, billing, meter = null, sourceId = null } = {}) {
  const n = Math.max(0, Number(chunkCount) || 0);
  if (n === 0 || !billing) return null;
  const base = {
    credits: 0,      // 不计费：摄取算运营成本
    force: true,     // 0 分事件默认不落库，这里必须落——预算全靠它
    ...(sourceId ? { sourceId: String(sourceId) } : {}),
  };
  const results = [];
  let metered = 0;
  for (const g of meter?.groups?.() || []) {
    if (!g.calls) continue;
    const calls = Math.min(g.calls, n - metered);
    if (calls <= 0) break;
    metered += calls;
    results.push(billing.recordUsage(userId, EXTRACT_FEATURE, {
      ...base,
      llmCalls: calls,
      model: g.model === 'unknown' ? model : g.model,
      usage: {
        input_tokens: g.input_tokens, output_tokens: g.output_tokens,
        cache_read_tokens: g.cache_read_tokens, cache_write_tokens: g.cache_write_tokens,
        calls, model: g.model === 'unknown' ? model : g.model,
      },
    }));
  }
  if (n > metered) {
    results.push(billing.recordUsage(userId, EXTRACT_FEATURE, {
      ...base,
      llmCalls: n - metered,   // 块数 = LLM 调用数
      model,
    }));
  }
  return results[0] ?? null;
}
