// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 真实用量的归一化与累加。
 *
 * 在此之前，计费用的是 `Math.ceil(message.length / 4)` —— **只估用户那一条消息**，
 * 漏掉 6.2k 的 stable 系统块、记忆检索、工具回执、技能正文，输入侧少算一个数量级；
 * 而 provider 一直在吐真实的 usage（Anthropic 的 `message_start` / `message_delta`），
 * 全仓唯一提到它的地方是一句「end-of-stream markers」的注释 —— 读完就丢。
 *
 * 本模块把两家 provider 各自的形状归一，并跨「工具轮」累加：一次对话回合可能
 * 触发多轮 LLM 调用（MAX_TOOL_ROUNDS），每轮各有自己的 usage，回合总量是它们的和。
 * 旧口径按「一回合 = 1 点」收费，正是看不见这件事。
 *
 * **缓存必须单列**：`cache_read_input_tokens` 的单价只有普通输入的 1/10。6.2k 的
 * stable 前缀是刻意做出来的资产，不分开算等于把缓存的好处白扔，也会让「命中缓存
 * 的一轮」和「未命中的一轮」同价 —— 用户永远感受不到快和便宜。
 */

/** 一份空的用量快照。 */
function empty() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

/**
 * 把某一家 provider 的原始 usage 归一成统一形状。
 *
 * Anthropic：`{ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }`
 *   —— 注意 `input_tokens` 已经**不含**缓存部分（未缓存的那截），三者相加才是总输入。
 * OpenAI：`{ prompt_tokens, completion_tokens, prompt_tokens_details: { cached_tokens } }`
 *   —— 与 Anthropic 相反，`prompt_tokens` **含**缓存部分，要减出来才不重复计。
 *
 * @param {object|null} raw provider 原样返回的 usage 对象
 * @returns {{inputTokens:number,outputTokens:number,cacheReadTokens:number,cacheWriteTokens:number}}
 */
export function normalizeUsage(raw) {
  const u = raw && typeof raw === 'object' ? raw : {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  // 第三方接入（connection-transport.mjs）算好的实际花费；别的端点没有这一格，形状不变
  const cost = typeof u.own_cost_usd === 'number' ? { costUsd: u.own_cost_usd } : {};

  if (u.prompt_tokens != null || u.completion_tokens != null) {
    // OpenAI 形状：prompt_tokens 是总输入（含缓存命中），要把缓存那截减出来。
    const cacheRead = num(u.prompt_tokens_details?.cached_tokens);
    return {
      inputTokens: Math.max(0, num(u.prompt_tokens) - cacheRead),
      outputTokens: num(u.completion_tokens),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: 0, // OpenAI 的隐式缓存不额外收费，无「写入」这一档
      ...cost,
    };
  }

  // Anthropic 形状：input_tokens 本身就是未缓存的那截，不必再减。
  // 缓存写还分 TTL：`cache_creation.ephemeral_1h_input_tokens` 是 1 小时档写入（2× 而不是 1.25×），
  // 稳定前缀默认就是 1 小时档，不单列会把它按 5 分钟价低估 37.5%。只在有值时带字段，
  // 老形状（没有 cache_creation 分项）的输出一字不变。
  const oneHour = num(u.cache_creation?.ephemeral_1h_input_tokens);
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheWriteTokens: num(u.cache_creation_input_tokens),
    ...(oneHour > 0 ? { cacheWrite1hTokens: oneHour } : {}),
    ...cost,
  };
}

/**
 * 单次 LLM 调用内的合并。
 *
 * Anthropic 一次调用会吐两回 usage：`message_start` 带输入与缓存分项（输出此时
 * 只是个占位小数），`message_delta` 带最终输出。**按字段取大**是对两者都安全的
 * 合并方式 —— 也能容忍将来 API 在 delta 里补上输入字段。
 */
export function mergeWithinCall(acc, next) {
  const oneHour = Math.max(acc.cacheWrite1hTokens || 0, next.cacheWrite1hTokens || 0);
  return {
    inputTokens: Math.max(acc.inputTokens, next.inputTokens),
    outputTokens: Math.max(acc.outputTokens, next.outputTokens),
    cacheReadTokens: Math.max(acc.cacheReadTokens, next.cacheReadTokens),
    cacheWriteTokens: Math.max(acc.cacheWriteTokens, next.cacheWriteTokens),
    ...(oneHour > 0 ? { cacheWrite1hTokens: oneHour } : {}),
    ...(acc.costUsd != null || next.costUsd != null ? { costUsd: Math.max(acc.costUsd || 0, next.costUsd || 0) } : {}),
  };
}

/**
 * 按提示长度换价卡的门槛（Haiku 5.5：一次请求的提示超过 100K 整次按高价卡计，提示＝未缓存输入 + 缓存读 + 缓存写，
 * 官方价目页 Long context pricing）。价卡本身在计价表里（各模块的 usage-credits），这里只按次分账。
 */
const LONG_PROMPT_TOKENS = 100_000;

/**
 * 跨轮累加器：一个对话回合建一个，每轮 LLM 调用的 usage chunk 喂进来。
 *
 * `model` 记**最后一次实际执行**的模型 —— fallback 切换后 `body.model` 早就不作数了，
 * 而计价必须按真正跑的那个端点来。
 *
 * 快照除了合计，还带**逐次**的三样（QUOTA_NO_CLIFF_2026-11 §3.1.1）：
 *   · `maxPromptTokens`：这一回合里最大的一次请求的提示长度；
 *   · `longCalls` + `long`：提示超过 100K 的那几次请求的用量分项（只在有时带 `long`）。计价表拿合计去比 100K
 *     会把「每次都在线下、合起来过线」的多轮回合整轮按高价卡记——按次分账后，只有真过线的那几次按高价；
 *   · `last`：最后一次请求的 `{ promptTokens, outputTokens }`，工具循环据此估下一次请求有多大。
 */
export function createUsageAccumulator() {
  const total = empty();
  const long = empty();
  let model = null;
  let provider = null;
  let calls = 0;
  let maxPromptTokens = 0;
  let longCalls = 0;
  let last = null;

  return {
    /**
     * 喂一个 `{ type:'usage', usage, model, provider }` chunk。
     *
     * `normalized: true` 表示 provider 已在内部合并过本次调用的多段 usage
     * （Anthropic 走这条），此时 usage 已是统一形状，不能再过一遍 normalizeUsage
     * —— 那样会因为找不到 `input_tokens` 字段而把整份用量归零，且**不报错**。
     */
    add(chunk) {
      if (!chunk || chunk.type !== 'usage') return;
      const n = chunk.normalized ? { ...empty(), ...chunk.usage } : normalizeUsage(chunk.usage);
      total.inputTokens += n.inputTokens;
      total.outputTokens += n.outputTokens;
      total.cacheReadTokens += n.cacheReadTokens;
      total.cacheWriteTokens += n.cacheWriteTokens;
      if (n.cacheWrite1hTokens) total.cacheWrite1hTokens = (total.cacheWrite1hTokens || 0) + n.cacheWrite1hTokens;
      if (n.costUsd != null) total.costUsd = (total.costUsd || 0) + n.costUsd;
      calls += 1;
      const prompt = n.inputTokens + n.cacheReadTokens + n.cacheWriteTokens;
      if (prompt > maxPromptTokens) maxPromptTokens = prompt;
      if (prompt > LONG_PROMPT_TOKENS) {
        longCalls += 1;
        long.inputTokens += n.inputTokens;
        long.outputTokens += n.outputTokens;
        long.cacheReadTokens += n.cacheReadTokens;
        long.cacheWriteTokens += n.cacheWriteTokens;
        if (n.cacheWrite1hTokens) long.cacheWrite1hTokens = (long.cacheWrite1hTokens || 0) + n.cacheWrite1hTokens;
      }
      last = { promptTokens: prompt, outputTokens: n.outputTokens };
      if (chunk.model) model = chunk.model;
      if (chunk.provider) provider = chunk.provider;
    },
    /** 有没有拿到任何真实用量（没有就说明这条链断了，调用方该走兜底并告警）。 */
    hasData() {
      return calls > 0;
    },
    snapshot() {
      return {
        ...total, model, provider, calls,
        maxPromptTokens, longCalls,
        ...(longCalls ? { long: { ...long } } : {}),
        ...(last ? { last: { ...last } } : {}),
      };
    },
  };
}

export default { normalizeUsage, mergeWithinCall, createUsageAccumulator };
