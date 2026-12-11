// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：常量原样抄来（LIFE_DIMENSIONS）。copied from kernel lib/constants.mjs; switch to a re-export of @gedo/kernel/platform when that package has real exports.*/
/**
 * 平台层常量（v2 B5 / 9.1 D4）：与业务无关、被 data 层与 core 层同时引用的枚举放这里，
 * 让 lib/store.mjs 不再反向 import memory/types.mjs（M2 的 lib/store → memory/types 环）。
 * memory/types.mjs 继续 re-export，既有 import 路径不变。
 */

// ── Life-wheel dimensions（生命之花 8 维）──────────────────────────
export const LIFE_DIMENSIONS = [
  'health', 'career', 'family', 'finance',
  'growth', 'social', 'hobby', 'self_realization',
];
