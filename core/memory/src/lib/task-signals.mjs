// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:extract-slots — 旧树：复盘抽取里的「待办信号」（提示块 + 收窄模型输出）归 tasks 模块，这里转给 host.ports.plugins.extractSlots 里 name 为 'task_signals' 的那一个（buildBlock / normalize）；没人登记＝不加这一块（''）、收窄结果为空（[]）*/
/**
 * 引擎只在 services/extract.service.mjs analyzeConversation 里用：
 *   buildTaskSignalBlock(opts.taskSignals)                         → 拼进系统提示的那一块（string；没有开着的待办时旧实现也回 ''）
 *   normalizeTaskSignals(json.task_signals, { taskRefs, text })    → Array<{ ref, verdict, quote, confidence }>，原样放进返回值的 task_signals
 * 槽名就是模型 JSON 顶层的字段名（task_signals），登记方 name 用它。
 */
import { plugins } from '../_host/binding.mjs';

const SLOT = 'task_signals';

function slot() {
  return plugins('extractSlots').find((s) => s && s.name === SLOT) ?? null;
}

/** @param {{ tasks?: Array<{ ref: string, title: string }> }} input */
export function buildTaskSignalBlock(input = {}) {
  const s = slot();
  if (!s || typeof s.buildBlock !== 'function') return '';
  const block = s.buildBlock(input ?? {});
  return typeof block === 'string' ? block : '';
}

/**
 * @param {unknown} raw 模型给的 task_signals
 * @param {{ taskRefs: Iterable<string>, text: string }} ctx 给过模型的别名、这一块的原文
 * @returns {Array<{ ref: string, verdict: 'done'|'dropped', quote: string, confidence: number }>}
 */
export function normalizeTaskSignals(raw, ctx = {}) {
  const s = slot();
  if (!s || typeof s.normalize !== 'function') return [];
  return s.normalize(raw, ctx ?? {}) ?? [];
}
