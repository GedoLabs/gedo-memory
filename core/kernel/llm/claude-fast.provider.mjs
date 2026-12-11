// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 具名车道 `claude_fast`（evals/memory-bench/ASSESSMENT.md §9.3 E1）——记忆抽取 / 复盘这类感知任务用的 Claude 快模型。
 *
 * 为什么不是现成的办法：
 *   · `TASK_ROUTE_*=primary` 落在对话主模型（Sonnet 5.5，单价是 Haiku 的 20 倍），且 primary 内部失败时
 *     互切到 OpenAI 的对话备胎，不是 cheap 车道；
 *   · 改 `ANTHROPIC_MODEL` 会把对话一起改掉；
 *   · `lane:'fast'` 档只给调用方显式指定，任务注册表没有按任务选快档的口子（lanes.laneForTask 只认深档）。
 *
 * 所以照 cheap / twin / gedo 的写法注册一条具名车道：一个绑在 `fastModel()`（`ANTHROPIC_FAST_MODEL`，缺省
 * Haiku 5.5）上的 AnthropicProvider。runTask 对具名车道是直连（不经 router.chat 的主备互切），降级只走
 * 任务路由串里的下一条车道（`TASK_ROUTE_MEMORY_EXTRACT=claude_fast,cheap,gedo`）。
 *
 * 开关（全部 env、删 env 即回滚）：
 *   CLAUDE_FAST_LANE=on            注册这条车道（还要 Anthropic key 解析得到）；缺省不注册
 *   CLAUDE_FAST_EFFORT=low         车道自己的 effort（low | medium | high），**不借** ANTHROPIC_STANDARD_EFFORT
 *   CLAUDE_FAST_THINKING=adaptive  思考（adaptive | off，E4）。Haiku 5.5 不写 `thinking` 就是自适应思考，思考 token
 *                                  按输出计费、也计入 max_tokens；off 发 `{type:'disabled'}`（lanes.thinkingOffParam，
 *                                  Haiku 5.5 在 effort ≤ high 时收）
 *   CLAUDE_FAST_STRUCTURED=on      有严格 schema 的任务走结构化输出（output_config.format，E5；缺省开，off 关）。
 *                                  schema 在 strict-schemas.mjs，经 SDK 自己的转换器发出；提示里那句 JSON 规则与
 *                                  router 的 ajv 校验照旧留着兜底
 *   CLAUDE_FAST_THINKING_HEADROOM  思考开着时在调用方给的 max_tokens（P7 extractionMaxTokens）之上再加的余量；
 *                                  缺省按 effort：low 2000 / medium 4000 / high 8000。pilot 里 Haiku 一档 6 次失败有 4 次
 *                                  是 JSON 截断——缺省 effort medium 的思考吃掉了 memory.extract 那 1,400 的上限
 *
 * 车道是钉死的：不认 options.lane（深档 / 快档与它无关）、不认 options.model——provenance.model 报的就是
 * 实际调用的模型（评测账本按它记成本）。
 */

import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema.mjs';
import { AnthropicProvider } from './anthropic.provider.mjs';
import { fastModel } from './lanes.mjs';

export const CLAUDE_FAST_LANE = 'claude_fast';

const EFFORTS = ['low', 'medium', 'high'];

function envOn(v) {
  return ['on', '1', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());
}

/** `CLAUDE_FAST_LANE=on` 才注册这条车道。 */
export function claudeFastLaneEnabled(env = process.env) {
  return envOn(env.CLAUDE_FAST_LANE);
}

/** 车道 effort：`CLAUDE_FAST_EFFORT`（low | medium | high），缺省 low；认不出的值回落 low。 */
export function claudeFastEffort(env = process.env) {
  const v = String(env.CLAUDE_FAST_EFFORT || '').trim().toLowerCase();
  return EFFORTS.includes(v) ? v : 'low';
}

/** 思考：`CLAUDE_FAST_THINKING=off` 关（disabled 也认），其余一律 adaptive（= 不写 thinking，模型自己决定想不想）。 */
export function claudeFastThinking(env = process.env) {
  const v = String(env.CLAUDE_FAST_THINKING || '').trim().toLowerCase();
  return v === 'off' || v === 'disabled' ? 'off' : 'adaptive';
}

/** 结构化输出：`CLAUDE_FAST_STRUCTURED=off` 关（0 / false 也认），缺省开。 */
export function claudeFastStructured(env = process.env) {
  const v = String(env.CLAUDE_FAST_STRUCTURED ?? '').trim().toLowerCase();
  return !['off', '0', 'false', 'no'].includes(v);
}

const DEFAULT_HEADROOM = { low: 2000, medium: 4000, high: 8000 };

/** 思考开着时 max_tokens 的余量：`CLAUDE_FAST_THINKING_HEADROOM`（非负整数）优先，否则按 effort。 */
export function claudeFastThinkingHeadroom(effort, env = process.env) {
  const raw = String(env.CLAUDE_FAST_THINKING_HEADROOM ?? '').trim();
  const n = raw === '' ? NaN : Math.floor(Number(raw));
  if (Number.isFinite(n) && n >= 0) return n;
  return DEFAULT_HEADROOM[effort] ?? DEFAULT_HEADROOM.low;
}

export class ClaudeFastProvider extends AnthropicProvider {
  constructor(config = {}) {
    super({ ...config, model: config.model || fastModel() });
    this.laneName = CLAUDE_FAST_LANE;
    this.effort = config.effort || claudeFastEffort();
    this.thinking = config.thinking || claudeFastThinking();
    this.structured = config.structured ?? claudeFastStructured();
    this.thinkingHeadroom = this.thinking === 'off' ? 0 : claudeFastThinkingHeadroom(this.effort);
  }

  describe() {
    return { ...super.describe(), lane: CLAUDE_FAST_LANE, effort: this.effort, thinking: this.thinking, structured: this.structured };
  }

  /** router 据此决定要不要把任务的严格 schema 交过来（对话主模型那条 AnthropicProvider 没有这个方法）。 */
  supportsStructuredOutput() {
    return !!this.structured;
  }

  /**
   * 钉死模型与 effort。prefix cache 走标准档的 1 小时 TTL（lane: 'standard'）：抽取前缀全体用户共用。
   * 思考开着时在调用方给的上限之上加余量（思考计入 max_tokens，不加就是截断）。
   * @returns {{ lane: string, model: string, effort: string, maxTokens: number, explicitModel: boolean }}
   */
  _lane(options = {}) {
    return {
      lane: 'standard',
      model: this.model,
      effort: this.effort,
      maxTokens: (options.maxTokens || this.maxTokens) + this.thinkingHeadroom,
      explicitModel: false,
    };
  }

  /**
   * 拒答（安全分类器，HTTP 200 + stop_reason refusal，正文多半是空的）当失败抛出，带 `code: 'refusal'`：
   * router 认这个码，不在同一条车道上再试一次（同一段内容再问一遍还是拒），直接走路由串里的下一条
   *（E2：claude_fast,cheap,gedo）。Haiku 5.5 跑分类器但没有服务端兜底（lanes.wantsServerFallback），
   * 所以兜底只能在这一层。错误信息里带分类，评测按它数拒答率（ASSESSMENT §9.4）。
   */
  async chat(messages, options = {}) {
    // 思考由车道配置定，不由调用方定：off → thinking:false → provider 发 {type:'disabled'}；adaptive → 不写
    const { strictSchema, ...rest } = options;
    const callOptions = { ...rest, thinking: this.thinking === 'off' ? false : undefined };
    // 结构化输出：schema 过一遍 SDK 自己的转换器（strict-schemas.mjs 的测试断言它是不动点，即没有关键字被悄悄折掉）
    if (this.structured && strictSchema) {
      callOptions.outputFormat = { type: 'json_schema', schema: transformJSONSchema(strictSchema) };
    }
    const res = await super.chat(messages, callOptions);
    if (res?.stopReason === 'refusal') {
      const err = new Error(`refusal (${res.stopDetails?.category || 'unknown'})`);
      err.code = 'refusal';
      throw err;
    }
    return res;
  }
}

export default { ClaudeFastProvider, CLAUDE_FAST_LANE, claudeFastLaneEnabled, claudeFastEffort, claudeFastThinking, claudeFastThinkingHeadroom, claudeFastStructured };
