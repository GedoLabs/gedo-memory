// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 模型三档（CHAT_ACK_DELIVER_MODEL_TIERS_2026-09 §5）。
 *
 *   fast     快档：`ANTHROPIC_FAST_MODEL`（Haiku 5.5）—— 应答句兜底这类「首字要快、一两句话」的活
 *   standard 标准档：`ANTHROPIC_MODEL`（Sonnet 5.6）—— 前台对话与现在走 primary 的一切
 *   deep     深档：`ANTHROPIC_DEEP_MODEL`（Opus 5.6）—— 后台工作单、交办、交付物类任务
 *   economy  省流档：`ECONOMY_MODEL`（缺省 = 快档模型，Haiku 5.5）—— 本月智能额度用完之后的对话与后台单
 *            （QUOTA_NO_CLIFF_2026-11 §3）。与 fast 分开命名：fast 要「首字快」，economy 要「花得少」，
 *            两者以后会指向不同的模型（别家廉价模型 / 专属模型）；换模型只改 env 与 router，入口不变。
 *
 * **`ANTHROPIC_DEEP_MODEL` 没设 = 深档不存在**：请求 `lane:'deep'` 的调用一律按标准档
 * 处理（模型 / effort / max_tokens 全是旧值），所以这一层可以先合进去、生产按 env 灰度。
 * 套餐（free / pro / ultra）不影响档位——那是额度的事，不是模型的事（§5.1）。
 *
 * 这里只做「档 → 模型 / effort / max_tokens」的解析，纯函数、只读 env；请求体怎么组
 * （effort 放哪、哪些模型不收强制 tool_choice、要带哪些 beta 头）在 anthropic.provider。
 */

import { getTask } from './tasks.mjs';

export const LANES = Object.freeze(['fast', 'standard', 'deep', 'economy']);

/** 深档模型名（未配置 → null）。 */
export function deepModel() {
  const m = (process.env.ANTHROPIC_DEEP_MODEL || '').trim();
  return m || null;
}

/** 深档是否已配置（配置了才存在「深档」这回事）。 */
export function isDeepLaneConfigured() {
  return !!deepModel();
}

/** 快档模型名（缺省 Haiku 5.5，2026-10-08 起；此前 Haiku 4.5）。 */
export function fastModel() {
  return (process.env.ANTHROPIC_FAST_MODEL || '').trim() || 'claude-haiku-5-5';
}

/** 省流档模型名（缺省跟快档同一个）。不进公开面：调用方只说 `lane:'economy'`。 */
function economyModel() {
  return (process.env.ECONOMY_MODEL || '').trim() || fastModel();
}

/**
 * 归一化调用方给的 lane：认识的四档照收，其余（含没给）一律 standard；
 * 深档没配置时 deep 也退回 standard —— 这是「未设即旧行为」的实现点。
 */
export function normalizeLane(lane) {
  if (lane === 'deep') return isDeepLaneConfigured() ? 'deep' : 'standard';
  if (lane === 'economy') return 'economy';
  return lane === 'fast' ? 'fast' : 'standard';
}

/**
 * 某档的 effort。深档缺省 medium（Opus 5.6 的官方默认与建议起点）；标准档缺省不发（= API 默认：Sonnet 5.6 是 medium，
 * 5.5 及以前是 high；`ANTHROPIC_STANDARD_EFFORT` 可改，§5.4 的 A/B 用它）；快档缺省 low（`ANTHROPIC_FAST_EFFORT` 可改）：Haiku 5.5 没设
 * `thinking` 就是自适应思考、默认 medium，快档要的是首字快，low 让它在简单请求上直接不想。
 * 快档配回 Haiku 4.5 时这个值被 supportsEffort 挡掉，不会 400。
 */
export function laneEffort(lane) {
  const l = normalizeLane(lane);
  if (l === 'deep') return (process.env.ANTHROPIC_DEEP_EFFORT || '').trim() || 'medium';
  if (l === 'standard') return (process.env.ANTHROPIC_STANDARD_EFFORT || '').trim() || null;
  // 省流档缺省 low：Haiku 5.5 不写 effort 是 medium，额度用完之后的回合要的是花得少
  if (l === 'economy') return (process.env.ECONOMY_EFFORT || '').trim() || 'low';
  return (process.env.ANTHROPIC_FAST_EFFORT || '').trim() || 'low';
}

/**
 * 某档的 max_tokens。深档缺省 32k：思考计入 max_tokens，沿用 4096 会把回答截断
 *（通话那边真踩过「说完『我给你规划一份』之后再无下文」）。其余档由调用方 / provider 缺省决定。
 */
export function laneMaxTokens(lane, fallback) {
  const l = normalizeLane(lane);
  if (l === 'deep') return Number(process.env.ANTHROPIC_DEEP_MAX_TOKENS) || 32000;
  return fallback;
}

/**
 * 解析一次调用的模型 / effort / max_tokens。
 *
 * 优先级：调用方显式 `options.model`（通话口播就是这么指定 Haiku 的）> 档位 > provider 缺省。
 * 显式给了 model 的调用**不**按档位改 effort / max_tokens（它自己知道要什么）。
 *
 * @param {object} options 调用方 options（读 lane / model / effort / maxTokens）
 * @param {{ model: string, maxTokens: number }} defaults provider 的缺省
 */
export function resolveLane(options = {}, defaults = {}) {
  const lane = normalizeLane(options.lane);
  if (options.model) {
    return {
      lane,
      model: options.model,
      effort: options.effort || null,
      maxTokens: options.maxTokens || defaults.maxTokens,
      explicitModel: true,
    };
  }
  const model = lane === 'deep' ? deepModel() : lane === 'fast' ? fastModel() : lane === 'economy' ? economyModel() : defaults.model;
  return {
    lane,
    model,
    effort: options.effort || laneEffort(lane),
    maxTokens: options.maxTokens || laneMaxTokens(lane, defaults.maxTokens),
    explicitModel: false,
  };
}

/**
 * 按任务注册表给档：任务定义自带 lane（'deep' / 'fast'）就用它，其余不指定（= 调用方 options / provider 缺省）。
 * 旧树在这里钉着四个深档任务名（plan.goal / insight.report / review.generate / memory.dimensions.assess）——
 * 内核不认识业务任务，这四条回到各模块的 llm-tasks.mjs 时要带 `lane: 'deep'`，否则悄悄走标准档（K3 禁止的降档）。
 * 主对话不经 runTask，它的档由调用方按回合类型定。
 */
export function laneForTask(taskId) {
  const lane = getTask(String(taskId || ''))?.lane;
  return lane === 'deep' || lane === 'fast' ? lane : null;
}

/**
 * 哪些模型不收强制 tool_choice（any / tool）：Opus / Sonnet 5.5、5.6 与 Fable / Mythos 5 系列（迁移指南）。
 * 按小版本单列：`sonnet-5` / `opus-5` 收强制，而 5.5、5.6 发 any / tool 整个请求 400。**升下一代时这里要加行。**
 */
const NO_FORCED_TOOL_CHOICE = ['opus-5-6', 'sonnet-5-6', 'opus-5-5', 'sonnet-5-5', 'fable-5', 'mythos-5'];

export function supportsForcedToolChoice(model) {
  const m = String(model || '').toLowerCase();
  return !NO_FORCED_TOOL_CHOICE.some((k) => m.includes(k));
}

/**
 * 哪些模型不收 `output_config.effort`。判据写成「哪些不收」（与 NO_SAMPLING 同一条理由）：
 * effort 从 Opus 4.5 起支持，Haiku 4.5 与 Sonnet 4.5 及更早不支持。Haiku 5.5 是第一个收 effort 的
 * Haiku（缺省 medium），所以这里只列 `haiku-4`——写成通名 `haiku` 会把 5.5 的 effort 静默吞掉。
 */
const NO_EFFORT = ['haiku-4', 'sonnet-4-5', 'opus-4-1', 'opus-4-0', 'claude-3'];

export function supportsEffort(model) {
  const m = String(model || '').toLowerCase();
  return !NO_EFFORT.some((k) => m.includes(k));
}

/**
 * 思考块绑模型与对话（preserved thinking）的模型：Opus 5.5 / 5.6、Sonnet 5.6 与 Fable / Mythos 5 系列。
 * 对它们显式声明 `prefix_mismatch_behavior:'drop_block'`——本账号（2026-08-31 前建）不默认强制，
 * 但显式声明让「静默丢块」变成 `input_transformations` 里看得见的一行。
 * **5.6 起对所有账号强制**：改过前面的历史（system / 工具表 / 早先的消息）再带着思考块发过去，不声明就是 400；所以 Sonnet 5.6 也在列。
 * 它的思考本来就关不掉，补上 `thinking` 不改变它想不想；没要「深度思考」的调用用 `display:'omitted'`（见 thinkingDisplay）。
 *
 * Sonnet 5.5 的思考块同样绑对话，但**不列进来**：列进来就得在每个请求上补 `thinking`，
 * 标准档的「深度思考」开关（ENABLE_ADAPTIVE_THINKING）与强制工具那一轮的「不开思考」都会失效。
 * 本账号不默认强制绑定，所以不声明与 Sonnet 5 时的行为相同。Haiku 5.5 同理不列，而且更不能列：
 * 通话口播在它上面关着思考（见 thinkingOffParam），`block_binding` 配 `disabled` 整个请求 400。
 */
const PRESERVED_THINKING = ['opus-5-6', 'sonnet-5-6', 'opus-5-5', 'fable-5', 'mythos-5'];

export function hasPreservedThinking(model) {
  const m = String(model || '').toLowerCase();
  return PRESERVED_THINKING.some((k) => m.includes(k));
}

/**
 * 调用方没要思考、只是为了声明绑定才补上 `thinking` 时，思考文本给不给看。
 * 深档那几个照旧 summarized；Sonnet 5.6 是标准档，用户没开「深度思考」就不该冒出思考那一栏——omitted 与它不写 `thinking` 时相同。
 */
export function thinkingDisplay(model) {
  return String(model || '').toLowerCase().includes('sonnet') ? 'omitted' : 'summarized';
}

/**
 * 服务端拒答兜底（`fallbacks:'default'`）适用的模型：跑安全分类器的那几代（Sonnet 5.5 拒答后退到 Sonnet 5 重试，5.6 退到 5.5）。
 * Haiku 5.5 也跑分类器，但**没有服务端兜底**：给 `'default'` 拒了照样是拒，给模型列表直接 400——不能列。
 */
const SERVER_FALLBACK = ['opus-5', 'sonnet-5-6', 'sonnet-5-5', 'fable-5', 'mythos-5'];

export function wantsServerFallback(model) {
  if (process.env.ANTHROPIC_SERVER_FALLBACKS === '0') return false;
  const m = String(model || '').toLowerCase();
  return SERVER_FALLBACK.some((k) => m.includes(k));
}

/**
 * 调用方明说「这一轮不想」（`options.thinking === false`）时要不要显式发 `thinking: { type: 'disabled' }`。
 *
 * Haiku 4.5 不开就不想；Haiku 5.5 **不写 `thinking` 就是自适应思考**（缺省 medium）——通话口播那条
 * 「说话的那一档要的是快」会凭空多出一段想的时间：首字晚，电话那头一片死寂。所以对它显式关掉，
 * 行为与 4.5 一致。只列 Haiku 5.5：Sonnet / Opus 5.5、5.6 发 `disabled` 整个请求 400（通话想事那一档
 * 跟主模型走，同样带着 `thinking:false`）；Haiku 5.5 在 xhigh / max 上也不收 `disabled`，那两档不发。
 */
const THINKING_OFF_OK = ['haiku-5'];

export function thinkingOffParam(model, effort) {
  const m = String(model || '').toLowerCase();
  if (!THINKING_OFF_OK.some((k) => m.includes(k))) return null;
  if (effort === 'xhigh' || effort === 'max') return null;
  return { type: 'disabled' };
}

/**
 * 收不收 `defer_loading`（工具表二段式，./tool-defer.mjs）。官方文档（tool search，12-20 核）列的支持面：Claude 4.5 及以后，
 * 但点名的是 Haiku 4.5、Opus 4.5 起、Sonnet 4.6 起——Sonnet 4.5 不在单子上。
 * 判据写成「哪些收」（与 NO_SAMPLING 反着）：判错成「收」是整个请求 400、静默掉到别家；判错成「不收」只是这次发全量、和今天一样。
 * 新模型没进单子就是不收起，补一行即可。`sonnet-5` 也命中 `sonnet-5-5` / `5-6`，`opus-5` 同理。
 */
const TOOL_DEFER = ['fable-5', 'mythos-5', 'opus-5', 'sonnet-5', 'haiku-5', 'opus-4-8', 'opus-4-7', 'opus-4-6', 'opus-4-5', 'sonnet-4-6', 'haiku-4-5'];

export function supportsToolDefer(model) {
  const m = String(model || '').toLowerCase();
  return TOOL_DEFER.some((k) => m.includes(k));
}

export const BETA_THINKING_BINDING = 'thinking-binding-controls-2026-08-01';
export const BETA_SERVER_FALLBACK = 'server-side-fallback-2026-07-01';
export const BETA_CONTEXT_MANAGEMENT = 'context-management-2025-06-27';

/**
 * 省流档工具循环里保留不清的工具（计划、步骤、追问、技能说明书、交办）：清掉它们，模型就忘了自己在办哪一步。
 * 网页、检索、记录这些「读进来的东西」才是越攒越大的那部分。
 * `load_tools`（./tool-defer.mjs 的 LOAD_TOOLS）同理：它的结果清掉，装上的工具就跟着没了，模型会接着调一件已经看不见的工具。
 */
const ECONOMY_KEEP_TOOLS = Object.freeze(['deep_work_plan', 'deep_work_step', 'ask_user', 'use_skill', 'plan_goal', 'breakdown_task', 'hand_off', 'load_tools']);

/**
 * 省流档的服务端上下文清理（QUOTA_NO_CLIFF_2026-11 §3.1.1 第 1 条）：Haiku 5.5 一次请求的提示过 100K 整次按高价卡计，
 * 提示到 8 万就让 API 在请求到达模型之前清掉最早的工具结果（保留最近 4 次、每次至少清 1.5 万，计划 / 步骤类不清）。
 * 我们自己存的完整历史不受影响；代价是每清一次、清理点之后的缓存要重写一遍。
 * **`ECONOMY_CONTEXT_EDITING=1` 才开**：官方文档没写计费按清理前还是清理后，拿一次真实请求对过 usage 再默认打开。
 * @returns {object|null} 要放进请求体的 `context_management`
 */
export function economyContextManagement(lane, { hasTools = false } = {}) {
  if (normalizeLane(lane) !== 'economy' || !hasTools) return null;
  if (String(process.env.ECONOMY_CONTEXT_EDITING || '').trim() !== '1') return null;
  return {
    edits: [{
      type: 'clear_tool_uses_20250919',
      trigger: { type: 'input_tokens', value: 80_000 },
      keep: { type: 'tool_uses', value: 4 },
      clear_at_least: { type: 'input_tokens', value: 15_000 },
      exclude_tools: [...ECONOMY_KEEP_TOOLS],
    }],
  };
}

export default {
  LANES, deepModel, isDeepLaneConfigured, fastModel, normalizeLane, laneEffort, laneMaxTokens,
  resolveLane, laneForTask, supportsForcedToolChoice, supportsEffort, hasPreservedThinking,
  wantsServerFallback, thinkingOffParam, supportsToolDefer, BETA_THINKING_BINDING, BETA_SERVER_FALLBACK,
};
