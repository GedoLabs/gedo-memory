// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:records — 旧树：记录类型名 / 字段名的三语标签归 records 模块，这里转给 host.ports.plugins.records 的 kindLabel / fieldLabel；没登记 records＝null（与旧函数认不出时同值，调用方退回原键名）*/
import { plugins } from '../_host/binding.mjs';

/** 类型名；认不出的 kind（自定义表单）回 null，由调用方用表单自己的名字。 */
export function recordKindLabel(kind, lang = 'en') {
  const p = plugins('records');
  if (!p || typeof p.kindLabel !== 'function') return null;
  return p.kindLabel(kind, lang) || null;
}

/** 字段名；没有的键回 null（调用方退回原键名）。 */
export function recordFieldLabel(key, lang = 'en') {
  const p = plugins('records');
  if (!p || typeof p.fieldLabel !== 'function') return null;
  return p.fieldLabel(key, lang) || null;
}
