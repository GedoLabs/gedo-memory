// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 进程内的「有东西变了」总线——内核这一份是**命名事件**总线。
 *
 * 生产方（执行单、工作单、委托收尾、通知、待确认候选、交付物、卡片）只往这里说一句「这件东西变了」，
 * 不认识事件流、不认识谁在听。事件流（user-events.service）是订阅者：它只订这里的事件，不 import 任何发布者
 * 哪个事件装成哪种帧、载荷带哪些字段，见 live-contract.mjs 的 LIVE_EVENTS。
 * 单独一个文件、只依赖 node:events 与本目录的词表：谁都能引它，不会绕出循环依赖。
 *
 *   emit(name, payload)          发一条「发布者.事件」（tasks.job_changed、skills.deliverable_changed、memory.sources_changed…）。
 *                                每个监听器各自隔离：一个坏了不连累别的，发布方永远不抛。
 *   on(name, handler) → off      订一条；handler(payload, name)。同一对 (name, handler) 重复订只算一次。
 *   off(name, handler)
 *
 * 模块经 host.emit / host.on 用它（组合根把这里接成 host.kernel.events）；内核自己的子系统直接 import。
 * 旧树的三个助手保留原签名，各自发一条 kernel.* 事件（kernel 是发布者）：
 *   jobChanged(userId, jobId)            → kernel.job_changed { user_id, job_id }      只是提示，不带快照——事件流装不出 job 帧，
 *                                          只在没人听时推分界线；要让客户端看到整份快照，发布方自己发 <模块>.job_changed 带 job
 *   activityHappened(userId, line)       → kernel.job_activity { user_id, line }       与 <模块>.job_activity 同一帧
 *   noticeChanged(userId, kind, extra)   → kernel.notice_changed { user_id, kind, world_id? }
 *                                          铃铛（notification，内核 notify 自己发）、收件箱（inbox）、来源库（sources）、
 *                                          world＝Gedo 分身世界里有东西变了（带 world_id，不带世界写的任何字；世界端口的 signal 线）
 *
 * 单进程内直接分发。多进程那天换成 Redis 发布订阅，生产方一行不用改（载荷都是可序列化的对象）。
 */
import { EventEmitter } from 'node:events';
import { NOTICE_KINDS, WORLD_ID_RE } from './live-contract.mjs';

export const liveBus = new EventEmitter();
liveBus.setMaxListeners(50);

/** name → Map(handler → wrapped)：让 off(name, handler) 能用原函数解掉包过一层的监听器。 */
const REGISTRY = new Map();

function warn(name, e) {
  console.warn('[live-bus] listener failed:', name, e?.message || e);
}

/**
 * 订一条命名事件。回解除函数。
 * @param {string} name
 * @param {(payload: object, name: string) => void} handler
 */
export function on(name, handler) {
  if (typeof name !== 'string' || !name) throw new TypeError('live-bus.on: name must be a non-empty string');
  if (typeof handler !== 'function') throw new TypeError('live-bus.on: handler must be a function');
  let byHandler = REGISTRY.get(name);
  if (!byHandler) { byHandler = new Map(); REGISTRY.set(name, byHandler); }
  if (!byHandler.has(handler)) {
    const wrapped = (payload) => { try { handler(payload, name); } catch (e) { warn(name, e); } };
    byHandler.set(handler, wrapped);
    liveBus.on(name, wrapped);
  }
  return () => off(name, handler);
}

/** 解掉一条订阅；本来就没订回 false。 */
export function off(name, handler) {
  const byHandler = REGISTRY.get(name);
  const wrapped = byHandler?.get(handler);
  if (!wrapped) return false;
  byHandler.delete(handler);
  if (!byHandler.size) REGISTRY.delete(name);
  liveBus.off(name, wrapped);
  return true;
}

/**
 * 发一条命名事件。回「有没有人在听」。永不抛：经 on() 订的监听器各自隔离；直接挂在 liveBus 上的裸监听器抛了也只记一行。
 * @param {string} name
 * @param {object} payload
 */
export function emit(name, payload) {
  if (typeof name !== 'string' || !name) return false;
  try { return liveBus.emit(name, payload); } catch (e) { warn(name, e); return true; }
}

/** 这个名字上有几个监听器（测试与健康页用）。 */
export function listenerCount(name) {
  return liveBus.listenerCount(name);
}

// ── 旧树的三个助手（内核自己 + 过渡期）────────────────────────────────────────

// 过渡期兼容（换装 §10.3）：旧树还有监听者按裸 EventEmitter 的旧签名听 'job' / 'activity' / 'notice'
// （test/jobs、test/browse-session、test/world-lines）；内核自己的订阅者只认命名事件。删 legacy 那天连这段一起删。
function legacyEmit(name, ...args) {
  try { liveBus.emit(name, ...args); } catch (e) { warn(name, e); }
}

export function jobChanged(userId, jobId) {
  if (!userId || !jobId) return;
  emit('kernel.job_changed', { user_id: String(userId), job_id: String(jobId) });
  legacyEmit('job', userId, String(jobId));
}

export function activityHappened(userId, line) {
  if (!userId || !line?.job_id) return;
  emit('kernel.job_activity', { user_id: String(userId), line });
  legacyEmit('activity', userId, line);
}

/**
 * @param {'notification'|'inbox'|'sources'|'world'|'waiting'} kind  sources＝来源库里某条来源的状态或进度变了；waiting＝「等你确认」的数可能变了
 * @param {{ world_id?: string }} [extra]  kind 'world' 时必带 world_id（只带这个，不带正文）
 */
export function noticeChanged(userId, kind, extra = {}) {
  if (!userId || !NOTICE_KINDS.includes(kind)) return;
  if (kind === 'world') {
    if (!WORLD_ID_RE.test(String(extra?.world_id || ''))) return;
    emit('kernel.notice_changed', { user_id: String(userId), kind, world_id: extra.world_id });
    legacyEmit('notice', userId, { kind, world_id: extra.world_id });
    return;
  }
  emit('kernel.notice_changed', { user_id: String(userId), kind });
  legacyEmit('notice', userId, { kind });
}

export default { liveBus, emit, on, off, listenerCount, jobChanged, activityHappened, noticeChanged };
