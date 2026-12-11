// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 内核与模块共用的几样纯常量 / 纯函数（内核第 2 轮，11-15）。此前模块要么抄一份副本、要么读内核源码文本去对拍；
 * 搬到合同目录后模块直接 import（合同目录只 import 自己，模块从 `core/kernel/contract/` 取是合法入口）。
 *
 *   ID_SHAPE              内核日志认的「id 形」：事件名与字符串字段只收这个形状，别的记成 invalid_event / 只留长度与哈希
 *   ADAPTER_NAME_RE       专属模型 LoRA 的名字：twin-<用户 id>-v<版本>（只有这个形状能经 options.model 交给 twin 端点）
 *   twinEndpointConfig    专属模型推理端点的配置：地址与密钥两项缺一就 configured: false（不回落 OPENAI_*）
 */

/** id 形：UUID、短 id、枚举、路由、版本号——没有空白、没有非 ASCII、不长。 */
export const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_.:/#+-]{0,79}$/;

export const ADAPTER_NAME_RE = /^twin-[A-Za-z0-9-]{8,64}-v\d{1,4}$/;

/** env 由调用方给（模块传 host.config.env，内核传 process.env）；缺项就不存在：地址与密钥必须显式配。 */
export function twinEndpointConfig(env = {}) {
  const baseURL = String(env.TWIN_LLM_BASE_URL || '').trim();
  const apiKey = String(env.TWIN_LLM_API_KEY || '').trim();
  const baseModel = String(env.TWIN_LLM_BASE_MODEL || 'Qwen/Qwen3.5-9B').trim();
  return { baseURL, apiKey, baseModel, configured: !!(baseURL && apiKey) };
}
