// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:records — 旧树：收件箱「记录建议」那句话（随账号语言）归 records 模块，这里转给 host.ports.plugins.records.suggestContent(lang, title)；没登记 records＝空串*/
import { plugins } from '../_host/binding.mjs';

/**
 * 夜间整合 suggestRecords（memory/consolidation.service.mjs）拼 record_suggest 候选的 content 时调。
 * 参数顺序与旧函数一致：(lang, title)。
 */
export function recordSuggestContent(lang, title) {
  const p = plugins('records');
  if (!p || typeof p.suggestContent !== 'function') return '';
  const s = p.suggestContent(lang, title);
  return typeof s === 'string' ? s : '';
}
