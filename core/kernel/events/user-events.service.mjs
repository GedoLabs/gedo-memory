// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 用户级事件流：`GET /v1/events/stream` 背后的那一层。
 *
 * 此前回合之外的变化到不了屏幕：确认卡过期、后台办完、交付物生成好——不在那条对话里的人只能等轮询
 * （铃铛 60 秒、收件箱与记忆页 2.5 秒）或推送。这条流把五种事件送到「在别的页面的人」手上：
 *
 *   job          一件工作变了（整份快照）
 *   activity     它此刻在干什么（一行）
 *   card         一张卡在回合之外变了（整张）
 *   deliverable  一份交付物变了（整份快照）
 *   notice       铃铛 / 收件箱 / 来源库 / 世界有新东西（不带正文，客户端据此拉一次）
 *
 * **快照是真相，事件是提示**：事件丢了不要紧。每条带一个按用户递增的编号（毫秒时间戳起步，跨重启也单调）；
 * 内存里每人留最近 200 条、5 分钟，重连带 `since` 就补这一小段；补不上（太旧、或这个进程是后来才起的）
 * 先发一帧 `resync`，客户端把手上的快照整份重拉。**不落事件日志**（Q18）。
 *
 * ── 接线─────────────────────────────
 * 这一层是**订阅者**：只订 live-bus 上的命名事件（live-contract 的 LIVE_EVENTS：`<发布者>.<后缀>` 五个后缀 + memory 的两条别名），
 * 不 import 任何发布者。旧树里它 import 了 jobs.service（getJob / parseJobId）、card-live.service（cardEvents / latestCardById）、
 * deliverables.service（deliverableEvents），自己现算快照；现在快照由发布方随事件带来：
 *   · job：`<模块>.job_changed { user_id, job_id, job }`——job 是发布方算好的整份快照，这里只做 40ms 合并（同一件工作连着变只发最后一份）。
 *     没带 job 的（旧 jobChanged 的 kernel.job_changed、或发布方只给了提示）装不出帧：没人听时推分界线（与旧树同），有人听时丢掉并提醒一次。
 *   · 执行单的进度卡不再由这里从 latestCardById 派生：tasks 自己发 `tasks.card_changed { user_id, card, conversation_id }`。
 *   · card 一律过 signUploadsDeep（旧树只有 cardEvents 那条路签；执行单卡本来没有上传路径，签了也不变）。
 * 帧的类型与载荷形状与旧树一致（packages/api-contract live.ts 的 LiveEventMap / UserStreamEventMap）。
 *
 * 单进程内直接分发。多进程那天换成 Redis 发布订阅，真相仍在库里，客户端不用改。
 */
import { on } from './live-bus.mjs';
import { LIVE_EVENTS, checkLiveEventPayload } from './live-contract.mjs';
import { signUploadsDeep } from '../platform/file-access.mjs';

/** 每人在内存里留多少条、留多久。 */
export const KEEP_EVENTS = 200;
export const KEEP_MS = 5 * 60_000;
/** 同一件工作在这么短的时间里连着变几次，只发一份（发最后一份；一次收尾会写好几遍库）。 */
const JOB_DEBOUNCE_MS = 40;
const NOTICE_DEBOUNCE_MS = 250;
/** 一个人同时最多几条流（多开的标签页、两台设备）；再多就把最老的那条关掉。 */
export const MAX_STREAMS_PER_USER = 8;

/** 本进程起来的时刻：比它更早的 `since` 一律补不上（那之前发生过什么，这个进程不知道）。 */
const BOOT_AT = Date.now();

/** userId → { seq, floor, events, subs, timers, latest, lastSubAt } */
const USERS = new Map();

function stateOf(userId) {
  const key = String(userId);
  let st = USERS.get(key);
  if (!st) {
    // floor：编号不大于它的事件已经不在手上了（补不上的分界线）。新建的状态从「现在」算起。
    st = { seq: Math.max(Date.now(), BOOT_AT), floor: Math.max(Date.now(), BOOT_AT), events: [], subs: new Set(), timers: new Map(), latest: new Map(), lastSubAt: 0 };
    USERS.set(key, st);
  }
  return st;
}

function trim(st, now = Date.now()) {
  while (st.events.length > KEEP_EVENTS || (st.events.length && now - st.events[0].at > KEEP_MS)) {
    st.floor = st.events.shift().seq;
  }
}

/** 没有人在听、也有一阵子没人听过：不值得为它留事件。 */
function hasAudience(st, now = Date.now()) {
  return st.subs.size > 0 || now - st.lastSubAt < KEEP_MS;
}

function frame(ev) {
  // 载荷末尾带 type 与 seq（与 sendSSE 的约定一致：event 名是唯一判别源）；id 行供浏览器的 Last-Event-ID
  return `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify({ ...ev.data, type: ev.type, seq: ev.seq })}\n\n`;
}

function writeTo(st, res, text) {
  if (res.writableEnded || res.destroyed) { st.subs.delete(res); return; }
  try { res.write(text); } catch { st.subs.delete(res); }
}

/**
 * 发一条事件给这个人所有开着的流，并留在内存里供重连补发。
 * @returns {number|null} 这条事件的编号；没人听时返回 null（不留、不发，只把分界线往前推）
 */
export function publish(userId, type, data) {
  if (!userId || !type || !data || typeof data !== 'object') return null;
  const st = stateOf(userId);
  const now = Date.now();
  if (!hasAudience(st, now)) {
    // 没人听：这条不留。把分界线推到现在——之后带着更早的 since 回来的，一律先 resync
    st.seq = Math.max(st.seq + 1, now);
    st.floor = st.seq;
    st.events = [];
    return null;
  }
  st.seq = Math.max(st.seq + 1, now);
  const ev = { seq: st.seq, at: now, type, data };
  st.events.push(ev);
  trim(st, now);
  const text = frame(ev);
  for (const res of st.subs) writeTo(st, res, text);
  return ev.seq;
}

/**
 * 接上一条流。先发 `hello`（当前编号）；带了 `since` 就补发它之后的那一小段，补不上先发 `resync`。
 * 调用方已经 beginSSE 过（响应头、15 秒心跳、连接账本都在那边）。
 *
 * @param {string} userId
 * @param {object} res
 * @param {{ since?: number|string|null }} [opts]
 * @returns {{ replayed: number, resync: boolean }}
 */
export function subscribe(userId, res, { since = null } = {}) {
  const st = stateOf(userId);
  const now = Date.now();
  trim(st, now);
  st.lastSubAt = now;
  if (st.subs.size >= MAX_STREAMS_PER_USER) {
    const oldest = st.subs.values().next().value;
    st.subs.delete(oldest);
    try { oldest.end?.(); } catch { /* 已经断了 */ }
  }
  const hello = { seq: st.seq, at: now, type: 'hello', data: {} };
  // hello 不占编号：它报的是「现在到哪了」，不是一条事件
  writeTo(st, res, `event: hello\ndata: ${JSON.stringify({ seq: hello.seq, type: 'hello' })}\n\n`);

  let replayed = 0;
  let resync = false;
  const from = Number(since);
  if (Number.isFinite(from) && from > 0 && from < st.seq) {
    if (from < st.floor) {
      resync = true;
      writeTo(st, res, `event: resync\ndata: ${JSON.stringify({ seq: st.seq, type: 'resync' })}\n\n`);
    } else {
      for (const ev of st.events) {
        if (ev.seq > from) { writeTo(st, res, frame(ev)); replayed += 1; }
      }
    }
  }
  st.subs.add(res);
  res.on?.('close', () => { st.subs.delete(res); st.lastSubAt = Date.now(); });
  return { replayed, resync };
}

// ── 生产方接线 ───────────────────────────────────────────────────────────────

/**
 * 合并窗口：同一把键在窗口里第一次来时定一个 `ms` 之后的发射，窗口内再来的都并进这一次
 * （发射时拿 st.latest 里最后一份，拿到的就是最新的）。**不重置计时**——一直有事在变的时候（一场导入、一轮密集的步骤更新）
 * 重置式的防抖会永远等不到安静的那一刻，一帧都发不出去。
 */
function coalesce(st, key, ms, fn) {
  if (st.timers.has(key)) return;
  const t = setTimeout(() => { st.timers.delete(key); try { fn(); } catch (e) { console.warn('[user-events] publish failed:', key, e?.message || e); } }, ms);
  t.unref?.();
  st.timers.set(key, t);
}

const WARNED = new Set();
/** 同一件事只提醒一次（发布方没按契约发：每个进程记一行就够了，不刷屏）。 */
function warnOnce(key, message) {
  if (WARNED.has(key)) return;
  WARNED.add(key);
  console.warn(message);
}

function onJobChanged(name, _spec, payload) {
  const userId = String(payload.user_id);
  const jobId = String(payload.job_id);
  const st = stateOf(userId);
  if (!payload.job) {
    // 只是提示（旧 jobChanged / 发布方没带快照）：装不出帧。没人听时只推分界线（与旧树同）；有人听时丢掉并提醒一次
    if (!hasAudience(st)) { publish(userId, 'job', { job_id: jobId }); return; }
    if (snapshotProvider) { onJobHint(st, userId, jobId); return; }
    warnOnce(`${name}:no-snapshot`, `[user-events] ${name} came without the job snapshot; the stream cannot build a job frame from a hint — emit it with { job } (see LIVE_EVENTS in live-contract.mjs)`);
    return;
  }
  if (!hasAudience(st)) { publish(userId, 'job', { job_id: jobId }); return; }   // 只推分界线，不留快照
  const key = `job:${jobId}`;
  st.latest.set(key, payload);
  coalesce(st, key, JOB_DEBOUNCE_MS, () => {
    const last = st.latest.get(key);
    st.latest.delete(key);
    if (last?.job) publish(userId, 'job', { job_id: jobId, ...last.job });
  });
}

function onActivity(_name, _spec, payload) {
  // 动态行包在 line 里：它自己有按工作递增的 seq，平铺会被事件流的编号盖掉
  publish(String(payload.user_id), 'activity', { line: payload.line });
}

function onCard(_name, _spec, payload) {
  const data = { card: signUploadsDeep(payload.card) };
  if (payload.conversation_id !== undefined) data.conversation_id = payload.conversation_id ?? null;
  publish(String(payload.user_id), 'card', data);
}

function onDeliverable(_name, _spec, payload) {
  publish(String(payload.user_id), 'deliverable', payload.deliverable);
}

function onNotice(_name, spec, payload) {
  const userId = String(payload.user_id);
  const kind = spec.kind ?? payload.kind;
  const st = stateOf(userId);
  // world：按世界各合并一次，帧里只带 world_id（Gedo 分身世界的 signal 线，不带正文）
  if (kind === 'world') {
    const worldId = payload.world_id;
    coalesce(st, `notice:world:${worldId}`, NOTICE_DEBOUNCE_MS, () => publish(userId, 'notice', { kind: 'world', world_id: worldId }));
    return;
  }
  coalesce(st, `notice:${kind}`, NOTICE_DEBOUNCE_MS, () => publish(userId, 'notice', { kind }));
}

/**
 * 过渡期（换装 §10.3）：旧树的发布方只调 jobChanged(userId, jobId) 给提示、不带快照；legacy 块登记一个按 (userId, jobId) 现算的提供者
 * （旧 jobs.service.getJob + 深度执行那张进度卡，见旧树 services/user-events-legacy-bridge.mjs），流就能像旧树一样装出 job / card 帧。
 * 模块换装后发布方自己带 job（<模块>.job_changed { job }），这个口随 legacy 删。
 * @param {null | ((userId: string, jobId: string) => { job?: object, card?: object, conversation_id?: string|null } | null)} fn
 */
let snapshotProvider = null;
export function registerJobSnapshotProvider(fn) { snapshotProvider = typeof fn === 'function' ? fn : null; }
function onJobHint(st, userId, jobId) {
  coalesce(st, `job:${jobId}`, JOB_DEBOUNCE_MS, () => {
    const snap = snapshotProvider?.(userId, jobId);
    if (snap?.job) publish(userId, 'job', { job_id: jobId, ...snap.job });
    if (snap?.card) publish(userId, 'card', { card: signUploadsDeep(snap.card), conversation_id: snap.conversation_id ?? null });
  });
}

const HANDLERS = Object.freeze({ job: onJobChanged, activity: onActivity, card: onCard, deliverable: onDeliverable, notice: onNotice });

let wired = false;
const OFFS = [];

/** 把生产方接到流上：订 LIVE_EVENTS 里的每一个名字。进程启动时调一次（幂等）；测试里也可以调。 */
export function wireUserEvents() {
  if (wired) return;
  wired = true;
  for (const [name, spec] of Object.entries(LIVE_EVENTS)) {
    OFFS.push(on(name, (payload) => {
      const why = checkLiveEventPayload(name, payload);
      if (why) { warnOnce(`${name}:${why}`, `[user-events] ignored ${name}: ${why}`); return; }
      HANDLERS[spec.frame](name, spec, payload);
    }));
  }
}

/** 健康页与测试用：有多少人、多少条流开着。 */
export function userEventStats() {
  let streams = 0;
  for (const st of USERS.values()) streams += st.subs.size;
  return { users: USERS.size, streams };
}

/** 测试用。 */
export function _resetUserEvents() {
  for (const st of USERS.values()) for (const t of st.timers.values()) clearTimeout(t);
  USERS.clear();
}

/** 测试用：解掉 wireUserEvents 挂上的全部订阅（之后 wireUserEvents 可以再接）。 */
export function _unwireUserEvents() {
  for (const off of OFFS.splice(0)) off();
  wired = false;
}

export default { registerJobSnapshotProvider, KEEP_EVENTS, KEEP_MS, MAX_STREAMS_PER_USER, publish, subscribe, wireUserEvents, userEventStats, _resetUserEvents, _unwireUserEvents };
