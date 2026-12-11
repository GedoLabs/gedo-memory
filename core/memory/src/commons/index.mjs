// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:commons — 旧树：lookup(q) 转给 host.ports.commons.lookup(q)。没绑宿主、宿主没给这个端口（单机的 gedo-memory、包内测试、组合里没装 commons）回 undefined＝commons 不在，src/memory/background.mjs 退回记忆自己那张学制表。旧进程里这个文件经解析期的反向映射落回旧树那一份，不经这里*/
import { hasPort, isBound, port } from '../_host/binding.mjs';

/**
 * 同步（commons.lookup 读进程里的快照，夜里读懂不等外部）。查询只认 kind / region / period / key / lang，带了别的那边抛 bad_query。
 * 端口回了 Promise 当不在（引擎在普通 if 里直接用结果，Promise 会被当成一格答案），不报错——推测照旧走本地表。
 * @param {{ kind: string, region?: string, period?: string, key: string, lang?: string }} q
 * @returns {object | null | undefined}  answer | null（commons 没这一格）| undefined（commons 不在）
 */
export function lookup(q) {
  if (!isBound() || !hasPort('commons')) return undefined;
  const commons = port('commons');
  if (typeof commons.lookup !== 'function') return undefined;
  const a = commons.lookup(q);
  if (a && typeof a.then === 'function') return undefined;
  return a ?? null;
}
