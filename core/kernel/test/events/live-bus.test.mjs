// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * live-bus：命名事件总线的语义。
 *   ① emit / on / off：订了收到、解了不收；同一对 (name, handler) 重复订只算一次；off 回有没有解掉
 *   ② 监听器各自隔离：一个抛了别的照收，发布方不抛
 *   ③ 三个旧助手发 kernel.* 事件，载荷按契约；不合法的入参静默不发（与旧树同）
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { emit, on, off, listenerCount, liveBus, jobChanged, activityHappened, noticeChanged } from '../../events/live-bus.mjs';
import { checkLiveEventPayload } from '../../events/live-contract.mjs';

const quiet = (fn) => { const orig = console.warn; const lines = []; console.warn = (...a) => lines.push(a.join(' ')); try { return [fn(), lines]; } finally { console.warn = orig; } };

describe('① emit / on / off', () => {
  it('订了收到（payload, name）；解了不收；off 回有没有解掉', () => {
    const got = [];
    const offA = on('tasks.job_activity', (p, name) => got.push([name, p]));
    assert.equal(emit('tasks.job_activity', { user_id: 'u', line: { job_id: 'j' } }), true);
    assert.deepEqual(got, [['tasks.job_activity', { user_id: 'u', line: { job_id: 'j' } }]]);
    offA();
    assert.equal(emit('tasks.job_activity', { user_id: 'u', line: { job_id: 'j2' } }), false);   // 没人听了
    assert.equal(got.length, 1);
    assert.equal(off('tasks.job_activity', () => {}), false);
  });

  it('同一对 (name, handler) 重复订只算一次；别的名字互不干扰', () => {
    let n = 0;
    const h = () => { n += 1; };
    on('skills.card_changed', h);
    on('skills.card_changed', h);
    assert.equal(listenerCount('skills.card_changed'), 1);
    emit('skills.card_changed', { user_id: 'u', card: {} });
    emit('skills.deliverable_changed', { user_id: 'u', deliverable: {} });
    assert.equal(n, 1);
    assert.equal(off('skills.card_changed', h), true);
    assert.equal(listenerCount('skills.card_changed'), 0);
  });

  it('坏名字不发：emit 回 false，on 抛', () => {
    assert.equal(emit('', {}), false);
    assert.equal(emit(null, {}), false);
    assert.throws(() => on('', () => {}), TypeError);
    assert.throws(() => on('x.y', null), TypeError);
  });
});

describe('② 监听器隔离', () => {
  it('一个监听器抛了，别的照收，发布方不抛，只记一行', () => {
    const got = [];
    const o1 = on('tasks.card_changed', () => { throw new Error('boom'); });
    const o2 = on('tasks.card_changed', (p) => got.push(p));
    const [, lines] = quiet(() => emit('tasks.card_changed', { user_id: 'u', card: { card_type: 'x' } }));
    assert.equal(got.length, 1);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /listener failed.*tasks\.card_changed.*boom/);
    o1(); o2();
  });

  it('直接挂在 liveBus 上的裸监听器抛了也不连累发布方', () => {
    const raw = () => { throw new Error('raw'); };
    liveBus.on('avatar.job_activity', raw);
    const [ret, lines] = quiet(() => emit('avatar.job_activity', { user_id: 'u', line: { job_id: 'j' } }));
    assert.equal(ret, true);
    assert.equal(lines.length, 1);
    liveBus.off('avatar.job_activity', raw);
  });
});

describe('③ 旧助手 → kernel.* 事件', () => {
  const seen = [];
  const offs = [];
  beforeEach(() => {
    seen.length = 0;
    for (const o of offs.splice(0)) o();
    for (const name of ['kernel.job_changed', 'kernel.job_activity', 'kernel.notice_changed']) offs.push(on(name, (p, n) => seen.push([n, p])));
  });

  it('jobChanged(userId, jobId) → kernel.job_changed { user_id, job_id }（只是提示，不带 job）', () => {
    jobChanged('u1', 'work_order:t1');
    jobChanged('', 'work_order:t1');
    jobChanged('u1', null);
    assert.deepEqual(seen, [['kernel.job_changed', { user_id: 'u1', job_id: 'work_order:t1' }]]);
    assert.equal(checkLiveEventPayload('kernel.job_changed', seen[0][1]), null);
  });

  it('activityHappened(userId, line) → kernel.job_activity { user_id, line }；没有 job_id 的行不发', () => {
    const line = { job_id: 'deep_work:r1', seq: 1, at: '2026-11-03T00:00:00.000Z', verb: 'search' };
    activityHappened('u1', line);
    activityHappened('u1', { verb: 'search' });
    assert.deepEqual(seen, [['kernel.job_activity', { user_id: 'u1', line }]]);
    assert.equal(checkLiveEventPayload('kernel.job_activity', seen[0][1]), null);
  });

  it('noticeChanged：五种 kind；world 必带合法 world_id 且只带它；别的 kind 不发', () => {
    noticeChanged('u1', 'notification');
    noticeChanged('u1', 'inbox');
    noticeChanged('u1', 'sources');
    noticeChanged('u1', 'waiting', { count: 3 });       // 只带是哪一种，数由客户端自己去取
    noticeChanged('u1', 'world', { world_id: 'river_bend', secret: 'x' });
    noticeChanged('u1', 'world');                       // 缺 world_id
    noticeChanged('u1', 'world', { world_id: 'Bad Id' });
    noticeChanged('u1', 'calendar');                    // 不认识的 kind
    noticeChanged(null, 'inbox');
    assert.deepEqual(seen.map(([, p]) => p), [
      { user_id: 'u1', kind: 'notification' },
      { user_id: 'u1', kind: 'inbox' },
      { user_id: 'u1', kind: 'sources' },
      { user_id: 'u1', kind: 'waiting' },
      { user_id: 'u1', kind: 'world', world_id: 'river_bend' },
    ]);
    for (const [, p] of seen) assert.equal(checkLiveEventPayload('kernel.notice_changed', p), null);
  });
});
