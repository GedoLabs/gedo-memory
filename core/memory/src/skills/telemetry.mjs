// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:metering — 旧树：trackSkillEvent(userId, event, props) 转给 host.ports.metering.telemetry(userId, event, props)。事件白名单、props 消毒、OSS 零遥测、删号清得掉都在端口那边（skills / account）；没绑宿主、没给 metering、端口没这个方法、端口抛错，一律什么都不做——埋点不该让功能出错*/
import { hasPort, port } from '../_host/binding.mjs';

/**
 * 记一条技能层事件（引擎今天只记 memory/inbox.service.mjs 的 capture_decided：{ source, kind, decision } 三个枚举，没有内容）。
 * 端口签名提案：metering.telemetry(userId, event, props)——旧树按人记（user_id 进行），删号要按人清，所以 userId 不能丢。
 * @param {string} userId
 * @param {string} event
 * @param {object} [props]
 */
export function trackSkillEvent(userId, event, props = {}) {
  if (!hasPort('metering')) return;
  try {
    const metering = port('metering');
    if (typeof metering.telemetry !== 'function') return;
    const r = metering.telemetry(userId, event, props);
    if (r && typeof r.catch === 'function') r.catch(() => { /* 埋点失败静默 */ });
  } catch {
    // 埋点失败静默：统计不该让功能出错
  }
}
