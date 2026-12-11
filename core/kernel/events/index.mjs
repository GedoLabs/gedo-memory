// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/kernel/events 的公开面：按 core/kernel/contract/public.json 原名导出（实测别的模块今天拿走的符号）。
 * 子模块内部文件可以互相 import；别的模块只许从这里拿。要加导出先加进 public.json 的口径。
 */
export { activityHappened, jobChanged, noticeChanged } from './live-bus.mjs';
export { DELIVERABLE_PHASES, JOB_FAIL_REASONS, JOB_PHASES, PAGE_CHECK_STATUSES, TERMINAL_JOB_PHASES, RENDITION_ROLES, RETENTION_CLASSES, appendActivity, makeActivity, normalizeDeliverableKind, normalizeFailReason, normalizeJobPhase, normalizeProgress, withStalled } from './live-contract.mjs';
export { subscribe, wireUserEvents } from './user-events.service.mjs';

/**
 * 第 1 轮（11-03）切反向引用 ④ 时新定的契约面（不在 public.json 的实测口径里，旧树没有）：
 *   · 命名事件总线 emit / on / off —— 组合根把它接成 host.kernel.events（host.emit / host.on 落到这里），事件流从这里订；
 *   · 事件流的帧表 LIVE_EVENTS（`<发布者>.<后缀>` → 帧与字段）与发布方的自检 assertLiveEventPayload；
 *   · userEventStats 给健康页。
 */
export { emit, off, on } from './live-bus.mjs';
export { LIVE_EVENTS, LIVE_EVENT_ALIASES, LIVE_EVENT_TYPES, LIVE_FRAME_EVENTS, LIVE_PUBLISHERS, NOTICE_KINDS, assertLiveEventPayload, checkLiveEventPayload, liveEventName, liveEventSpec } from './live-contract.mjs';
export { userEventStats } from './user-events.service.mjs';
