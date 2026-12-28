// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 用户级事件流——内核这一份对着假的 res 与 live-bus 上的命名事件。
 *
 *   ① 接上：第一帧 hello 报当前编号；之后的事件带 id 行、编号单调
 *   ② 重连：带 since 补最近一小段；太旧的补不上，先发 resync
 *   ③ 没人听的时候不留、不发；之后带着旧编号回来的一律 resync
 *   ④ 生产方接线：按 LIVE_EVENTS 装配五种帧——帧类型与载荷形状与旧树一致
 *      · job：快照随事件来，一阵连着变只发最后一份；没带快照的只是提示（有人听时不发、没人听时推分界线）
 *      · card：整张 + 可选 conversation_id，出口过 signUploadsDeep；deliverable：整份平铺；activity：{ line }
 *      · notice：同类 250ms 合并；world 按 world_id 各合并一次；memory 的两条别名行
 *      · 旧助手（activityHappened / noticeChanged）走 kernel.* 也到同样的帧
 *      · 不合契约的载荷丢掉、只提醒一次
 *   ⑤ 一个人的流数有上限；互不串门
 *   ⑥ 解掉接线后不再收到
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as UE from '../../events/user-events.service.mjs';
import { emit, activityHappened, noticeChanged, jobChanged } from '../../events/live-bus.mjs';

let n = 0;
const newUser = () => `usr_uev_${(n += 1)}_${Math.random().toString(36).slice(2, 8)}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => { UE._resetUserEvents(); UE.wireUserEvents(); });
afterEach(() => { UE._resetUserEvents(); });

/** 一条假的 SSE 连接：把写进来的帧解析成 { id, event, data }。 */
function fakeRes() {
  const frames = [];
  const handlers = {};
  return {
    frames,
    writableEnded: false,
    destroyed: false,
    write(chunk) {
      for (const block of String(chunk).split('\n\n').filter(Boolean)) {
        const f = {};
        for (const line of block.split('\n')) {
          if (line.startsWith('id: ')) f.id = Number(line.slice(4));
          else if (line.startsWith('event: ')) f.event = line.slice(7);
          else if (line.startsWith('data: ')) f.data = JSON.parse(line.slice(6));
        }
        if (f.event) frames.push(f);
      }
      return true;
    },
    end() { this.writableEnded = true; handlers.close?.(); },
    on(ev, fn) { handlers[ev] = fn; },
    close() { handlers.close?.(); },
    events(type) { return frames.filter((f) => f.event === type); },
  };
}

const quiet = async (fn) => { const orig = console.warn; const lines = []; console.warn = (...a) => lines.push(a.join(' ')); try { await fn(); } finally { console.warn = orig; } return lines; };

const jobOf = (id, extra = {}) => ({ job_id: id, kind: 'work_order', phase: 'working', title: '签证材料', conversation_id: 'conv_1', progress: { mode: 'none' }, ...extra });

describe('① 接上', () => {
  it('第一帧 hello 报当前编号；事件带 id 行，编号单调，载荷带 type 与 seq', () => {
    const u = newUser();
    const res = fakeRes();
    assert.deepEqual(UE.subscribe(u, res), { replayed: 0, resync: false });
    assert.equal(res.frames[0].event, 'hello');
    assert.equal(res.frames[0].data.type, 'hello');
    const helloSeq = res.frames[0].data.seq;
    const a = UE.publish(u, 'notice', { kind: 'inbox' });
    const b = UE.publish(u, 'notice', { kind: 'notification' });
    assert.ok(a > helloSeq && b > a);
    assert.deepEqual(res.frames[1], { id: a, event: 'notice', data: { kind: 'inbox', type: 'notice', seq: a } });
    assert.equal(res.frames[2].id, b);
  });
});

describe('② 重连', () => {
  it('带 since：只补它之后的那一小段，顺序不变；什么都没错过就不补也不 resync', () => {
    const u = newUser();
    const first = fakeRes();
    UE.subscribe(u, first);
    const s1 = UE.publish(u, 'notice', { kind: 'inbox' });
    const s2 = UE.publish(u, 'notice', { kind: 'notification' });
    const s3 = UE.publish(u, 'notice', { kind: 'inbox' });
    first.close();
    const again = fakeRes();
    assert.deepEqual(UE.subscribe(u, again, { since: s1 }), { replayed: 2, resync: false });
    assert.deepEqual(again.frames.map((f) => f.event), ['hello', 'notice', 'notice']);
    assert.deepEqual(again.frames.slice(1).map((f) => f.id), [s2, s3]);
    assert.deepEqual(UE.subscribe(u, fakeRes(), { since: s3 }), { replayed: 0, resync: false });
  });

  it('since 太旧（进程起来之前、或已经挤出了内存）：先发 resync', () => {
    const u = newUser();
    const res = fakeRes();
    assert.equal(UE.subscribe(u, res, { since: 12345 }).resync, true);
    assert.deepEqual(res.frames.map((f) => f.event), ['hello', 'resync']);
    const live = fakeRes();
    UE.subscribe(u, live);
    const firstSeq = UE.publish(u, 'notice', { kind: 'inbox' });
    for (let i = 0; i < UE.KEEP_EVENTS + 5; i += 1) UE.publish(u, 'notice', { kind: 'inbox' });
    assert.equal(UE.subscribe(u, fakeRes(), { since: firstSeq }).resync, true);
  });
});

describe('③ 没人听的时候', () => {
  it('不留、不发；之后带着旧编号回来的一律 resync', () => {
    const u = newUser();
    assert.equal(UE.publish(u, 'notice', { kind: 'inbox' }), null);
    const res = fakeRes();
    assert.equal(UE.subscribe(u, res, { since: Date.now() - 1000 }).resync, true);
    assert.deepEqual(res.events('notice'), []);
  });
});

describe('④ 生产方接线', () => {
  it('job：快照随 <模块>.job_changed 来，帧是整份平铺；一阵连着变只发最后一份', async () => {
    const u = newUser();
    const res = fakeRes();
    UE.subscribe(u, res);
    emit('tasks.job_changed', { user_id: u, job_id: 'work_order:t1', job: jobOf('work_order:t1', { phase: 'queued' }) });
    emit('tasks.job_changed', { user_id: u, job_id: 'work_order:t1', job: jobOf('work_order:t1', { phase: 'working' }) });
    emit('avatar.job_changed', { user_id: u, job_id: 'work_order:t2', job: jobOf('work_order:t2') });   // 别的发布者、别的工作：各自一帧
    await wait(80);
    const jobs = res.events('job');
    assert.equal(jobs.length, 2);
    assert.deepEqual(jobs[0].data, { ...jobOf('work_order:t1', { phase: 'working' }), type: 'job', seq: jobs[0].id });
    assert.equal(jobs[1].data.job_id, 'work_order:t2');
  });

  it('job：没带快照的只是提示——有人听时不发帧、只提醒一次；没人听时推分界线（之后带旧编号回来的 resync）', async () => {
    const u = newUser();
    const res = fakeRes();
    UE.subscribe(u, res);
    const lines = await quiet(async () => {
      emit('tasks.job_changed', { user_id: u, job_id: 'work_order:t1' });
      jobChanged(u, 'work_order:t1');   // 旧助手：kernel.job_changed，同样只是提示
      jobChanged(u, 'work_order:t1');
      await wait(80);
    });
    assert.deepEqual(res.events('job'), []);
    assert.equal(lines.filter((l) => /tasks\.job_changed/.test(l)).length, 1);
    assert.equal(lines.filter((l) => /kernel\.job_changed/.test(l)).length, 1);

    // 没人听：publish 已经推过分界线（把状态建起来），再来一条提示把分界线推到现在
    const nobody = newUser();
    assert.equal(UE.publish(nobody, 'notice', { kind: 'inbox' }), null);
    await wait(5);
    const t0 = Date.now();
    await wait(5);
    jobChanged(nobody, 'delegation:t9');
    assert.equal(UE.subscribe(nobody, fakeRes(), { since: t0 }).resync, true);
    // 对照：没来过提示的人，同样的 since 不 resync（分界线留在状态建起来那一刻）
    const control = newUser();
    assert.equal(UE.publish(control, 'notice', { kind: 'inbox' }), null);
    await wait(5);
    const t1 = Date.now();
    assert.deepEqual(UE.subscribe(control, fakeRes(), { since: t1 }), { replayed: 0, resync: false });
  });

  it('activity：{ line } 原样包着，不平铺；旧助手 activityHappened 到同一种帧', () => {
    const u = newUser();
    const res = fakeRes();
    UE.subscribe(u, res);
    const line = { job_id: 'deep_work:r1', seq: 1, at: '2026-11-03T00:00:00.000Z', verb: 'search', object: { kind: null, label: '新加坡 EP（1 条）', host: null } };
    emit('tasks.job_activity', { user_id: u, line });
    activityHappened(u, { ...line, seq: 2 });
    const got = res.events('activity');
    assert.equal(got.length, 2);
    assert.deepEqual(got[0].data, { line, type: 'activity', seq: got[0].id });
    assert.equal(got[1].data.line.seq, 2);
  });

  it('card：整张、立刻发；带了 conversation_id 才有这个键；出口把私有上传路径签成 URL', () => {
    const u = newUser();
    const res = fakeRes();
    UE.subscribe(u, res);
    const card = { card_type: 'external_action', card_id: 'external_action:a1', rev: 3, phase: 'final', outcome: 'cancelled', action_id: 'a1' };
    emit('skills.card_changed', { user_id: u, card });
    emit('tasks.card_changed', { user_id: u, card: { card_type: 'deep_work', card_id: 'deep_work:r1', status: 'running', shot: '/public/v1/uploads/sbx_shot.png' }, conversation_id: 'conv_1' });
    emit('tasks.card_changed', { user_id: u, card: { card_type: 'task_progress', card_id: 'task_progress:t1' }, conversation_id: null });
    const got = res.events('card');
    assert.equal(got.length, 3);
    assert.deepEqual(got[0].data, { card, type: 'card', seq: got[0].id });
    assert.equal(got[1].data.conversation_id, 'conv_1');
    assert.match(got[1].data.card.shot, /^\/public\/v1\/uploads\/sbx_shot\.png\?exp=\d+&sig=/);
    assert.equal(got[1].data.card.status, 'running');
    assert.deepEqual(Object.keys(got[2].data).sort(), ['card', 'conversation_id', 'seq', 'type']);
    assert.equal(got[2].data.conversation_id, null);
  });

  it('deliverable：整份快照平铺成帧', () => {
    const u = newUser();
    const res = fakeRes();
    UE.subscribe(u, res);
    const snapshot = { id: 'dlv_1', kind: 'pdf', title: '行程', phase: 'ready', rev: 1, version: 1, renditions: [{ role: 'original', mime: 'application/pdf', url: '/public/v1/uploads/dlv_x.pdf?exp=1&sig=abc' }], visibility: 'private' };
    emit('skills.deliverable_changed', { user_id: u, deliverable: snapshot });
    const got = res.events('deliverable');
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].data, { ...snapshot, type: 'deliverable', seq: got[0].id });
  });

  it('notice：同类 250ms 合并；world 按 world_id 各一帧且只带 world_id；memory 的两条别名行；旧助手 noticeChanged 也到', async () => {
    const u = newUser();
    const res = fakeRes();
    UE.subscribe(u, res);
    emit('kernel.notice_changed', { user_id: u, kind: 'notification' });
    noticeChanged(u, 'notification');
    noticeChanged(u, 'notification');
    emit('memory.inbox_changed', { user_id: u });
    emit('memory.sources_changed', { user_id: u });
    emit('memory.sources_changed', { user_id: u });
    noticeChanged(u, 'waiting');
    noticeChanged(u, 'waiting');
    noticeChanged(u, 'world', { world_id: 'river_bend' });
    noticeChanged(u, 'world', { world_id: 'river_bend' });
    emit('kernel.notice_changed', { user_id: u, kind: 'world', world_id: 'harbor' });
    await wait(350);
    const got = res.events('notice').map((f) => f.data);
    assert.deepEqual(got.map((d) => d.kind).sort(), ['inbox', 'notification', 'sources', 'waiting', 'world', 'world']);
    assert.deepEqual(got.filter((d) => d.kind === 'world').map((d) => d.world_id).sort(), ['harbor', 'river_bend']);
    for (const d of got) assert.deepEqual(Object.keys(d).sort(), d.kind === 'world' ? ['kind', 'seq', 'type', 'world_id'] : ['kind', 'seq', 'type']);
  });

  it('不合契约的载荷丢掉、同一种错只提醒一次；别的帧照发', async () => {
    const u = newUser();
    const res = fakeRes();
    UE.subscribe(u, res);
    const lines = await quiet(async () => {
      emit('tasks.job_activity', { user_id: u, line: { verb: 'search' } });            // 行没有 job_id
      emit('tasks.job_activity', { user_id: u, line: { verb: 'read' } });
      emit('skills.card_changed', { card: { card_type: 'x' } });                       // 没有 user_id
      emit('skills.deliverable_changed', { user_id: u, deliverable: 'nope' });
      emit('kernel.notice_changed', { user_id: u, kind: 'world' });                    // world 缺 world_id
      emit('tasks.job_changed', { user_id: u, ref: 'work_order:t1', job: jobOf('work_order:t1') });   // 旧字段名 ref：缺 job_id
      emit('skills.card_changed', { user_id: u, card: { card_type: 'x', card_id: 'x:1' } });
      await wait(60);
    });
    assert.deepEqual(res.frames.slice(1).map((f) => f.event), ['card']);
    assert.equal(lines.filter((l) => /ignored tasks\.job_activity/.test(l)).length, 1);
    assert.ok(lines.some((l) => /ignored tasks\.job_changed: missing job_id/.test(l)));
    assert.ok(lines.some((l) => /ignored skills\.card_changed: missing user_id/.test(l)));
    assert.ok(lines.some((l) => /ignored kernel\.notice_changed: world needs a valid world_id/.test(l)));
  });
});

describe('⑤ 上限与隔离', () => {
  it('一个人最多八条流，再开就把最老的那条关掉；别人的事件到不了我这里', () => {
    const u = newUser();
    const other = newUser();
    const conns = Array.from({ length: UE.MAX_STREAMS_PER_USER + 1 }, () => fakeRes());
    for (const c of conns) UE.subscribe(u, c);
    assert.equal(conns[0].writableEnded, true);
    assert.equal(UE.userEventStats().streams, UE.MAX_STREAMS_PER_USER);
    const mine = conns.at(-1);
    const theirs = fakeRes();
    UE.subscribe(other, theirs);
    emit('skills.deliverable_changed', { user_id: other, deliverable: { id: 'dlv_2', phase: 'ready' } });
    assert.deepEqual(mine.events('deliverable'), []);
    assert.equal(theirs.events('deliverable').length, 1);
  });

  it('断开的流不再收到；关掉 res 之后 publish 把它从名单里剔掉', () => {
    const u = newUser();
    const a = fakeRes();
    const b = fakeRes();
    UE.subscribe(u, a);
    UE.subscribe(u, b);
    a.close();
    emit('tasks.job_activity', { user_id: u, line: { job_id: 'j', seq: 1, verb: 'read' } });
    assert.deepEqual(a.events('activity'), []);
    assert.equal(b.events('activity').length, 1);
    b.writableEnded = true;
    emit('tasks.job_activity', { user_id: u, line: { job_id: 'j', seq: 2, verb: 'read' } });
    assert.equal(b.events('activity').length, 1);
    assert.equal(UE.userEventStats().streams, 0);
  });
});

describe('⑥ 解掉接线', () => {
  it('_unwireUserEvents 之后总线上的事件不再进流；wireUserEvents 幂等、能再接', () => {
    const u = newUser();
    const res = fakeRes();
    UE.subscribe(u, res);
    UE.wireUserEvents();
    UE.wireUserEvents();
    emit('tasks.job_activity', { user_id: u, line: { job_id: 'j', seq: 1, verb: 'read' } });
    assert.equal(res.events('activity').length, 1);   // 幂等：接了三次只收一份
    UE._unwireUserEvents();
    emit('tasks.job_activity', { user_id: u, line: { job_id: 'j', seq: 2, verb: 'read' } });
    activityHappened(u, { job_id: 'j', seq: 3, verb: 'read' });
    assert.equal(res.events('activity').length, 1);
    UE.wireUserEvents();
    emit('tasks.job_activity', { user_id: u, line: { job_id: 'j', seq: 4, verb: 'read' } });
    assert.equal(res.events('activity').length, 2);
  });
});
