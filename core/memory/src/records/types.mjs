// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:records — 旧树：生活记录的 kind 词表与字段校验归 records 模块；这里每次被调到时经 host.ports.plugins.records 的 kinds / kindSchemas / getKind / normalize 现查。没登记 records（gedo-memory 服务装法）＝没有任何 kind：RECORD_KINDS 是空表、describeKindSchemas() 回 {}、getRecordKind 回 null、normalizeRecordInput 回 unknown_kind*/
/**
 * 引擎怎么用这四样（migration/adapters.json importers）：
 *   RECORD_KINDS          对象（kind → 定义），只在函数里读：Object.keys(...)、hasOwnProperty.call(..., kind)、RECORD_KINDS[kind]
 *                         ——所以给一个代理，每次读的时候才问插件要表（插件的 kinds() 要返回旧 RECORD_KINDS 同形的对象）
 *   describeKindSchemas() { [kind]: { required, fields, … } }（extract.service 拼抽取提示）
 *   getRecordKind(kind, userId?)  定义 | null（record-recall；userId 给了才认该用户的自定义表单）
 *   normalizeRecordInput(kind, input, defOverride?)  { ok: true, value } | { ok: false, error, details }
 * 参数原样交给插件，返回值原样交回（normalizeRecordInput 例外：收成旧的 { ok, … } 形状，见函数注释）。
 */
import { plugins } from '../_host/binding.mjs';

const EMPTY = Object.freeze({});

function recordsPlugin() {
  return plugins('records');
}

/** 插件给的 kind 表；没有插件 / 插件没给 = 空表。 */
function kindsTable() {
  const p = recordsPlugin();
  if (!p || typeof p.kinds !== 'function') return EMPTY;
  const t = p.kinds();
  return t && typeof t === 'object' ? t : EMPTY;
}

/**
 * 与旧 RECORD_KINDS 一样能 Object.keys / Object.entries / hasOwnProperty / in / 下标读；只读（写会在严格模式下抛 TypeError）。
 * 目标对象是一个空的可扩展对象，所有读都转给 kindsTable()，描述符一律 configurable（Proxy 不变式要求）。
 */
export const RECORD_KINDS = new Proxy({}, {
  get(_, k) { return kindsTable()[k]; },
  has(_, k) { return k in kindsTable(); },
  ownKeys() { return Reflect.ownKeys(kindsTable()); },
  getOwnPropertyDescriptor(_, k) {
    const d = Object.getOwnPropertyDescriptor(kindsTable(), k);
    if (d) d.configurable = true;
    return d;
  },
  set() { return false; },
  defineProperty() { return false; },
  deleteProperty() { return false; },
});

/** kind 词表的客户端可读形状（旧：无参，返回 { [kind]: { dimension, shape, roles, required, fields, … } }）。 */
export function describeKindSchemas(...args) {
  const p = recordsPlugin();
  if (!p || typeof p.kindSchemas !== 'function') return {};
  const out = p.kindSchemas(...args);
  return out && typeof out === 'object' ? out : {};
}

/** @param {string} kind @param {string|null} [userId] 给了才认该用户的自定义表单 */
export function getRecordKind(kind, userId = null) {
  const p = recordsPlugin();
  if (p && typeof p.getKind === 'function') return p.getKind(kind, userId) ?? null;
  const t = kindsTable();
  return Object.prototype.hasOwnProperty.call(t, kind) ? t[kind] : null;
}

/**
 * 第三参是已解析的定义（自定义表单）；不给就只认内置词表。
 * 调用方一律读 `norm.ok` / `norm.value.{kind,title,fields}` / `norm.details || norm.error`，所以插件的返回值收成旧形状：
 *   { ok: boolean, … }        原样交回（旧形状）
 *   其它对象                   当成草稿本身（PLUGIN_POINTS 今天写的「record 草稿 | null」）→ { ok: true, value }
 *   null / 非对象              拒收 → { ok: false, error: 'invalid_fields', details }（不然 extract.service 读 norm.ok 当场 TypeError）
 */
export function normalizeRecordInput(kind, input = {}, defOverride = null) {
  const p = recordsPlugin();
  if (p && typeof p.normalize === 'function') {
    const out = p.normalize(kind, input, defOverride);
    if (out && typeof out === 'object') return typeof out.ok === 'boolean' ? out : { ok: true, value: out };
    return { ok: false, error: 'invalid_fields', details: `records rejected kind "${kind}"` };
  }
  // 与旧实现认不出 kind 时同形：没有 records 就没有一种 kind 认得出
  return { ok: false, error: 'unknown_kind', details: `kind must be one of: ${Object.keys(kindsTable()).join(', ')}` };
}
