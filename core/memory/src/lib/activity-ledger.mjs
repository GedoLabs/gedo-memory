// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:context — 旧树：exportUserActivity(userId) 转给 host.ports.context.activity(userId)。活跃账（按人、按天、按类的整数计数，没有内容）归 account，记忆包导出（gmp/exporter.mjs）只把它原样放进 activity.json；days / months 两个数组由这里保证在*/
import { port } from '../_host/binding.mjs';

/**
 * 导出用的活跃账，形状与旧树相同：`{ ledger_ver, categories, days: [{ day_local, tz, ledger_ver, raw, valid, valid_by, first_valid }], months: [] }`。
 * 导出方读 days.length 与 months.length，两样都得是数组——旧树没有记录就是空数组，不是缺字段。端口少给了（今天的假端口只给
 * `{ days: [] }`）或给 null 就补成空数组，否则每份导出都会多一条 'activity.json skipped' 的警告。同步调用：端口回 Promise 点名抛
 *（导出方接住记成警告），不当成「没有活跃账」静默吞掉。
 * @param {string} userId
 */
export function exportUserActivity(userId) {
  const a = port('context').activity(userId);
  if (a && typeof a.then === 'function') throw new TypeError('@gedo/memory: host.ports.context.activity must return synchronously (got a Promise)');
  const obj = a && typeof a === 'object' ? a : {};
  return {
    ...obj,
    days: Array.isArray(obj.days) ? obj.days : [],
    months: Array.isArray(obj.months) ? obj.months : [],
  };
}
