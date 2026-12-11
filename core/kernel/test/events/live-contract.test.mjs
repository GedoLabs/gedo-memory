// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * live-contract：词表、总线事件表、载荷自检。
 *   ① 词表与 TS 契约包逐字一致（旧树 test/live-contract.test.mjs 的那一半；TS 源不在就跳过）
 *   ② 总线事件表：名字合 manifest 的 EVENT_RE、前缀是模块表里的发布者、每种帧都有后缀、别名行只装 notice
 *   ③ 载荷自检：订阅方宽（多字段放行）、发布方严（多字段抛）；每种帧的硬条件
 *   ④ 纯函数的纪律（百分比只增不减、卡住是派生旗子、动态行只留 20 条）
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as live from '../../events/live-contract.mjs';
import { MODULES } from '../../contract/modules.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..', '..');
const read = (rel) => { const p = path.join(REPO, rel); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; };
const liveTs = read('packages/api-contract/src/live.ts');
const cardsTs = read('packages/genui-schema/src/cards.ts');
const sseTs = read('packages/api-contract/src/sse-events.ts');

/** 从 TS 源里取 `export const NAME = [ ... ] as const;` 或 `Object.freeze([...])` 的字符串数组。 */
function tsArray(src, name) {
  const re = new RegExp(`export const ${name}(?::[^=]+)? = (?:Object\\.freeze\\()?\\[([^\\]]*)\\]`);
  const m = re.exec(src);
  if (!m) throw new Error(`${name} not found in TS source`);
  return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
}
function tsNumber(src, name) {
  const m = new RegExp(`export const ${name} = (\\d+);`).exec(src);
  if (!m) throw new Error(`${name} not found in TS source`);
  return Number(m[1]);
}

describe('① 词表：内核镜像与 TS 契约逐字一致', { skip: !(liveTs && cardsTs && sseTs) && 'TS 契约包不在' }, () => {
  for (const name of [
    'JOB_PHASES', 'TERMINAL_JOB_PHASES', 'JOB_NEEDS', 'JOB_FAIL_REASONS', 'JOB_KINDS', 'JOB_ACTOR_KINDS', 'AVATAR_HANDS',
    'PROGRESS_STAGES', 'ACTIVITY_VERBS', 'DELIVERABLE_KINDS', 'DELIVERABLE_PHASES',
    'RENDITION_ROLES', 'RETENTION_CLASSES', 'PAGE_CHECK_STATUSES', 'LIVE_EVENT_TYPES',
  ]) it(`api-contract live.ts · ${name}`, () => assert.deepEqual([...live[name]], tsArray(liveTs, name)));
  it('genui-schema cards.ts · CARD_PHASES / EXTERNAL_ACTION_OUTCOMES', () => {
    assert.deepEqual([...live.CARD_PHASES], tsArray(cardsTs, 'CARD_PHASES'));
    assert.deepEqual([...live.EXTERNAL_ACTION_OUTCOMES], tsArray(cardsTs, 'EXTERNAL_ACTION_OUTCOMES'));
  });
  for (const name of ['PROGRESS_HEARTBEAT_S', 'PROGRESS_STALL_BEATS', 'ACTIVITY_KEEP']) it(`数值常量 · ${name}`, () => assert.equal(live[name], tsNumber(liveTs, name)));
  it('notice.kind 的四个词都在 live.ts 的 notice 帧里；聊天流的事件表里有四种状态事件', () => {
    const noticeLine = /notice: \{ kind: ([^;]+);/.exec(liveTs)?.[1] ?? '';
    for (const k of live.NOTICE_KINDS) assert.ok(noticeLine.includes(`'${k}'`), `live.ts notice 帧缺 ${k}`);
    const chatTypes = tsArray(sseTs, 'CHAT_STREAM_EVENT_TYPES');
    for (const t of ['job', 'activity', 'card', 'deliverable']) assert.ok(chatTypes.includes(t));
  });
});

describe('② 总线事件表', () => {
  const EVENT_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;   // 与 contract/manifest.mjs 同一条
  it('每个名字合 EVENT_RE、前缀是模块表里的发布者、帧在 LIVE_EVENT_TYPES 里', () => {
    const names = Object.keys(live.LIVE_EVENTS);
    assert.equal(names.length, MODULES.length * Object.keys(live.LIVE_FRAME_EVENTS).length + Object.keys(live.LIVE_EVENT_ALIASES).length);
    for (const [name, spec] of Object.entries(live.LIVE_EVENTS)) {
      assert.match(name, EVENT_RE);
      assert.ok(MODULES.includes(spec.publisher), `${name} 的发布者 ${spec.publisher} 不在模块表`);
      assert.equal(name, `${spec.publisher}.${spec.suffix}`);
      assert.ok(live.LIVE_EVENT_TYPES.includes(spec.frame), `${name} 的帧 ${spec.frame}`);
      assert.ok(spec.required.includes('user_id'), `${name} 的必填里没有 user_id`);
      assert.ok(Object.isFrozen(spec));
    }
  });
  it('五种帧各有一个后缀；kernel 也是发布者；别名行只装 notice 且 kind 固定', () => {
    assert.deepEqual(Object.values(live.LIVE_FRAME_EVENTS).map((s) => s.frame).sort(), [...live.LIVE_EVENT_TYPES].sort());
    for (const suffix of Object.keys(live.LIVE_FRAME_EVENTS)) assert.ok(live.liveEventSpec(`kernel.${suffix}`));
    for (const [name, spec] of Object.entries(live.LIVE_EVENT_ALIASES)) {
      assert.equal(spec.frame, 'notice');
      assert.ok(live.NOTICE_KINDS.includes(spec.kind), name);
      assert.ok(name.startsWith('memory.'));
    }
    assert.deepEqual(live.LIVE_EVENT_ALIASES['memory.sources_changed'].kind, 'sources');
    assert.deepEqual(live.LIVE_EVENT_ALIASES['memory.inbox_changed'].kind, 'inbox');
  });
  it('liveEventName 拼名字；不认识的发布者或后缀抛', () => {
    assert.equal(live.liveEventName('tasks', 'job_changed'), 'tasks.job_changed');
    assert.equal(live.liveEventName('kernel', 'notice_changed'), 'kernel.notice_changed');
    assert.throws(() => live.liveEventName('world', 'notice_changed'), /unknown publisher/);
    assert.throws(() => live.liveEventName('tasks', 'jobs_changed'), /unknown suffix/);
    assert.equal(live.liveEventSpec('tasks.jobs_changed'), null);
  });
});

describe('③ 载荷自检', () => {
  const job = { job_id: 'work_order:t1', kind: 'work_order', phase: 'working', title: '签证材料' };
  it('job_changed：job_id 必填、job 可选但必须是对象；多余字段订阅方放行、发布方抛', () => {
    assert.equal(live.checkLiveEventPayload('tasks.job_changed', { user_id: 'u', job_id: job.job_id, job }), null);
    assert.equal(live.checkLiveEventPayload('tasks.job_changed', { user_id: 'u', job_id: job.job_id }), null);   // 提示：合法，但装不出帧
    assert.match(live.checkLiveEventPayload('tasks.job_changed', { user_id: 'u', ref: job.job_id }), /missing job_id/);
    assert.match(live.checkLiveEventPayload('tasks.job_changed', { user_id: 'u', job_id: 'x', job: 'snapshot' }), /job must be/);
    assert.equal(live.checkLiveEventPayload('tasks.job_changed', { user_id: 'u', job_id: 'x', job, extra: 1 }), null);
    assert.throws(() => live.assertLiveEventPayload('tasks.job_changed', { user_id: 'u', job_id: 'x', job, extra: 1 }), /undeclared field extra/);
    assert.equal(live.assertLiveEventPayload('tasks.job_changed', { user_id: 'u', job_id: 'x', job }).job, job);
  });
  it('每种帧的硬条件；user_id 必须是非空字串；不认识的事件名', () => {
    assert.match(live.checkLiveEventPayload('tasks.job_activity', { user_id: 'u', line: { verb: 'search' } }), /job_id/);
    assert.equal(live.checkLiveEventPayload('tasks.job_activity', { user_id: 'u', line: { job_id: 'j', verb: 'search' } }), null);
    assert.match(live.checkLiveEventPayload('skills.card_changed', { user_id: 'u', card: 'x' }), /card must be/);
    assert.equal(live.checkLiveEventPayload('skills.card_changed', { user_id: 'u', card: { card_type: 'external_action' }, conversation_id: null }), null);
    assert.match(live.checkLiveEventPayload('skills.deliverable_changed', { user_id: 'u', deliverable: [] }), /deliverable must be/);
    assert.equal(live.checkLiveEventPayload('skills.deliverable_changed', { user_id: 'u', deliverable: { id: 'd' } }), null);
    assert.match(live.checkLiveEventPayload('kernel.notice_changed', { user_id: 'u', kind: 'calendar' }), /kind must be/);
    assert.match(live.checkLiveEventPayload('kernel.notice_changed', { user_id: 'u', kind: 'world' }), /world_id/);
    assert.equal(live.checkLiveEventPayload('kernel.notice_changed', { user_id: 'u', kind: 'world', world_id: 'river_bend' }), null);
    assert.equal(live.checkLiveEventPayload('memory.sources_changed', { user_id: 'u' }), null);
    assert.match(live.checkLiveEventPayload('memory.sources_changed', { user_id: '' }), /missing user_id|user_id must/);
    assert.match(live.checkLiveEventPayload('tasks.job_activity', null), /payload must be an object/);
    assert.match(live.checkLiveEventPayload('tasks.jobs_changed', { user_id: 'u' }), /unknown live event/);
    assert.throws(() => live.assertLiveEventPayload('nobody.job_changed', { user_id: 'u', job_id: 'x' }), /unknown live event/);
  });
});

describe('④ 纯函数的纪律', () => {
  it('不认识的相位按 working，终态四个；百分比夹在 0–100 且不比上一份小', () => {
    assert.equal(live.normalizeJobPhase('running'), 'working');
    assert.ok(['done', 'failed', 'cancelled', 'expired'].every(live.isTerminalJobPhase));
    assert.equal(live.isTerminalJobPhase('paused'), false);
    assert.equal(live.normalizeProgress({ percent: 140 }).percent, 100);
    assert.equal(live.normalizeProgress({ percent: 55 }, { percent: 60, started_at: '2026-09-30T00:00:00Z' }).percent, 60);
    assert.equal(live.normalizeProgress({ done: 5, total: 3 }).done, 3);
    assert.equal(live.normalizeProgress({ stage: 'dreaming' }).stage, null);
  });
  it('「卡住了」是读出时派生的旗子；动态行 verb 不在词表不造、只留 20 条', () => {
    const now = Date.parse('2026-09-30T00:10:00Z');
    assert.equal(live.withStalled({ mode: 'none', heartbeat_at: '2026-09-30T00:09:10Z' }, now).stalled, false);
    assert.equal(live.withStalled({ mode: 'none', heartbeat_at: '2026-09-30T00:08:00Z' }, now).stalled, true);
    assert.equal(live.makeActivity({ jobId: 'j', seq: 1, verb: 'teleport' }), null);
    let list = [];
    for (let i = 0; i < 25; i += 1) list = live.appendActivity(list, live.makeActivity({ jobId: 'j', seq: i, verb: 'read', label: `p${i}` }));
    assert.equal(list.length, 20);
    assert.equal(list[0].seq, 5);
    assert.equal(live.normalizeDeliverableKind('hologram'), 'file');
    assert.equal(live.normalizeCardPhase('done'), null);
  });
});
