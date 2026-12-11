// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:extract-slots — 旧树：复盘抽取里的「目标信号」（提示块 + 收窄模型输出）归 tasks 模块，这里转给 host.ports.plugins.extractSlots 里 name 为 'goal_signals' 的那一个（buildBlock / normalize）；没人登记＝不加这一块（''）、收窄结果为空（{ events: [], links: [] }）*/
/**
 * 引擎只在 services/extract.service.mjs analyzeConversation 里用：
 *   buildGoalSignalBlock(opts.goalSignals)                               → 拼进系统提示的那一块（string）
 *   normalizeGoalSignals(json.goal_signals, { goalRefs, taskRefs })      → { events, links }，原样放进返回值的 goal_signals
 * 槽名就是模型 JSON 顶层的字段名（goal_signals），登记方 name 用它。
 */
import { plugins } from '../_host/binding.mjs';

const SLOT = 'goal_signals';

function slot() {
  return plugins('extractSlots').find((s) => s && s.name === SLOT) ?? null;
}

/** @param {{ goals?: Array<{ ref: string, title: string, summary?: string|null }>, tasks?: Array<{ ref: string, title: string }> }} input */
export function buildGoalSignalBlock(input = {}) {
  const s = slot();
  if (!s || typeof s.buildBlock !== 'function') return '';
  const block = s.buildBlock(input ?? {});
  return typeof block === 'string' ? block : '';
}

/**
 * @param {unknown} raw 模型给的 goal_signals
 * @param {{ goalRefs?: Iterable<string>, taskRefs?: Iterable<string> }} refs 给过模型的别名
 * @returns {{ events: Array<object>, links: Array<object> }}
 */
export function normalizeGoalSignals(raw, refs = {}) {
  const s = slot();
  if (!s || typeof s.normalize !== 'function') return { events: [], links: [] };
  return s.normalize(raw, refs ?? {}) ?? { events: [], links: [] };
}
