// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 工作 / 动态 / 卡片 / 交付物的状态契约 —— 后端这一份。
 *
 * **权威在 TS 契约包**：`packages/api-contract/src/live.ts`（相位、进度块、动态行、交付物）与
 * `packages/genui-schema/src/cards.ts`（卡片相位）。后端是纯 .mjs 吃不了 TS，所以词表在这里镜像一份；
 * `core/kernel/test/events/live-contract.test.mjs` 读那两个文件逐项比对 —— 改词表两边一起改，否则内核测试红。
 *
 * 一条原则：快照是真相，事件是提示。这里只放词表与纯函数（不碰存储、不碰网络），
 * 各来源（深度执行、工作单、委托、沙箱、交付物）的投影各在各的模块里，出口统一成这套词。
 *
 * 内核这一份比旧树多了最后一节「总线事件」（第 1 轮搬入，切反向引用 ④）：事件流（user-events）不再 import
 * 发布者，只订 live-bus 上的命名事件；哪个事件装成哪种帧、载荷带哪些字段，就是下面那张表——内核与模块之间的契约。
 */
import { MODULES } from '../contract/modules.mjs';

// ── 工作 ────────────────────────────────────────────────────────────────────

export const JOB_PHASES = Object.freeze(['queued', 'working', 'needs_you', 'paused', 'done', 'failed', 'cancelled', 'expired']);
export const TERMINAL_JOB_PHASES = Object.freeze(['done', 'failed', 'cancelled', 'expired']);
export const JOB_NEEDS = Object.freeze(['answer', 'confirm', 'grant', 'takeover', 'review']);
export const JOB_FAIL_REASONS = Object.freeze(['timeout', 'blocked', 'quota', 'upstream', 'interrupted', 'policy', 'invalid_output']);
export const JOB_KINDS = Object.freeze(['deep_work', 'work_order', 'delegation_run', 'sandbox', 'browse', 'watch', 'export', 'media']);
export const JOB_ACTOR_KINDS = Object.freeze(['avatar', 'external', 'person']);
export const AVATAR_HANDS = Object.freeze(['mail', 'browser', 'computer', 'phone']);
export const PROGRESS_STAGES = Object.freeze(['planning', 'searching', 'reading', 'computing', 'rendering', 'checking', 'uploading', 'waiting']);
export const ACTIVITY_VERBS = Object.freeze(['search', 'open', 'read', 'fill', 'click', 'compute', 'render', 'check', 'upload', 'wait', 'ask', 'blocked', 'handoff']);

export const PROGRESS_HEARTBEAT_S = 30;
export const PROGRESS_STALL_BEATS = 2;
export const ACTIVITY_KEEP = 20;

// ── 交付物 ──────────────────────────────────────────────────────────────────

export const DELIVERABLE_KINDS = Object.freeze(['document', 'page', 'image', 'pdf', 'sheet', 'animation', 'video', 'audio', 'evidence', 'file']);
export const DELIVERABLE_PHASES = Object.freeze(['queued', 'generating', 'ready', 'failed', 'expired', 'superseded']);
export const RENDITION_ROLES = Object.freeze(['original', 'preview', 'poster', 'thumb', 'pdf', 'text']);
export const RETENTION_CLASSES = Object.freeze(['keep', 'evidence', 'partial']);
/** 页面自检的结论（S5）：开过一遍且干净 / 有外部引用或有报错 / 没条件开一遍。 */
export const PAGE_CHECK_STATUSES = Object.freeze(['passed', 'failed', 'unchecked']);

// ── 卡片 ────────────────────────────────────────────────────────────────────

export const CARD_PHASES = Object.freeze(['live', 'needs_you', 'final', 'failed', 'expired', 'superseded']);
/** 确认卡的结局（genui-schema cards.ts 的 EXTERNAL_ACTION_OUTCOMES）。 */
export const EXTERNAL_ACTION_OUTCOMES = Object.freeze(['executed', 'failed', 'cancelled', 'unknown']);

// ── 事件 ────────────────────────────────────────────────────────────────────

export const LIVE_EVENT_TYPES = Object.freeze(['job', 'activity', 'card', 'deliverable', 'notice']);

/** notice 帧的 kind：铃铛 / 收件箱（记忆候选）/ 来源库 / Gedo 世界（带 world_id、不带正文）/「等你确认」的数可能变了（12-24）。 */
export const NOTICE_KINDS = Object.freeze(['notification', 'inbox', 'sources', 'world', 'waiting']);
export const WORLD_ID_RE = /^[a-z_][a-z0-9_]{0,39}$/;

// ── 总线事件──────────
//
// 用户级事件流（user-events.service）是**订阅者**：它不 import 任何发布者，只订 live-bus 上的命名事件，
// 按这张表把事件装成上面五种帧（帧的形状＝packages/api-contract live.ts 的 LiveEventMap，客户端不变）。
//
// 事件名 = `<发布者>.<后缀>`（与 manifest 的规矩同：前缀是发布模块名，一个名字只有一个发布者）。
// 五个后缀任何模块都可以用自己的前缀发（`host.emit('tasks.job_changed', …)`），内核自己发的用 `kernel.`
// （live-bus 的三个旧助手 jobChanged / activityHappened / noticeChanged 就发 kernel.*）。
// 载荷一律 snake_case，`user_id` 必填；别带用户写的长文——快照里本来就有的字段不算。
//
//   job_changed          { user_id, job_id, job }              job＝整份 JobSnapshot（旧 jobs.service.getJob 的返回），由**发布方现算**；
//                                                              同一件工作在 40ms 里连着变几次只发最后一份（事件流合并）。
//                                                              没带 job 的只是提示：装不出帧——没人听时只推分界线（重连 resync），有人听时丢掉并提醒一次。
//   job_activity         { user_id, line }                     line＝makeActivity 造的动态行（自带 job_id / seq）→ activity 帧 { line }
//   card_changed         { user_id, card, conversation_id? }   card＝整张卡（card_type / card_id / rev；旧 cardEvents 'changed' 的那张）→ card 帧 { card, conversation_id? }；
//                                                              出口过 signUploadsDeep。执行单的进度卡（旧树由事件流自己从 latestCardById 算）现在由 tasks 自己发。
//   deliverable_changed  { user_id, deliverable }              deliverable＝整份 DeliverableSnapshot（旧 toSnapshot，地址已签）→ deliverable 帧（整份平铺）
//   notice_changed       { user_id, kind, world_id? }          kind ∈ NOTICE_KINDS；world 必带合法 world_id → notice 帧 { kind, world_id? }（同类 250ms 合并）
//
// 点名的别名行（发布方已经定了名字、不按后缀）：memory.sources_changed / memory.inbox_changed → notice 帧（kind 固定）。

export const LIVE_FRAME_EVENTS = Object.freeze({
  job_changed:         Object.freeze({ frame: 'job',         required: Object.freeze(['user_id', 'job_id']),      optional: Object.freeze(['job']) }),
  job_activity:        Object.freeze({ frame: 'activity',    required: Object.freeze(['user_id', 'line']),        optional: Object.freeze([]) }),
  card_changed:        Object.freeze({ frame: 'card',        required: Object.freeze(['user_id', 'card']),        optional: Object.freeze(['conversation_id']) }),
  deliverable_changed: Object.freeze({ frame: 'deliverable', required: Object.freeze(['user_id', 'deliverable']), optional: Object.freeze([]) }),
  notice_changed:      Object.freeze({ frame: 'notice',      required: Object.freeze(['user_id', 'kind']),        optional: Object.freeze(['world_id']) }),
});

export const LIVE_EVENT_ALIASES = Object.freeze({
  'memory.sources_changed': Object.freeze({ frame: 'notice', kind: 'sources', required: Object.freeze(['user_id']), optional: Object.freeze([]) }),
  'memory.inbox_changed':   Object.freeze({ frame: 'notice', kind: 'inbox',   required: Object.freeze(['user_id']), optional: Object.freeze([]) }),
});

/** 可以当发布者前缀的名字：模块表里的每一个（kernel 在内）。 */
export const LIVE_PUBLISHERS = Object.freeze([...MODULES]);

/** `<发布者>.<后缀>`；前缀不在模块表里或后缀不在表里就抛（名字写错不该静默变成没人订的事件）。 */
export function liveEventName(publisher, suffix) {
  if (!LIVE_PUBLISHERS.includes(publisher)) throw new Error(`live event: unknown publisher "${publisher}"`);
  if (!Object.hasOwn(LIVE_FRAME_EVENTS, suffix)) throw new Error(`live event: unknown suffix "${suffix}"`);
  return `${publisher}.${suffix}`;
}

/** 全表：事件名 → { frame, required, optional, publisher, suffix, kind? }。订阅方按它接线，发布方按它自检。 */
export const LIVE_EVENTS = Object.freeze(Object.fromEntries([
  ...LIVE_PUBLISHERS.flatMap((publisher) => Object.entries(LIVE_FRAME_EVENTS)
    .map(([suffix, spec]) => [`${publisher}.${suffix}`, Object.freeze({ ...spec, publisher, suffix })])),
  ...Object.entries(LIVE_EVENT_ALIASES)
    .map(([name, spec]) => { const [publisher, suffix] = name.split('.'); return [name, Object.freeze({ ...spec, publisher, suffix })]; }),
]));

export function liveEventSpec(name) {
  return Object.hasOwn(LIVE_EVENTS, name) ? LIVE_EVENTS[name] : null;
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => (typeof v === 'string' && v.length > 0) || (typeof v === 'number' && Number.isFinite(v));

/**
 * 查一个载荷对不对。回 null＝对；否则回一句原因（订阅方据此丢掉并提醒，发布方的 assert 据此抛）。
 * `strict` 时多余的字段也算错（发布方自检用）；订阅方不开——多一个字段不该让一帧消失。
 */
export function checkLiveEventPayload(name, payload, { strict = false } = {}) {
  const spec = liveEventSpec(name);
  if (!spec) return `unknown live event "${name}"`;
  if (!isObj(payload)) return 'payload must be an object';
  for (const k of spec.required) if (payload[k] == null) return `missing ${k}`;
  if (!isId(payload.user_id)) return 'user_id must be a non-empty string';
  if (strict) {
    const allowed = new Set([...spec.required, ...spec.optional]);
    for (const k of Object.keys(payload)) if (!allowed.has(k)) return `undeclared field ${k}`;
  }
  switch (spec.frame) {
    case 'job':
      if (!isId(payload.job_id)) return 'job_id must be a non-empty string';
      if (payload.job != null && !isObj(payload.job)) return 'job must be the snapshot object';
      return null;
    case 'activity':
      if (!isObj(payload.line) || !isId(payload.line.job_id)) return 'line must be an activity line with job_id';
      return null;
    case 'card':
      if (!isObj(payload.card)) return 'card must be the card object';
      return null;
    case 'deliverable':
      if (!isObj(payload.deliverable)) return 'deliverable must be the snapshot object';
      return null;
    case 'notice': {
      const kind = spec.kind ?? payload.kind;
      if (!NOTICE_KINDS.includes(kind)) return `kind must be one of ${NOTICE_KINDS.join(' / ')}`;
      if (kind === 'world' && !WORLD_ID_RE.test(String(payload.world_id ?? ''))) return 'world needs a valid world_id';
      return null;
    }
    default:
      return `unknown frame ${spec.frame}`;
  }
}

/** 发布方发之前自检（严格：多余字段也抛）。回载荷本身，方便写成 `host.emit(name, assertLiveEventPayload(name, p))`。 */
export function assertLiveEventPayload(name, payload) {
  const why = checkLiveEventPayload(name, payload, { strict: true });
  if (why) throw new Error(`live event ${name}: ${why}`);
  return payload;
}

// ═══════════════════════════════════════════════════════════════════════════
// 纯函数
// ═══════════════════════════════════════════════════════════════════════════

const oneOf = (list, v, fallback = null) => (list.includes(v) ? v : fallback);

/** 终态：到了就不会再变。 */
export function isTerminalJobPhase(phase) {
  return TERMINAL_JOB_PHASES.includes(phase);
}

/**
 * 出口前的最后一道：不在词表里的相位一律当 `working`（与客户端「不认识的按 working 画」同一个口径），
 * 不让一个拼错的词把界面画成空白。
 */
export function normalizeJobPhase(phase) {
  return oneOf(JOB_PHASES, phase, 'working');
}

export function normalizeFailReason(reason) {
  return oneOf(JOB_FAIL_REASONS, reason, 'upstream');
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * 规整一个进度块（§6.4 的三条纪律在这里落地）：
 *   · 百分比只增不减、夹在 0–100；给了 `prev` 就不许比它小（上游抖一下，界面上不倒退）；
 *   · steps 的 done 不超过 total；
 *   · stage 不在词表里就丢掉（不猜）；mode 缺省按字段推断。
 * `stalled` 不在这里算 —— 它是读出时按心跳派生的旗子（见 withStalled）。
 */
export function normalizeProgress(input, prev = null) {
  if (!input || typeof input !== 'object') return null;
  let percent = num(input.percent);
  if (percent !== null) percent = Math.max(0, Math.min(100, Math.round(percent)));
  const prevPercent = num(prev?.percent);
  if (percent !== null && prevPercent !== null && percent < prevPercent) percent = prevPercent;
  let total = num(input.total);
  let done = num(input.done);
  if (total !== null) total = Math.max(0, Math.round(total));
  if (done !== null) done = Math.max(0, Math.round(done));
  if (done !== null && total !== null && done > total) done = total;
  const mode = input.mode === 'steps' || input.mode === 'percent' || input.mode === 'none'
    ? input.mode
    : percent !== null ? 'percent' : total !== null ? 'steps' : 'none';
  const eta = num(input.eta_s);
  return {
    mode,
    ...(done !== null ? { done } : {}),
    ...(total !== null ? { total } : {}),
    ...(percent !== null ? { percent } : {}),
    stage: oneOf(PROGRESS_STAGES, input.stage, null),
    eta_s: eta !== null && eta >= 0 ? Math.round(eta) : null,
    started_at: input.started_at || prev?.started_at || null,
    heartbeat_at: input.heartbeat_at || null,
  };
}

/** 读出时派生「卡住了」：超过两个心跳周期没动静。没有心跳时间就不判（不知道 ≠ 卡住）。 */
export function withStalled(progress, now = Date.now()) {
  if (!progress) return progress;
  const beat = Date.parse(progress.heartbeat_at || '');
  const stalled = Number.isFinite(beat) && now - beat > PROGRESS_HEARTBEAT_S * PROGRESS_STALL_BEATS * 1000;
  return { ...progress, stalled };
}

/**
 * 造一条动态行。verb 不在词表里就不造（返回 null）——动态行的文案由客户端按 verb 拼三语，
 * 一个它不认识的 verb 只会画成空白。label 是数据，截到 120 字原样显示。
 */
export function makeActivity({ jobId, seq, verb, label = null, kind = null, host = null, stepKey = null, at = null }) {
  if (!jobId || !ACTIVITY_VERBS.includes(verb)) return null;
  const object = (label || kind || host)
    ? { kind: kind ? String(kind).slice(0, 32) : null, label: label ? String(label).slice(0, 120) : null, host: host ? String(host).slice(0, 120) : null }
    : null;
  return {
    job_id: String(jobId),
    seq: Number.isFinite(seq) ? seq : 0,
    at: at || new Date().toISOString(),
    verb,
    ...(object ? { object } : {}),
    ...(stepKey ? { step_key: String(stepKey).slice(0, 32) } : {}),
  };
}

/** 往一件工作的动态行里追加一条，只留最近 ACTIVITY_KEEP 条（旧的从头上丢）。 */
export function appendActivity(list, line) {
  if (!line) return Array.isArray(list) ? list : [];
  const next = [...(Array.isArray(list) ? list : []), line];
  return next.length > ACTIVITY_KEEP ? next.slice(next.length - ACTIVITY_KEEP) : next;
}

/** 卡片相位：不在词表里返回 null（不带这个字段 = 按卡自己的字段画，今天的行为）。 */
export function normalizeCardPhase(phase) {
  return oneOf(CARD_PHASES, phase, null);
}

/** 交付物形态：不认识的按 file（与客户端同一个口径）。 */
export function normalizeDeliverableKind(kind) {
  return oneOf(DELIVERABLE_KINDS, kind, 'file');
}

export default {
  JOB_PHASES, TERMINAL_JOB_PHASES, JOB_NEEDS, JOB_FAIL_REASONS, JOB_KINDS, PROGRESS_STAGES, ACTIVITY_VERBS,
  PROGRESS_HEARTBEAT_S, PROGRESS_STALL_BEATS, ACTIVITY_KEEP,
  DELIVERABLE_KINDS, DELIVERABLE_PHASES, RENDITION_ROLES, RETENTION_CLASSES, CARD_PHASES, EXTERNAL_ACTION_OUTCOMES, LIVE_EVENT_TYPES,
  NOTICE_KINDS, WORLD_ID_RE, LIVE_FRAME_EVENTS, LIVE_EVENT_ALIASES, LIVE_PUBLISHERS, LIVE_EVENTS,
  isTerminalJobPhase, normalizeJobPhase, normalizeFailReason, normalizeProgress, withStalled,
  makeActivity, appendActivity, normalizeCardPhase, normalizeDeliverableKind,
  liveEventName, liveEventSpec, checkLiveEventPayload, assertLiveEventPayload,
};
