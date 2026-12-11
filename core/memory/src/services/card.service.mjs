// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:records — 旧树：聚合卡（记录按卡型分组、数值服务端算好）归 records 模块，这里 buildCards 转给 host.ports.plugins.records.buildCards(userId, opts)；没登记 records＝一张卡都没有（{ today, timezone: 'UTC', cards: [] }）*/
/**
 * 引擎只在 memory/context-builder.mjs 里用它：`const { cards } = await buildCards(userId, { forAI: true })`。
 * 返回值与旧函数同形 { today, timezone, cards }；插件要是按 PLUGIN_POINTS 的旧写法只回卡片数组，这里补成同形。
 * 降级时 today / timezone 取旧实现读不到账号时区时的兜底（UTC 日期、'UTC'）。
 */
import { plugins } from '../_host/binding.mjs';

function emptyCards(now) {
  const d = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  return { today: d.toISOString().slice(0, 10), timezone: 'UTC', cards: [] };
}

/**
 * @param {string} userId
 * @param {{ dimension?: string|null, context?: string|null, forAI?: boolean, surface?: string|null, order?: string, now?: Date }} [opts]
 * @returns {Promise<{ today: string, timezone: string, cards: object[] }>}
 */
export async function buildCards(userId, opts = {}) {
  const p = plugins('records');
  if (!p || typeof p.buildCards !== 'function') return emptyCards(opts?.now);
  const out = await p.buildCards(userId, opts);
  if (Array.isArray(out)) return { ...emptyCards(opts?.now), cards: out };
  if (out && typeof out === 'object' && Array.isArray(out.cards)) return out;
  return emptyCards(opts?.now);
}
