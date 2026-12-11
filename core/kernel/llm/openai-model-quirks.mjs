// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * OpenAI 系模型的参数差异垫片。
 *
 * 起因（2026-08-30 实测）：cheap 车道的 `gpt-5.6-luna` 对两个参数一律 400 ——
 *   ① `max_tokens` → 必须写 `max_completion_tokens`
 *   ② `temperature: 0.7` → 只接受默认值 1
 * 而 `runTask` 的路由 fallback 把错误吞进 `errors.push()`，只在**全部**路由都失败
 * 时才抛。于是 23 个首选 cheap 的任务（memory.extract / conversation.title /
 * smart_call.judge …）每次都静默回落到 primary —— designed for $0.20/$1.20 的活，
 * 一直跑在 $3/$15 上，且日志里只有一行看着无害的 provider 错误。
 *
 * ── 为什么是「名字判定 ＋ 运行时自学」两层 ────────────────────────────────
 * 纯名字白名单会腐烂：下一个新模型出来又是一次静默回落，而这类故障**不报警**
 * （fallback 成功了，用户看不出差别，只有账单知道）。所以在名字判定之外，
 * 把那两种 400 的错误文本认出来，记进本进程的「已知怪癖表」并**重试一次**：
 * 第一次调用付一次往返的代价，之后这个模型就走对参数了。
 *
 * **一个模型可能同时有多个怪癖**（gpt-5.6-luna 就是两个：token 参数名 ＋ 固定
 * temperature），而 API 一次只报一个。所以重试必须允许发生多轮 —— 只重试一次的话，
 * 修好第一个正好撞上第二个，看起来像「自愈没生效」。这条是 2026-08-30 真跑出来的。
 */

/** 只认 `max_completion_tokens` 的模型家族（推理系与 GPT-5 / GPT-6 系）。 */
const COMPLETION_TOKENS_FAMILIES = [/^o\d/, /^gpt-5/, /^gpt-6/];
/** 只接受默认 temperature 的模型家族（同上，两个限制通常同时出现）。 */
const FIXED_TEMPERATURE_FAMILIES = [/^o\d/, /^gpt-5/, /^gpt-6/];
/**
 * 带 function tools 时必须显式 `reasoning_effort: 'none'` 的模型家族。
 *
 * 2026-09-27 实测：`gpt-5.6-terra`（主聊天兜底）与 `gpt-5.6-luna`（cheap 车道）在
 * /v1/chat/completions 上只要带工具就 400「Function tools with reasoning_effort are not
 * supported … set reasoning_effort to 'none'」——默认推理档与工具不兼容，显式 none 即通。
 * 主聊天每一轮都带工具，于是自 09-12 兜底换 terra 起，Anthropic 一失手（欠费 / 过载 / 5xx）
 * 兜底必然跟着 400，用户看到的就是「这次回答没有完成」（09-27 反馈板那条图片消息）。
 *
 * 2026-10-02 实测 `gpt-6-sol` / `gpt-6-luna` 同样如此。**只列这两个**：同代的 `gpt-6-astra` 与
 * `gpt-6.1-sol` 不收 `none`（文档：它们在 Chat Completions 上根本不支持带工具，要走 Responses）。
 */
const TOOLS_NO_REASONING_FAMILIES = [/^gpt-5\.6/, /^gpt-6-(sol|luna)/];

/** 运行时学到的怪癖：模型名 → Set<'completion_tokens'|'fixed_temperature'|'tools_no_reasoning'>。 */
const learned = new Map();

function norm(model) {
  return String(model || '').trim().toLowerCase();
}

function has(model, quirk) {
  return learned.get(norm(model))?.has(quirk) === true;
}

/**
 * 记下某模型的一个怪癖（由错误文本识别后调用）。
 * @returns {boolean} 是否**新**学到（已知的返回 false —— 调用方据此判断还值不值得重试，
 *   否则同一个报错会被无限重试下去）。
 */
export function learnQuirk(model, quirk) {
  const k = norm(model);
  if (!k) return false;
  if (!learned.has(k)) learned.set(k, new Set());
  if (learned.get(k).has(quirk)) return false;
  learned.get(k).add(quirk);
  console.warn(`[openai-quirks] learned "${quirk}" for model ${k} — 后续调用将自动适配`);
  return true;
}

/** 这个模型要用 `max_completion_tokens` 而不是 `max_tokens` 吗？ */
export function usesCompletionTokens(model) {
  const m = norm(model);
  return COMPLETION_TOKENS_FAMILIES.some(re => re.test(m)) || has(m, 'completion_tokens');
}

/** 这个模型只接受默认 temperature 吗？ */
export function usesFixedTemperature(model) {
  const m = norm(model);
  return FIXED_TEMPERATURE_FAMILIES.some(re => re.test(m)) || has(m, 'fixed_temperature');
}

/** 这个模型带工具时要显式关掉推理（`reasoning_effort: 'none'`）吗？ */
export function toolsNeedNoReasoning(model) {
  const m = norm(model);
  return TOOLS_NO_REASONING_FAMILIES.some(re => re.test(m)) || has(m, 'tools_no_reasoning');
}

/**
 * 按模型怪癖组装 token 上限、temperature 与（带工具时的）reasoning_effort。
 *
 * @param {string} model
 * @param {number} maxTokens
 * @param {number|undefined} temperature
 * @param {{ tools?: boolean }} [opts] 这次请求带不带 function tools
 */
export function applyModelQuirks(model, maxTokens, temperature, { tools = false, noThink = false } = {}) {
  const out = {};
  if (maxTokens != null) {
    out[usesCompletionTokens(model) ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
  }
  // 固定 temperature 的模型：**整个字段都不能出现**，传默认值 1 也不保险
  // （不同端点对「显式传了但等于默认」的容忍度不一致），干脆省略。
  if (!usesFixedTemperature(model) && temperature != null) {
    out.temperature = temperature;
  }
  // 关推理的两种情形：带工具（默认推理档与工具不兼容，见上）；任务声明 noThink（标题 / 摘要这类短活）。
  // 后者此前只有 gedo / bailian 两个 provider 认，OpenAI 这条忽略了：gpt-5.6-luna 按默认档先想一通，
  // 推理 token 与正文共用 max_completion_tokens，标题任务只给 50，于是正文常常是空的 ——
  // 生产上的会话标题退成「My checkup results are in. Can」这种硬截（09-28 发布片实拍，真模型复现）。
  if ((tools || noThink) && toolsNeedNoReasoning(model)) {
    out.reasoning_effort = 'none';
  }
  return out;
}

/**
 * 从 400 的错误文本里认出怪癖；认出来就学下并返回 true（调用方据此重试一次）。
 *
 * 只认这两句非常具体的报错 —— 宽泛匹配会把真正的参数错误也当成怪癖去重试，
 * 白白多打一次外网。
 */
export function learnFromError(model, error) {
  const msg = String(error?.message || error || '');
  let learnedAny = false;
  if (/max_tokens.*not supported|use\s+'?max_completion_tokens/i.test(msg)) {
    learnedAny = learnQuirk(model, 'completion_tokens') || learnedAny;
  }
  if (/'?temperature'?\s+does not support|only the default \(1\) value is supported/i.test(msg)) {
    learnedAny = learnQuirk(model, 'fixed_temperature') || learnedAny;
  }
  if (/function tools with reasoning_effort are not supported|set reasoning_effort to '?none'?/i.test(msg)) {
    learnedAny = learnQuirk(model, 'tools_no_reasoning') || learnedAny;
  }
  return learnedAny;
}

/** 测试用：清空学习表。 */
export function _resetLearned() {
  learned.clear();
}

export default {
  applyModelQuirks, usesCompletionTokens, usesFixedTemperature, toolsNeedNoReasoning,
  learnFromError, learnQuirk, _resetLearned,
};
