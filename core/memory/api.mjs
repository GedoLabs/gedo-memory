// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/memory 的真实现入口：createApi(host) → 契约 OPERATIONS 形状的对象。
 * 组合根把它放进上层模块的 host.modules.memory。
 *
 * 整台引擎：src/ 里是旧树原样拷来的 150 个文件（migration/ledger.json），它们 import 的内核与产品文件由同路径的适配器接住
 *（migration/adapters.json），适配器只经 src/_host/binding.mjs 拿宿主。createApi 先把宿主绑上，再交出三张表：
 *   ops/static.mjs   纯函数与常量（与假实现共用）
 *   ops/engine.mjs   有状态的操作 → 原样拷来的那个函数
 *   ops/shims.mjs    去掉旧签名里 store 参数的那 5 个（contract/signatures.mjs）
 *   ops/added.mjs    上层点名新加的操作（contract/added.mjs）
 * 一个进程一个引擎实例（与旧树同）：再调一次 createApi 会把宿主换成新的。
 *
 * host：core/kernel/contract/host.mjs 的形状；host.ports 由上层模块的 providePorts 提供（./host/ports.mjs 校验）；
 * host.config：dataDir（数据根）、pgPool（pgvector 用，不给＝不走 PG）、cloudHooks、appPublicUrl、enableLlm。
 */
import { OPERATIONS } from './contract/index.mjs';
import { STATIC_OPS } from './ops/static.mjs';
import { ENGINE_OPS } from './ops/engine.mjs';
import { ADDED_IMPL } from './ops/added.mjs';
import { SHIMS } from './ops/shims.mjs';
import { assertPorts } from './host/ports.mjs';
import { bindHost } from './src/_host/binding.mjs';

const TABLE = Object.freeze({ ...STATIC_OPS, ...ENGINE_OPS, ...SHIMS, ...ADDED_IMPL });

/** 已经能用的操作：契约里的每一个（第 2、3 段已整体搬入；换装前要做的是对照与切边的收尾，见 AGENTS.md）。 */
export const BUILT = Object.freeze(Object.keys(OPERATIONS).filter((n) => TABLE[n] !== undefined).sort());

export function createApi(host) {
  if (!host || typeof host !== 'object') throw new TypeError('createApi(host): host is required');
  if (host.ports) assertPorts(host.ports, { partial: true });
  bindHost(host);
  const api = {};
  for (const name of Object.keys(OPERATIONS)) if (TABLE[name] !== undefined) api[name] = TABLE[name];
  return Object.freeze(api);
}
