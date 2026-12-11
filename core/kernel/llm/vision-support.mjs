// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 端点「看不看得见图」的判定 —— 聊天读图这一批的路由前提。
 *
 * 为什么要先问再发，不能发出去碰运气：视觉不是能悄悄降级的能力。把图片块发给一个
 * 不认图的端点，OpenAI 兼容层多半直接 400（整轮对话打死），而本地 Ollama 这类更坏
 * ——**静默丢掉图片照常回话**，用户看到的是模型一本正经地编图里的内容。所以路由
 * 必须先判定，判不出来就走另一条路（cheap 槽位先转文字），而不是把风险留给用户。
 *
 * 判据只有两条，按优先级：
 *   1. 显式环境变量（'1'/'true' 开，'0'/'false' 关）。自托管把 CHEAP_BASE_URL /
 *      GEDO_LLM_BASE_URL 指到任意 OpenAI 兼容端点时，下面的名字表必然不认识它，
 *      这是唯一可靠的入口。
 *   2. 模型名匹配，只作缺省。名字表一定会腐烂，所以**不认识一律判 false**：
 *      漏判的代价是多花一次 cheap 调用（一分钱），误判的代价是让用户看模型编故事。
 */

/** 认得出的视觉模型族。短记号（o3/o4/vl）带边界，免得撞上 qwen3、llama3 这类名字。 */
const VISION_MODEL_PATTERNS = [
  /claude/,                     // Claude 3 起全系带视觉，含本仓默认的 sonnet-4-6
  /gpt-4o/, /gpt-4\.1/, /gpt-4-turbo/, /gpt-4-vision/, /gpt-5/, /gpt-6/,   // gpt-5.6-* 与 gpt-6-astra 亦命中
  /(^|[-_:.])o[34](-|$|[-_:.])/,
  /llava/, /bakllava/, /pixtral/, /internvl/, /minicpm-v/, /moondream/, /molmo/,
  /gemma-?3/, /gemini/,
  /(^|[-_:.])vl([-_:.]|$)/,     // qwen2.5-vl / qwen3-vl / *-vl-instruct
  /vision/,
];

/**
 * 环境变量三态：显式开 / 显式关 / 没说（null，交给名字表）。
 * 「没说」必须与「说了关」区分开，否则缺省值会覆盖用户的显式关闭。
 */
export function envVisionFlag(name) {
  const raw = process.env[name];
  if (raw == null) return null;
  const v = String(raw).trim().toLowerCase();
  if (!v) return null;
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  return null;
}

/** 模型名 → 是否带视觉（缺省判据，认不出即 false）。 */
export function modelSupportsVision(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return false;
  return VISION_MODEL_PATTERNS.some(re => re.test(m));
}

/**
 * provider 构造时定下的视觉开关：显式配置 > 环境变量 > null（运行时看模型名）。
 * @returns {boolean|null}
 */
export function resolveVisionFlag(configValue, envName) {
  if (typeof configValue === 'boolean') return configValue;
  return envName ? envVisionFlag(envName) : null;
}

export default { modelSupportsVision, envVisionFlag, resolveVisionFlag };
