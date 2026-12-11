// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 整理批次：夜里只提议，你收下了才动记忆，收下了也能整批撤。
 *
 * 钉住：
 *  ① 找候选：近重复成对（留权威高 / 话说得全的），沉睡低置信只挑没人确认过的；
 *  ② 出批次：一批共用 run_id、≤ 10 项、在收件箱自成「organize」一组；上一批没处理完不出新的；暂停记忆不出；
 *  ③ 收下合并：并掉的那条标已被取代、证据并过去，AI 检索不再出它；流水按 run_id 记 merge / supersede；
 *  ④ 收下归档：AI 不再提起，记忆页仍看得到；
 *  ⑤ 整批撤（undo-batch 按 turnId = run_id）：照原样还原，流水记 organize_undo；
 *  ⑥ 拒过的不再提；提议之后记忆已经变了就不动（materialise_failed）；
 *  ⑦ 去重 B4：
 *     成组不串链、值不同不并；上一批没处理完照常出、不重提同一组，待确认到 30 不再出；
 *     一字不差的状态类副本夜里直接合、收件箱一行整批可撤；事件类一字不差但没有同一个发生时间的照旧出卡；
 *     shadow 只数、行为不变。
 *
 * Run: npx vitest run test/ported/memory-organize.test.mjs
 *
 *（建账号落在假端口种子上，暂停记忆写进假端口 identity 的设置行）。
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { captureMemory, deleteCapturedEpisode } from '../../src/memory/capture.mjs';
import { listEpisodes, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { listChanges } from '../../src/memory/change-log.mjs';
import {
  findMergeCandidates, findMergeGroups, findArchiveCandidates, runOrganizeForUser, MAX_BATCH_ITEMS, MAX_BATCH_ITEMS_V2, MAX_PENDING_ORGANIZE,
} from '../../src/memory/organize.service.mjs';
import { processCaptureDecisions, undoCapturesBatch, buildInboxSnapshot } from '../../src/memory/inbox.service.mjs';
import { recallOwnEpisodes } from '../../src/memory/recall.mjs';
import * as Metrics from '../../src/lib/metrics.mjs';

const store = Store();
const users = [];
afterAll(async () => { for (const id of users) { await store.wipeUser(id); wipeUserMemory(id); } });
afterEach(() => { vi.unstubAllEnvs(); });

function mkUser(tag) {
  const u = store.createUser({ email: `organize-${tag}-${Math.random().toString(36).slice(2, 8)}@example.com` });
  users.push(u.id);
  return { id: u.id };
}
const remember = (userId, text, writeOrigin = 'chat_auto', extra = {}) => captureMemory({
  store, userId, type: 'important_info', contentRaw: text, source: 'chat', writeOrigin, embed: false,
  evidence: [{ kind: 'chat', excerpt: text }], ...extra,
}).episode;
const pendingOrganize = (userId) => store.listCaptures(userId, { status: 'pending', limit: 1000 })
  .filter((c) => c.kind === 'organize_merge' || c.kind === 'organize_archive');

describe('① 找候选', () => {
  const now = new Date('2026-10-12T00:00:00Z');
  const ep = (id, over = {}) => ({
    id, content_raw: '', status: 'active', created_at: '2026-10-01T00:00:00Z', authority: 'auto_saved', ...over,
  });

  it('近重复成对：留你说的那条；同一条只进一对', () => {
    const pairs = findMergeCandidates([
      ep('a', { content_raw: '我每周三晚上打羽毛球' }),
      ep('b', { content_raw: '我每周三晚上去打羽毛球', authority: 'user_authored' }),
      ep('c', { content_raw: '我每周三晚上打羽毛球。' }),
      ep('d', { content_raw: '我对花生过敏' }),
    ], { now });
    expect(pairs).toHaveLength(1);
    expect(pairs[0].keep.id).toBe('b');
    expect(pairs[0].key).toBe('merge:a+b');
  });

  it('沉睡低置信：你说的、你确认的、人生节点、权重高、最近被想起的都不挑', () => {
    const old = '2026-01-01T00:00:00Z';
    const picks = findArchiveCandidates([
      ep('x', { content_raw: '好像喜欢爵士乐', confidence: 0.3, created_at: old }),
      ep('mine', { content_raw: '我说的', confidence: 0.3, created_at: old, authority: 'user_authored' }),
      ep('ok', { content_raw: '我确认的', confidence: 0.3, created_at: old, authority: 'user_confirmed' }),
      ep('life', { content_raw: '搬家', confidence: 0.3, created_at: old, life_event: { category: 'move' } }),
      ep('heavy', { content_raw: '重要', confidence: 0.3, created_at: old, impact_score: 0.9 }),
      ep('recent', { content_raw: '最近被想起', confidence: 0.3, created_at: old, last_accessed_at: '2026-09-30T00:00:00Z' }),
      ep('sure', { content_raw: '置信高', confidence: 0.9, created_at: old }),
    ], { now });
    expect(picks.map((p) => p.episode.id)).toEqual(['x']);
  });
});

describe('② 出批次', () => {
  it('一批共用 run_id、在收件箱自成一组；上一批没处理完不出新的', () => {
    const U = mkUser('batch');
    remember(U.id, '我在新加坡做产品经理');
    remember(U.id, '我在新加坡做产品经理。');
    const r = runOrganizeForUser(U.id);
    expect(r).toMatchObject({ created: 1, merges: 1 });
    expect(r.run_id).toMatch(/^org_\d{8}_/);
    const items = pendingOrganize(U.id);
    expect(items.every((c) => c.turn_id === r.run_id && c.payload.run_id === r.run_id)).toBe(true);

    const snap = buildInboxSnapshot(U);
    const mine = snap.items.filter((i) => i.origin === 'organize');
    expect(mine).toHaveLength(1);
    expect(snap.counts.organize).toBe(1);
    expect(mine[0].candidate.organize).toMatchObject({ run_id: r.run_id });
    expect(mine[0].candidate.organize.keep.content).toBeTruthy();

    expect(runOrganizeForUser(U.id)).toMatchObject({ created: 0, skipped: 'previous_batch_pending' });
  });

  it('每批不超过上限', () => {
    const U = mkUser('cap');
    for (let i = 0; i < 12; i++) {
      remember(U.id, `第${i}号想法：周末去爬山看日出${'。'.repeat(i % 2)}`);
      remember(U.id, `第${i}号想法：周末去爬山看日出！`);
    }
    const r = runOrganizeForUser(U.id);
    expect(r.created).toBeLessThanOrEqual(MAX_BATCH_ITEMS);
  });

  it('暂停记忆的人不出', () => {
    const U = mkUser('paused');
    remember(U.id, '我住在东京');
    remember(U.id, '我住在东京。');
    store.updateSettings(U.id, { privacy_settings: { pause_memory: true } });
    expect(runOrganizeForUser(U.id)).toMatchObject({ created: 0, skipped: 'memory_paused' });
  });
});

describe('③⑤ 合并：收下才动，整批可撤', () => {
  it('收下 → 并掉的那条退场、证据并过去、AI 检索不再出它；撤销 → 原样还原', async () => {
    const U = mkUser('merge');
    const mine = remember(U.id, '我每天早上六点起床跑步', 'manual');      // 你亲手记的：留它
    const auto = remember(U.id, '我每天早上六点起床去跑步');               // 自动收下的：并掉它
    const { run_id } = runOrganizeForUser(U.id);
    const [cap] = pendingOrganize(U.id);
    expect(cap.payload.keep.id).toBe(mine.id);
    expect(cap.payload.drop.id).toBe(auto.id);

    // 夜里只提议：没收下之前两条都还在用
    expect(listEpisodes(U.id).map((e) => e.id)).toEqual(expect.arrayContaining([mine.id, auto.id]));

    const res = await processCaptureDecisions(U, [{ id: cap.id, decision: 'approve' }]);
    expect(res.confirmed).toEqual([cap.id]);
    const all = listEpisodes(U.id, { includeSuperseded: true, limit: 100 });
    const kept = all.find((e) => e.id === mine.id);
    const gone = all.find((e) => e.id === auto.id);
    expect(gone).toMatchObject({ status: 'superseded', superseded_by: mine.id });
    expect(kept.supersedes).toContain(auto.id);
    expect(kept.evidence.map((e) => e.excerpt)).toEqual(expect.arrayContaining(['我每天早上六点起床去跑步']));
    const hits = (await recallOwnEpisodes(U.id, '跑步', { limit: 10 })).map((e) => e.id);
    expect(hits).toContain(mine.id);
    expect(hits).not.toContain(auto.id);

    const ops = listChanges(U.id, { runId: run_id }).map((e) => `${e.op}:${e.episode_id === mine.id ? 'keep' : 'drop'}`);
    expect(ops).toEqual(expect.arrayContaining(['merge:keep', 'supersede:drop']));

    // 整批撤：按 run_id（即 turn_id）
    const undo = await undoCapturesBatch(U, { turnId: run_id });
    expect(undo.undone).toEqual([cap.id]);
    const after = listEpisodes(U.id, { limit: 100 });
    expect(after.map((e) => e.id)).toEqual(expect.arrayContaining([mine.id, auto.id]));
    expect(after.find((e) => e.id === mine.id).supersedes || []).not.toContain(auto.id);
    expect(listChanges(U.id, { runId: run_id }).some((e) => e.op === 'organize_undo')).toBe(true);
  });
});

describe('④ 归档：AI 不再提起，记忆页仍看得到', () => {
  it('收下 → 默认读取（AI 路径）不出，浏览面（含已退场）还在；撤销 → 回来', async () => {
    const U = mkUser('archive');
    const ep = remember(U.id, '好像对陶艺有点兴趣', 'chat_auto', { confidence: 0.3 });
    const future = new Date(Date.now() + 200 * 24 * 60 * 60 * 1000);
    const r = runOrganizeForUser(U.id, { now: future });
    expect(r).toMatchObject({ archives: 1 });
    const [cap] = pendingOrganize(U.id);
    expect(cap.kind).toBe('organize_archive');

    await processCaptureDecisions(U, [{ id: cap.id, decision: 'approve' }]);
    expect(listEpisodes(U.id).map((e) => e.id)).not.toContain(ep.id);
    const browse = listEpisodes(U.id, { includeSuperseded: true, limit: 100 }).find((e) => e.id === ep.id);
    expect(browse).toMatchObject({ status: 'expired' });
    expect(listChanges(U.id, { episodeIds: [ep.id] }).some((e) => e.op === 'archive' && e.run_id === r.run_id)).toBe(true);

    await undoCapturesBatch(U, { turnId: r.run_id });
    expect(listEpisodes(U.id).map((e) => e.id)).toContain(ep.id);
  });
});

describe('⑥ 拒过的不再提；记忆变了就不动', () => {
  it('拒绝之后下一晚不再提同一对', async () => {
    const U = mkUser('reject');
    remember(U.id, '我喜欢靠窗的座位');
    remember(U.id, '我比较喜欢靠窗的座位');
    runOrganizeForUser(U.id);
    const [cap] = pendingOrganize(U.id);
    await processCaptureDecisions(U, [{ id: cap.id, decision: 'reject' }]);
    expect(runOrganizeForUser(U.id)).toMatchObject({ created: 0 });
  });

  it('提议之后其中一条被删了：收下失败，什么都不动', async () => {
    const U = mkUser('stale');
    const a = remember(U.id, '我在学日语');
    const b = remember(U.id, '我在学日语了');
    runOrganizeForUser(U.id);
    const [cap] = pendingOrganize(U.id);
    deleteCapturedEpisode({ store, userId: U.id, episodeId: cap.payload.drop.id });
    const res = await processCaptureDecisions(U, [{ id: cap.id, decision: 'approve' }]);
    expect(res.confirmed).toEqual([]);
    expect(res.failed.map((f) => f.id)).toEqual([cap.id]);
    const left = listEpisodes(U.id).map((e) => e.id);
    expect(left).toContain(cap.payload.keep.id);
    expect([a.id, b.id]).toContain(cap.payload.keep.id);
  });
});

describe('⑦ 去重 B4：成组、一字不差的夜里直接合（MEMORY_DEDUP_V2=on）', () => {
  const now = new Date('2026-10-12T00:00:00Z');
  const on = () => vi.stubEnv('MEMORY_DEDUP_V2', 'on');
  const ep = (id, content_raw, over = {}) => ({ id, content_raw, status: 'active', created_at: '2026-10-01T00:00:00Z', authority: 'auto_saved', type: 'important_info', ...over });

  it('成组不串链：A≈B、B≈C 而 A≉C，不会被一张卡合掉三条；值不同的不进组', () => {
    const A = ep('a', '我周末喜欢去公园散步');
    const B = ep('b', '我周末喜欢去公园散步和跑步');
    const C = ep('c', '我周末喜欢去公园散步和跑步还有游泳骑车爬山');
    for (const order of [[A, B, C], [C, B, A], [B, A, C]]) {
      const groups = findMergeGroups(order, { now });
      for (const g of groups) {
        const ids = [g.keep.id, ...g.drops.map((d) => d.id)];
        expect(ids.includes('a') && ids.includes('c')).toBe(false);
      }
    }
    expect(findMergeGroups([ep('w1', '我体重 78 公斤'), ep('w2', '我体重 71 公斤')], { now })).toEqual([]);
  });

  it('一字不差的留最早的那条（你说的仍然优先）；近重复照旧留话说得全的', () => {
    const [g] = findMergeGroups([
      ep('late', 'i prefer  window seats!', { created_at: '2026-10-03T00:00:00Z' }),
      ep('early', 'I prefer window seats', { created_at: '2026-10-01T00:00:00Z' }),
      ep('mid', 'I prefer window seats.', { created_at: '2026-10-02T00:00:00Z' }),
    ], { now });
    expect(g).toMatchObject({ exact: true, autoOk: true });
    expect(g.keep.id).toBe('early');
    const [m] = findMergeGroups([
      ep('x', 'I prefer window seats', { created_at: '2026-10-01T00:00:00Z' }),
      ep('y', 'I prefer window seats on long flights', { created_at: '2026-10-02T00:00:00Z' }),
    ], { now });
    expect(m).toMatchObject({ exact: false, autoOk: false });
    expect(m.keep.id).toBe('y');
    const [u] = findMergeGroups([
      ep('auto', 'I prefer window seats', { created_at: '2026-10-01T00:00:00Z' }),
      ep('said', 'I prefer window seats.', { created_at: '2026-10-05T00:00:00Z', authority: 'user_authored' }),
    ], { now });
    expect(u.keep.id).toBe('said');
  });

  it('上一批没处理完照常出新的，但不重提同一组、不拿占着的碎片再出卡', () => {
    on();
    const U = mkUser('v2batch');
    remember(U.id, '我在新加坡做产品经理');
    remember(U.id, '我在新加坡做产品经理了');
    const r = runOrganizeForUser(U.id);
    expect(r).toMatchObject({ created: 1, merges: 1 });
    const again = runOrganizeForUser(U.id);
    expect(again.created).toBe(0);
    expect(again.skipped).toBeUndefined();
    remember(U.id, '我养了一只叫年糕的猫');
    remember(U.id, '我养了一只叫年糕的橘猫');
    const third = runOrganizeForUser(U.id);
    expect(third).toMatchObject({ created: 1, merges: 1 });
    expect(third.run_id).not.toBe(r.run_id);
    expect(pendingOrganize(U.id)).toHaveLength(2);
  });

  it('每批不超过 30；待确认里的整理提议到 30 就不再出新的', () => {
    on();
    const U = mkUser('v2cap');
    // 编号不同＝值不同，各自成对、不串成一组；每对多一个字，不是一字不差（不自动合）
    for (let i = 0; i < MAX_BATCH_ITEMS_V2 + 5; i++) {
      remember(U.id, `第${i}号想法：周末去爬山看日出`);
      remember(U.id, `第${i}号想法：周末去爬山看日出了`);
    }
    const r = runOrganizeForUser(U.id);
    expect(r.created).toBe(MAX_BATCH_ITEMS_V2);
    expect(pendingOrganize(U.id)).toHaveLength(MAX_PENDING_ORGANIZE);
    expect(runOrganizeForUser(U.id)).toMatchObject({ created: 0, skipped: 'organize_queue_full' });
  });

  it('三条说的是同一件事 → 一张卡（drops 两条）；收下两条都退场，撤销都回来', async () => {
    on();
    const U = mkUser('group');
    const mine = remember(U.id, '我每周三晚上去打羽毛球', 'manual');
    const x = remember(U.id, '我每周三晚上打羽毛球');
    const y = remember(U.id, '每周三晚上我去打羽毛球');
    const r = runOrganizeForUser(U.id);
    expect(r).toMatchObject({ created: 1, merges: 1 });
    const [cap] = pendingOrganize(U.id);
    expect(cap.payload.keep.id).toBe(mine.id);
    expect(cap.payload.drops.map((d) => d.id).sort()).toEqual([x.id, y.id].sort());
    expect(cap.payload.drop.id).toBe(cap.payload.drops[0].id);   // 旧客户端只认 drop：照旧带第一条
    const item = buildInboxSnapshot(U).items.find((i) => i.origin === 'organize');
    expect(item.candidate.organize.drops).toHaveLength(2);

    await processCaptureDecisions(U, [{ id: cap.id, decision: 'approve' }]);
    const all = listEpisodes(U.id, { includeSuperseded: true, limit: 100 });
    for (const id of [x.id, y.id]) expect(all.find((e) => e.id === id)).toMatchObject({ status: 'superseded', superseded_by: mine.id });
    expect(all.find((e) => e.id === mine.id).supersedes).toEqual(expect.arrayContaining([x.id, y.id]));

    await undoCapturesBatch(U, { turnId: r.run_id });
    const back = listEpisodes(U.id, { limit: 100 }).map((e) => e.id);
    expect(back).toEqual(expect.arrayContaining([mine.id, x.id, y.id]));
  });

  it('状态类一字不差（只差标点、空白、大小写）：夜里直接合，不进待确认；收件箱一行，整批撤得回；撤过的不再合', async () => {
    on();
    const U = mkUser('auto');
    const a = remember(U.id, '我住在东京');
    const b = remember(U.id, '我住在东京。');
    const c = remember(U.id, '我 住在 东京！');
    const r = runOrganizeForUser(U.id);
    expect(r).toMatchObject({ created: 0, auto_merged: 1 });
    expect(r.auto_run_id).toMatch(/^orgauto_\d{8}_/);
    expect(pendingOrganize(U.id)).toHaveLength(0);
    expect(listEpisodes(U.id, { limit: 100 }).filter((e) => /东京/.test(e.content_raw))).toHaveLength(1);
    expect(listChanges(U.id, { runId: r.auto_run_id }).some((e) => e.op === 'merge' && e.actor === 'organizer')).toBe(true);

    const snap = buildInboxSnapshot(U);
    expect(snap.auto_merged).toEqual([expect.objectContaining({ turn_id: r.auto_run_id, count: 1, copies: 2 })]);

    const undo = await undoCapturesBatch(U, { turnId: r.auto_run_id });
    expect(undo.undone).toHaveLength(1);
    expect(listEpisodes(U.id, { limit: 100 }).map((e) => e.id)).toEqual(expect.arrayContaining([a.id, b.id, c.id]));
    expect(buildInboxSnapshot(U).auto_merged).toEqual([]);
    expect(runOrganizeForUser(U.id)).toMatchObject({ created: 0 });
    expect(runOrganizeForUser(U.id).auto_merged).toBeUndefined();
  });

  it('事件类一字不差：没有同一个发生时间 → 照旧出卡让你定（可能是两天的两次）；发生时间相同 → 直接合', () => {
    on();
    const U = mkUser('event');
    const run = (text, extra = {}) => captureMemory({
      store, userId: U.id, type: 'key_event', contentRaw: text, source: 'chat', writeOrigin: 'chat_auto', embed: false,
      evidence: [{ kind: 'chat', excerpt: text }], ...extra,
    }).episode;
    run('早上晨跑了五公里');
    run('早上晨跑了五公里。');
    const r1 = runOrganizeForUser(U.id);
    expect(r1).toMatchObject({ created: 1, merges: 1 });
    expect(r1.auto_merged).toBeUndefined();

    const V = mkUser('event-same');
    const day = { value: '2026-10-05', precision: 'day' };
    const add = (text) => captureMemory({
      store, userId: V.id, type: 'key_event', contentRaw: text, source: 'chat', writeOrigin: 'chat_auto', embed: false,
      eventTime: day, evidence: [{ kind: 'chat', excerpt: text }],
    }).episode;
    add('去了一趟京都');
    add('去了一趟京都！');
    expect(runOrganizeForUser(V.id)).toMatchObject({ created: 0, auto_merged: 1 });
  });

  it('shadow：照旧成对出卡、照旧不合，只数一下 B4 会怎么做', () => {
    vi.stubEnv('MEMORY_DEDUP_V2', 'shadow');
    const U = mkUser('shadow');
    remember(U.id, '我住在大阪');
    remember(U.id, '我住在大阪。');
    const c = (k) => Metrics.getCounter?.(`memory_route_organize_${k}`) || 0;
    const before = c('b4_shadow_auto');
    const r = runOrganizeForUser(U.id);
    expect(r).toMatchObject({ created: 1, merges: 1 });
    expect(r.auto_merged).toBeUndefined();
    const [cap] = pendingOrganize(U.id);
    expect(cap.payload.drops).toBeUndefined();   // 开关关着：payload 逐字节是 B4 之前的样子
    expect(c('b4_shadow_auto')).toBe(before + 1);
  });

  it('关着（缺省）：一字不差的也只出卡、不直接合', () => {
    const U = mkUser('off');
    remember(U.id, '我住在札幌');
    remember(U.id, '我住在札幌。');
    expect(runOrganizeForUser(U.id)).toMatchObject({ created: 1, merges: 1 });
    expect(listEpisodes(U.id, { limit: 50 }).filter((e) => /札幌/.test(e.content_raw))).toHaveLength(2);
  });
});
