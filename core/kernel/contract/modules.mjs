// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 模块清单与层序。全仓库唯一的一份：
 * 的映射与图、守卫 的装配都从这里读。
 * 这个目录只 import 自己（contract-self-contained）。
 */

/**
 * 7 个功能模块（官网「功能」菜单原样；记忆是两个包）+ 5 个架构模块，加第 12 个模块 life、第 13 个模块 commons（家里的公共数据查询口：制度格、城、世界公共行的快照；11-28，
 * MEMORY_UNDERSTANDING_LOOP_2026-11 §4.7.2）。world 已独立，不在新树里。
 */
export const MODULES = Object.freeze([
  'kernel', 'runtime', 'memory', 'account', 'sovereignty', 'records', 'skills', 'connect', 'tasks', 'avatar', 'chat', 'ops', 'life', 'commons',
]);

/**
 * 新树之外、图里单独记的桶：组合根、待解散的 me 域、已独立的世界。
 * 人生沙盘 11-24 从这里挪进了 MODULES。
 */
export const BUCKETS = Object.freeze(['app', 'me', 'world']);

/** 层号：只许向下 import（层号更小），同层互引只许 §6 点名的那几对，向上一律走事件或注册表。 */
export const LAYERS = Object.freeze({
  kernel: 0,
  account: 1, sovereignty: 1, commons: 1,   // commons 11-28：记忆（层 2）要读它，它只认内核
  memory: 2, runtime: 2,
  records: 3,
  skills: 4,
  connect: 5,
  tasks: 6, avatar: 6,
  chat: 7, life: 7,
  ops: 8,
});

/** 新树里每个模块的目录（相对仓库根）与包名。 */
export const MODULE_DIRS = Object.freeze({
  kernel: 'core/kernel', runtime: 'core/runtime', memory: 'core/memory',
  account: 'core/blocks/account', sovereignty: 'core/blocks/sovereignty', records: 'core/blocks/records',
  skills: 'core/blocks/skills', connect: 'core/blocks/connect', tasks: 'core/blocks/tasks',
  avatar: 'core/blocks/avatar', chat: 'core/blocks/chat', ops: 'core/blocks/ops', life: 'core/blocks/life', commons: 'core/blocks/commons',
});
export const PACKAGE_NAMES = Object.freeze(Object.fromEntries(MODULES.map((m) => [m, `@gedo/${m}`])));

/**
 * 同层互引里允许的单向对（§6）；没登记的同层对一律走事件或注册表。
 *   avatar->tasks：分身是用任务机器办事的那一方（工作单、派单、授权、深度执行），它 import tasks 的契约并把自己登记成执行方；
 *                  tasks 永不 import avatar（11-03 裁定，见 avatar / tasks 两条车道的契约）。
 *   account->sovereignty：账号读自带密钥是否覆盖某档位。
 */
export const SAME_LAYER_ALLOWED = Object.freeze([
  'avatar->tasks',
  'account->sovereignty',
]);

export function layerOf(mod) { return Object.hasOwn(LAYERS, mod) ? LAYERS[mod] : null; }
export function isModule(name) { return MODULES.includes(name); }
