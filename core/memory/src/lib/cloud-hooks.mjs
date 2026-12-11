// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：闭源能力不再进程内 register，由组合根放进 host.config.cloudHooks（对象或 Map，名字 → 函数）；取不到就是 null，调用方自行降级（与开源构建同）。名字仍须先登记，写错即抛。*/
import { config, isBound } from '../_host/binding.mjs';

/**
 * 全部合法 hook 名（照旧树 KNOWN_HOOKS 的键抄；用途说明见旧树那张表）。名字打错与模块不存在长得一模一样，
 * 所以写错即抛（明确的失败），不静默降级。引擎今天只用 worlds.redactEpisodes（memory/capture.mjs）。
 */
const KNOWN_HOOKS = new Set([
  'assessment.getState',
  'activity.footprints',
  'personaMail.publicEntry',
  'personaMail.access',
  'personaMail.ensureAddress',
  'personaMail.inbox',
  'personaMail.plan',
  'personaMail.send',
  'personaMail.awaitingReply',
  'personaMail.settleAwaiting',
  'worlds.redactEpisodes',
  'worlds.redactSources',
  'worlds.retraceReconcile',
  'worlds.notificationsOpen',
  'worlds.unattended',
]);

function assertKnown(name) {
  if (KNOWN_HOOKS.has(name)) return;
  throw new Error(
    `[cloud-hooks] getCloudHook: 未登记的 hook 名 "${name}"。`
    + `新增跨层能力请先在 KNOWN_HOOKS 里写一行（已登记：${[...KNOWN_HOOKS].join(', ')}）。`
    + '不登记就用，名字打错会静默降级成「功能不存在」，查不出来。',
  );
}

/** @returns {Function|null} */
export function getCloudHook(name) {
  assertKnown(name);
  if (!isBound()) return null;
  const hooks = config().cloudHooks;
  if (!hooks) return null;
  const fn = hooks instanceof Map ? hooks.get(name) : hooks[name];
  return typeof fn === 'function' ? fn : null;
}
