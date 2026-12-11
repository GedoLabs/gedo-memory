// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆写入侧的轻量开关（零 import）：给抽取提示这类不该为读一个 env 就拉进整个 store 的模块用。
 *
 * `MEMORY_NUMERIC_DUAL_WRITE=on`（记忆模块优化方案 2026-10 §4.2，M3）：数值句碎片与记录草稿同轮配对、
 * 收下回填互链、读时记录行、体征 / 消费草稿补当天日期、P12 提示放开「身边的人 / 宠物的测量值」。缺省关。
 */

const envOn = (v) => ['on', '1', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());

export function numericDualWriteEnabled(env = process.env) {
  return envOn(env.MEMORY_NUMERIC_DUAL_WRITE);
}

export default { numericDualWriteEnabled };
