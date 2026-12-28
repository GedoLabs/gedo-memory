// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「Gedo 动过的」每一处：列得出动了什么、当时看到了什么，
 * 一处一处退得回去；查不到就说查不到，后来又改过的不给退。模型是假的。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { Store } from '../src/lib/store.mjs';
import * as Mem from '../src/memory/memory-file.service.mjs';
import { captureMemory } from '../src/memory/capture.mjs';
import * as Log from '../src/memory/change-log.mjs';
import { gedoChanges } from '../src/memory/gedo-changes.mjs';
import { approveCaptureWithEdits } from '../src/memory/inbox.service.mjs';
import { runOrganizeForUser } from '../src/memory/organize.service.mjs';
import { guardedProfileWrite, listProfileSnapshots } from '../src/memory/profile-guard.mjs';
import { sayBench } from './support/say-bench.mjs';

let x;
beforeAll(async () => { x = await sayBench('say-changes'); });
afterAll(() => x.done());
beforeEach(() => { vi.stubEnv('ENABLE_LLM', 'true'); vi.stubEnv('FEATURE_TASK_COMMAND', 'true'); vi.stubEnv('MEMORY_DEDUP_V2', 'on'); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

const { episodeById } = Mem;
const list = async (userId, query = '') => { const r = await x.call(userId, 'GET', `/v1/memory/changes${query}`); expect(r.status).toBe(200); return r.items; };
const one = async (userId, kind) => { const items = (await list(userId)).filter((i) => i.kind === kind); expect(items).toHaveLength(1); return items[0]; };
const apply = (userId, ops) => x.call(userId, 'POST', '/v1/memory/command/apply', { ops: [ops].flat() });
const hear = (userId, text) => x.call(userId, 'POST', '/v1/memory/command', { text, page: 'changes' });
const putBack = async (userId, { id }) => { const r = await apply(userId, { op: 'gedo.back', change_id: id }); expect(r).toMatchObject({ status: 200, ok: true, done: [{ op: 'gedo.back', id }] }); return r.undo; };
const without = (row, ...keys) => Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)));

const QUOTE = '今天和沈遥聊了很久，评审还是要有分寸。';
/** 对话里自动记下的一条：碎片、候选，和对话那边写的一样。 */
function auto(userId, content, { status = 'saved', evidence = [{ kind: 'turn', excerpt: QUOTE, turn_id: 't1' }], ...more } = {}) {
  const provisional = status === 'provisional';
  const { item, episode } = captureMemory({
    store: Store(), userId, type: 'key_event', contentRaw: content, source: 'auto_extract', evidence, embed: false,
    writeOrigin: provisional ? 'chat_provisional' : 'chat_auto', ...(provisional ? { status: 'provisional' } : {}), ...more,
  });
  const c = Store().createCapture(userId, { kind: 'memory', source: 'auto_extract', status, payload: { type: 'key_event', content }, evidence, confidence: 0.9 });
  Store().updateCapture(userId, c.id, { episode_id: episode.id, memory_item_id: item.id });
  return { id: episode.id, capture: c.id };
}
/** 自动收下的一条改口：旧的收起来。 */
async function correction(userId, oldId, content) {
  const c = Store().createCapture(userId, { kind: 'memory', source: 'import', source_id: 'src1', intent: 'correction', supersede_targets: [{ id: oldId }], payload: { type: 'important_info', content }, confidence: 0.95 });
  const patch = await approveCaptureWithEdits({ id: userId }, c, {}, { auto: true });
  Store().updateCapture(userId, c.id, { ...patch, status: 'saved' });
  return { id: patch.episode_id, capture: c.id };
}
const values = (userId) => Mem.getProfile(userId).core_identity.values.top_priorities;

describe('记下一条', () => {
  it('说得出当时看到的是哪句；退回去就是删掉它，界面等 30 秒再发，没有撤销凭据', async () => {
    const u = x.newUser();
    const { id, capture } = auto(u, '和沈遥聊了评审的分寸');
    const row = await one(u, 'recorded');
    expect(row).toEqual({
      id: `r.${id}`, kind: 'recorded', at: expect.any(String), day: expect.any(String), text: '记下：和沈遥聊了评审的分寸',
      why: `当时看到的是这句：「${QUOTE}」`, episode_id: id, deletes: true, can_back: true,
    });
    expect(await putBack(u, row)).toBeNull();
    expect([episodeById(u, id), Store().getCapture(u, capture).status, await list(u)]).toEqual([null, 'undone', []]);
  });

  it('还没确认就在用的、没有候选的，都退得掉', async () => {
    const u = x.newUser();
    const a = auto(u, '周末去了趟苏州', { status: 'provisional' });
    const b = x.add(u, '在看一本讲写作的书', { source: 'auto_extract', writeOrigin: 'chat_tool' });
    for (const row of await list(u)) await putBack(u, row);
    expect([episodeById(u, a.id), Store().getCapture(u, a.capture).status, episodeById(u, b.id), await list(u)]).toEqual([null, 'undone', null, []]);
  });

  it('和删一条记忆是同一条路：夜里并进来的副本一起删，留一条安全记录，记得是哪台设备', async () => {
    const u = x.newUser();
    const [a, b] = ['不吃香菜', '不吃香菜。'].map((t) => auto(u, t, { type: 'important_info' }));
    expect(runOrganizeForUser(u).auto_merged).toBe(1);
    const row = (await list(u)).find((i) => i.kind === 'recorded' && i.can_back);
    const logged = [];
    x.t.kernel.identity.securityEvents = { add: (e) => { logged.push([e.type, e.user_agent]); return { id: 'e1' }; } };
    await putBack(u, row);
    expect([a, b].map((e) => episodeById(u, e.id))).toEqual([null, null]);
    expect(logged).toEqual([['memory_deleted', 'say-bench']]);
    delete x.t.kernel.identity.securityEvents;
  });

  it('没留下那句原话：说查不到，不编', async () => {
    const u = x.newUser();
    auto(u, '周末去了趟苏州', { evidence: [] });
    expect((await one(u, 'recorded')).why).toBe('查不到当时看到了什么。');
  });

  it('资料里读到的，说是资料里的那句', async () => {
    const u = x.newUser();
    auto(u, '去年体检血脂偏高', { evidence: [{ kind: 'chunk', excerpt: '总胆固醇 6.1', source_id: 'src-1', chunk_i: 0 }] });
    expect(await one(u, 'recorded')).toMatchObject({ why: '当时看到的是资料里的这句：「总胆固醇 6.1」', source_id: 'src-1' });
  });

  it('念的是不是你自己在对话里说的，分得清：资料里的、别家 AI 带来的标 outside', async () => {
    const quoting = async (evidence) => { const u = x.newUser(); auto(u, '去年体检血脂偏高', { evidence }); return (await one(u, 'recorded')).outside; };
    expect(await quoting([{ kind: 'turn', excerpt: '去年体检说我血脂偏高', turn_id: 't1' }])).toBeUndefined();
    expect(await quoting([{ kind: 'chunk', excerpt: '总胆固醇 6.1' }])).toBe(true);
    expect(await quoting([{ kind: 'turn', excerpt: '他说过血脂偏高' }])).toBe(true);
    expect(await quoting([])).toBeUndefined();
  });

  it('你自己记的、自己搬进来的一整份、世界里的，不在这里', async () => {
    const u = x.newUser();
    x.add(u, '我自己写的一条');
    x.add(u, '从别处搬来的一条', { writeOrigin: 'gmp_import' });
    auto(u, '世界里的一条', { tags: ['parallel_life'] });
    expect(await list(u)).toEqual([]);
  });

  it('后来你改过这句：还列着，退不了；直接叫接口也不退', async () => {
    const u = x.newUser();
    const { id } = auto(u, '和沈遥聊了评审的分寸');
    await apply(u, { op: 'memory.edit', episode_id: id, set: { content_raw: '和沈遥聊了评审怎么说话。' } });
    const row = await one(u, 'recorded');
    expect(row).toMatchObject({ id: `r.${id}`, can_back: false });
    expect(await apply(u, { op: 'gedo.back', change_id: row.id })).toEqual({ status: 409, error: 'changed', index: 0 });
    expect(episodeById(u, id)).not.toBeNull();
  });
});

describe('归到哪一面', () => {
  it('你没选、按字眼归的：说得出看到了哪几个字；退回去就是哪一面都不归，撤得回来', async () => {
    const u = x.newUser();
    const { id } = await x.call(u, 'POST', '/v1/memory/episodes', { type: 'key_event', content_raw: '早上跑步，锻炼了四十分钟' });
    const row = await one(u, 'filed');
    expect(row).toMatchObject({ id: `f.${id}`, text: '「早上跑步，锻炼了四十分钟」归到了健康', why: '里面写着「锻炼」「跑步」。', dimensions: ['health'], episode_id: id, can_back: true });
    expect(row).not.toHaveProperty('deletes');
    const undo = await putBack(u, row);
    expect([episodeById(u, id).dimensions, await list(u)]).toEqual([[], []]);
    expect(await apply(u, undo)).toMatchObject({ ok: true });
    expect([episodeById(u, id).dimensions, await list(u)]).toEqual([['health'], [row]]);
  });

  it('别的两个记法也一样；你选了的、后来你改归别处的，不算 Gedo 归的', async () => {
    const u = x.newUser();
    await x.call(u, 'POST', '/v1/memory/capture', { type: 'key_event', content_raw: '和团队对了一遍项目' });
    const c = Store().createCapture(u, { kind: 'memory', source: 'auto_extract', payload: { type: 'key_event', content: '看了一场电影' }, confidence: 0.6 });
    await x.call(u, 'POST', '/v1/me/captures/decide-batch', { decisions: [{ id: c.id, decision: 'approve' }] });
    await x.call(u, 'POST', '/v1/memory/episodes', { type: 'key_event', content_raw: '早上跑步', dimensions: ['hobby'] });
    const { id } = await x.call(u, 'POST', '/v1/memory/episodes', { type: 'key_event', content_raw: '晚上读书' });
    await apply(u, { op: 'memory.edit', episode_id: id, set: { dimensions: ['hobby'] } });
    expect((await list(u)).map((i) => i.text).sort()).toEqual(['「和团队对了一遍项目」归到了事业', '「看了一场电影」归到了兴趣']);
  });

  it('改过正文，退的是现在这一版', async () => {
    const u = x.newUser();
    const { id } = await x.call(u, 'POST', '/v1/memory/episodes', { type: 'key_event', content_raw: '早上跑步' });
    const { done: [{ id: now }] } = await apply(u, { op: 'memory.edit', episode_id: id, set: { content_raw: '早上慢走' } });
    const row = await one(u, 'filed');
    expect(row).toMatchObject({ text: '「早上慢走」归到了健康', why: '里面写着「跑步」。', episode_id: now });
    await putBack(u, row);
    expect(episodeById(u, now).dimensions).toEqual([]);
  });
});

describe('并成一条', () => {
  it('夜里把写得一样的并成一条：退回去两条都在，撤了又是一条', async () => {
    const u = x.newUser();
    const a = x.add(u, '第一次跑完 10 公里', { type: 'important_info' });
    const b = x.add(u, '第一次跑完10公里。', { type: 'important_info' });
    expect(runOrganizeForUser(u).auto_merged).toBe(1);
    const [keep, drop] = [a, b].sort((p, q) => Number(episodeById(u, p.id).status === 'superseded') - Number(episodeById(u, q.id).status === 'superseded'));
    const after = [keep, drop].map((e) => episodeById(u, e.id));
    const row = await one(u, 'merged');
    expect(row).toMatchObject({ text: `两条说的是同一回事，并成了一条：${keep.content_raw}`, why: '这两条写的是一样的。', episode_id: keep.id, can_back: true });
    const undo = await putBack(u, row);
    expect([a, b].map((e) => episodeById(u, e.id).status)).toEqual(['active', 'active']);
    expect(await list(u)).toEqual([]);
    expect(runOrganizeForUser(u).auto_merged ?? 0).toBe(0); // 退过的，下一晚不再并
    expect(Store().getCapture(u, row.id.slice(2)).status).toBe('undone'); // 旧的那一页也不再给退
    expect(await apply(u, undo)).toMatchObject({ ok: true });
    expect([keep, drop].map((e) => without(episodeById(u, e.id), 'updated_at'))).toEqual(after.map((e) => without(e, 'updated_at')));
    expect(await list(u)).toEqual([row]);
  });

  it('你自己点头并的，不在这里', async () => {
    const u = x.newUser();
    for (const t of ['每周六早上去江边跑步', '每周六的早上会去江边跑步']) x.add(u, t, { type: 'important_info' });
    runOrganizeForUser(u);
    const card = Store().listCaptures(u, { status: 'pending' }).find((c) => c.kind === 'organize_merge');
    expect(await x.call(u, 'POST', '/v1/me/captures/decide-batch', { decisions: [{ id: card.id, decision: 'approve' }] })).toMatchObject({ status: 200 });
    expect([episodeById(u, card.payload.drops?.[0]?.id ?? card.payload.drop.id).status, await list(u)]).toEqual(['superseded', []]);
  });

  it('三条的说三条；留下的那条后来改过，退不了', async () => {
    const u = x.newUser();
    for (const t of ['不吃香菜', '不吃香菜。', '不吃 香菜']) x.add(u, t);
    runOrganizeForUser(u);
    const row = await one(u, 'merged');
    expect([row.text, row.why]).toEqual([expect.stringMatching(/^3 条说的是同一回事，并成了一条：/), '这 3 条写的是一样的。']);
    await apply(u, { op: 'memory.edit', episode_id: row.episode_id, set: { content_raw: '现在能吃香菜了' } });
    expect(await one(u, 'merged')).toMatchObject({ id: row.id, can_back: false });
  });
});

describe('旧的收起来', () => {
  it('说得出新的旧的各是什么；退回去旧的也在用，删新的那条不会把它带走', async () => {
    const u = x.newUser();
    const old = x.add(u, '每天写 400 字，打开 Slack 之前');
    const { id } = await correction(u, old.id, '每天写 400 字，从 6 点半开始');
    const row = await one(u, 'replaced');
    expect(row).toMatchObject({
      text: '有条新的，旧的收起来了：每天写 400 字，从 6 点半开始', was: ['每天写 400 字，打开 Slack 之前'], now: ['每天写 400 字，从 6 点半开始'],
      why: '新的说的是「每天写 400 字，从 6 点半开始」，和旧的「每天写 400 字，打开 Slack 之前」对不上，以新的为准。', episode_id: id, can_back: true,
    });
    const undo = await putBack(u, row);
    expect([old.id, id].map((e) => episodeById(u, e).status)).toEqual(['active', 'active']);
    expect((await list(u)).map((i) => i.kind)).toEqual(['recorded']);
    await x.call(u, 'DELETE', '/v1/me/episodes/:id', undefined, { id });
    expect(episodeById(u, old.id)).toMatchObject({ status: 'active' });
    expect(await apply(u, undo)).toMatchObject({ status: 409 }); // 新的那条都不在了，收不回去
  });

  it('撤得回来：旧的又收起来', async () => {
    const u = x.newUser();
    const old = x.add(u, '住在杭州');
    const { id } = await correction(u, old.id, '搬到了无锡');
    const was = [old.id, id].map((e) => without(episodeById(u, e), 'updated_at'));
    const row = await one(u, 'replaced');
    expect(await apply(u, await putBack(u, row))).toMatchObject({ ok: true });
    expect([old.id, id].map((e) => without(episodeById(u, e), 'updated_at'))).toEqual(was);
    expect(await one(u, 'replaced')).toEqual(row);
  });

  it('退的是记下的那条：它收起来的旧的放回来，不会两条都没了', async () => {
    const u = x.newUser();
    const old = x.add(u, '住在杭州');
    const { id } = await correction(u, old.id, '搬到了无锡，换了工作');
    expect([episodeById(u, id).dimensions, (await list(u)).map((i) => i.kind).sort()]).toEqual([['career'], ['recorded', 'replaced']]); // 归到哪一面跟着「记下」那一行，不另列
    await putBack(u, await one(u, 'recorded'));
    expect([episodeById(u, id), episodeById(u, old.id).status]).toEqual([null, 'active']);
  });
});

describe('整理画像', () => {
  const night = (userId, patch, read = []) => guardedProfileWrite(userId, patch, { source: 'consolidation.semantic', read: read.map((e) => e.id) });

  it('改之前、改之后、那次读了哪几条；挨得最近的在前，标了不让提起的、删掉的不念也不数', async () => {
    const u = x.newUser();
    Mem.updateProfile(u, { core_identity: { values: { top_priorities: ['手艺', '清晰'] } } });
    const read = ['可持续地做下去', '今天买了菜', '想把可持续的成长放在前面', '可持续这事先不提', '可持续的生意'].map((t) => x.add(u, t));
    Mem.setEpisodeFlag(u, read[3].id, { ai_excluded: true }, { actor: 'user' });
    night(u, { core_identity: { values: { top_priorities: ['手艺', '清晰', '可持续的成长'] } } }, read);
    Mem.deleteEpisode(u, read[4].id, { actor: 'user' });
    const row = await one(u, 'portrait');
    expect(row).toMatchObject({
      kind: 'portrait', field: 'core_identity.values.top_priorities', was: ['手艺', '清晰'], now: ['手艺', '清晰', '可持续的成长'],
      text: '在意的：手艺、清晰 → 手艺、清晰、可持续的成长', why: '那次读了你新记下的 3 条，和这一处最近的是「想把可持续的成长放在前面」「可持续地做下去」。', can_back: true,
      near: [{ episode_id: read[2].id, text: '想把可持续的成长放在前面' }, { episode_id: read[0].id, text: '可持续地做下去' }],
    });
    expect(listProfileSnapshots(u).map((s) => s.read)).toEqual([read.slice(0, 3).map((e) => e.id)]);
    expect(row.id).toBe(`p.${row.at}.${row.field}`);
    const undo = await putBack(u, row);
    expect([values(u), await list(u)]).toEqual([['手艺', '清晰'], []]);
    expect(await apply(u, undo)).toMatchObject({ ok: true });
    expect(values(u)).toEqual(['手艺', '清晰', '可持续的成长']);
  });

  it('夜里读过的一条，后来标了不让提起、忘掉了：连改字以前的那几版，从那份记录里去掉', async () => {
    const u = x.newUser();
    const [kept, hidden, gone] = ['今天买了菜', '在看心理医生', '在意清晰'].map((t) => x.add(u, t));
    vi.useFakeTimers({ now: new Date('2026-12-23T19:00:00Z'), toFake: ['Date'] });
    night(u, { core_identity: { north_star: '开店' } }, [kept, hidden, gone, { id: '模型写着的那会儿删掉的' }]);
    vi.setSystemTime(new Date('2026-12-24T19:00:00Z'));
    night(u, { core_identity: { traits: ['慢热'] } }, [hidden]);
    const reads = () => listProfileSnapshots(u).map((s) => s.read);
    const edit = async (id, content_raw) => (await apply(u, { op: 'memory.edit', episode_id: id, set: { content_raw } })).done[0].id;
    // 只改了字，还是那几条
    const now = await edit(await edit(hidden.id, '在看一位心理医生'), '每周看一次心理医生');
    expect(reads()).toEqual([[kept.id, hidden.id, gone.id], [hidden.id]]);
    await x.call(u, 'PATCH', '/v1/me/episodes/:id', { ai_excluded: true }, { id: now });
    expect(reads()).toEqual([[kept.id, gone.id], []]);
    await x.call(u, 'DELETE', '/v1/me/episodes/:id', undefined, { id: await edit(gone.id, '在意讲清楚') });
    expect(reads()).toEqual([[kept.id], []]);
    expect((await list(u)).map((i) => i.why)).toEqual(['查不到当时看到了什么。', '那次读了你新记下的 1 条，查不到是哪一条让它改的。']);
    // 别的几格还在，那两晚照样退得了
    await putBack(u, (await list(u))[1]);
    expect(Mem.getProfile(u).core_identity.north_star).toBeNull();
  });

  // 十五格：最老那一晚改六格，后面九晚各改一格
  const dim = (d) => `semantic_memory.dimensions.${d}.summary`;
  const OLDEST = ['core_identity.north_star', 'core_identity.profession', 'core_identity.communication.preferred_tone', 'core_identity.traits', 'core_identity.values.top_priorities', dim('health')];
  const LATER = ['core_identity.name', 'core_identity.values.non_negotiables', ...['career', 'family', 'finance', 'growth', 'social', 'hobby', 'self_realization'].map(dim)];
  const patchOf = (fields) => fields.reduce((patch, f) => {
    const keys = f.split('.');
    let o = patch;
    for (const k of keys.slice(0, -1)) o = (o[k] ??= {});
    o[keys.at(-1)] = /traits|values/.test(f) ? ['夜里写的'] : f.endsWith('tone') ? 'direct' : '夜里写的';
    return patch;
  }, {});
  function nights(u, list) {
    vi.useFakeTimers({ now: new Date('2026-12-10T19:00:00Z'), toFake: ['Date'] });
    list.forEach((fields, i) => { vi.setSystemTime(new Date(Date.UTC(2026, 11, 10 + i, 19))); night(u, patchOf(fields)); });
    vi.setSystemTime(new Date('2026-12-25T02:00:00Z'));
  }
  const kinds = (u) => { const rows = listProfileSnapshots(u); return [rows.filter((s) => s.reason !== 'user_restore').length, rows.filter((s) => s.reason === 'user_restore').length]; };

  it('一次退好几处：一起做、单子只算一次、只拍一张快照；别的几晚还在，撤销一次全回', async () => {
    const u = x.newUser();
    nights(u, [OLDEST, ...LATER.map((f) => [f])]);
    const all = await list(u);
    expect([all.length, all.every((i) => i.can_back)]).toEqual([15, true]);
    const six = all.slice(-6);
    expect(six.map((i) => i.field).sort()).toEqual([...OLDEST].sort());
    const lists = vi.spyOn(Log, 'listChanges');
    const r = await apply(u, six.map((i) => ({ op: 'gedo.back', change_id: i.id })));
    expect(lists).toHaveBeenCalledTimes(1);
    lists.mockRestore();
    expect(r).toMatchObject({ ok: true, applied: 6, failed: [] });
    expect(await list(u)).toEqual(all.slice(0, 9));
    expect(kinds(u)).toEqual([10, 1]);
    expect(await apply(u, r.undo)).toMatchObject({ ok: true });
    expect(await list(u)).toEqual(all);
  });

  it('一处一处退：退一处少一处，十晚都退得回去', async () => {
    const u = x.newUser();
    nights(u, [OLDEST.slice(0, 1), ...LATER.map((f) => [f])]);
    let left = await list(u);
    expect(left).toHaveLength(10);
    while (left.length) {
      vi.setSystemTime(Date.now() + 1000);
      await putBack(u, left[0]);
      const now = await list(u);
      expect(now).toEqual(left.slice(1));
      left = now;
    }
    expect(kinds(u)).toEqual([10, 10]);
    // 旧的那张账（靠相邻两份比）说的还是那几晚各改了什么，你退的不算到哪一晚头上
    const old = gedoChanges(u).profile;
    expect(old.map((p) => p.fields)).toEqual([...LATER].reverse().concat(OLDEST[0]).map((field) => [{ field, removed: [], added: ['夜里写的'] }]));
    // 再退一处：你自己退的留最后十张，加上紧跟在第十晚后面的那一张
    vi.setSystemTime(Date.now() + 1000);
    night(u, patchOf(OLDEST.slice(0, 1)));
    await putBack(u, await one(u, 'portrait'));
    expect([kinds(u), gedoChanges(u).profile.length]).toEqual([[10, 11], 10]);
  });

  it('一批里两次动到同一格：核的时候就挡下，一处都不做；做到那一步才发现变了的，那一笔不做', async () => {
    const u = x.newUser();
    vi.useFakeTimers({ now: new Date('2026-12-20T19:00:00Z'), toFake: ['Date'] });
    Mem.updateProfile(u, { core_identity: { profession: '学生' } });
    night(u, { core_identity: { profession: '设计师' } });
    Mem.updateProfile(u, { core_identity: { profession: '老师' } }, { actor: 'user' });
    vi.setSystemTime(new Date('2026-12-21T19:00:00Z'));
    night(u, { core_identity: { profession: '设计师' } });
    const [later, earlier] = await list(u);
    expect([later.was, earlier.was, later.can_back, earlier.can_back]).toEqual([['老师'], ['学生'], true, true]);
    const back = (i) => ({ op: 'gedo.back', change_id: i.id });
    for (const pair of [[later, earlier], [later, later]]) expect(await apply(u, pair.map(back))).toMatchObject({ status: 409, error: 'changed', index: 1 });
    expect(Mem.getProfile(u).core_identity.profession).toBe('设计师');
    expect(await apply(u, [{ op: 'basics.set', field: 'profession', value: '木匠' }, back(later)])).toMatchObject({ ok: false, applied: 1, failed: [{ index: 1, error: 'changed' }] });
    expect(Mem.getProfile(u).core_identity.profession).toBe('木匠');
  });

  it('读过的里头没有挨得上的：说读了几条、查不到是哪条，不硬凑一条', async () => {
    const u = x.newUser();
    night(u, { core_identity: { north_star: '开一家自己的工作室' } }, [x.add(u, '今天买了菜')]);
    const row = await one(u, 'portrait');
    expect(row).toMatchObject({ text: '北极星愿景：开一家自己的工作室', was: [], why: '那次读了你新记下的 1 条，查不到是哪一条让它改的。' });
    expect(row.near).toBeUndefined();
  });

  it('后来你自己又改过：那次改成了什么照旧说得对，退不了；你改的那一下不算在 Gedo 头上', async () => {
    const u = x.newUser();
    Mem.updateProfile(u, { core_identity: { north_star: '把家安顿好', values: { top_priorities: ['手艺'] } } });
    night(u, { core_identity: { north_star: '开一家自己的工作室' } });
    Mem.updateProfile(u, { core_identity: { north_star: '开一家小书店', values: { top_priorities: ['手艺', '家人'] } } }, { actor: 'user' });
    const row = await one(u, 'portrait');
    expect(row).toMatchObject({ field: 'core_identity.north_star', was: ['把家安顿好'], now: ['开一家自己的工作室'], can_back: false });
    expect(await apply(u, { op: 'gedo.back', change_id: row.id })).toMatchObject({ status: 409, error: 'changed' });
    expect(Mem.getProfile(u).core_identity.north_star).toBe('开一家小书店');
  });

  it('同一处连着两晚都改了：先退后一晚的，前一晚的才退得了', async () => {
    const u = x.newUser();
    Mem.updateProfile(u, { core_identity: { north_star: '甲' } });
    vi.useFakeTimers({ now: new Date('2026-12-23T19:00:00Z'), toFake: ['Date'] });
    night(u, { core_identity: { north_star: '乙' } });
    vi.setSystemTime(new Date('2026-12-24T19:00:00Z'));
    night(u, { core_identity: { north_star: '丙' } });
    const [later, earlier] = await list(u);
    expect([[later.now, later.can_back, later.day], [earlier.now, earlier.can_back, earlier.day]]).toEqual([[['丙'], true, '2026-12-25'], [['乙'], false, '2026-12-24']]);
    await putBack(u, later);
    const [again] = await list(u);
    expect(again).toMatchObject({ id: earlier.id, can_back: true });
    await putBack(u, again);
    expect(Mem.getProfile(u).core_identity.north_star).toBe('甲');
  });

  it('八个方面的小结用那一面的名字；以前的快照没记读了哪几条，说查不到', async () => {
    const u = x.newUser();
    night(u, { semantic_memory: { dimensions: { growth: { summary: '在学怎么写长文' } } } });
    expect(await one(u, 'portrait')).toMatchObject({ text: '学习：在学怎么写长文', why: '查不到当时看到了什么。' });
  });

  it('被挡下的那几处没写进去，不列；只留 10 份，记得住每一份', async () => {
    const u = x.newUser();
    Mem.updateProfile(u, { core_identity: { values: { non_negotiables: ['不熬夜', '不接急单', '不说谎'] } } });
    expect(night(u, { core_identity: { north_star: '开店', values: { non_negotiables: ['不熬夜'] } } }, [x.add(u, '想开店')]).guarded.fields).toEqual(['core_identity.values.non_negotiables']);
    expect(await one(u, 'portrait')).toMatchObject({ field: 'core_identity.north_star', why: '那次读了你新记下的 1 条，和这一处最近的是「想开店」。' });
    for (let i = 0; i < 11; i += 1) night(u, { core_identity: { north_star: `第 ${i} 版` } });
    expect(listProfileSnapshots(u).map((s) => [s.read, Object.values(s.now)[0]])).toEqual(Array.from({ length: 10 }, (_, i) => [[], [`第 ${i + 1} 版`]]));
  });
});

describe('补上的日子、记到卡上的事', () => {
  it('照正文里的说法补的日子：说得出是哪几个字；退了就没有日子，撤得回来', async () => {
    const u = x.newUser();
    const ep = x.add(u, '去年 9 月开始学木工');
    const other = x.add(u, '大学时候学过吉他');
    Mem.setEpisodeFlag(u, ep.id, { event_time: { value: '2025-09', precision: 'month', label: '去年 9 月', approximate: true, guessed: true } }, { actor: 'organizer', op: 'backfill' });
    Mem.recordBackfillRun(u, { run_id: 'n1', kind: 'annotations', items: [{ id: ep.id, nature: 'event', when: '2025-09' }, { id: other.id, nature: 'event' }] });
    // 记下的时候就带着推测日子的，那一晚补的是别的几格：不算补了日子
    Mem.setEpisodeFlag(u, other.id, { event_time: { value: '2018', precision: 'year', label: '大学时候', guessed: true } }, { actor: 'extract' });
    const row = await one(u, 'dated');
    expect(row).toMatchObject({ id: `d.${ep.id}`, text: '「去年 9 月开始学木工」补上了日子：2025 年 9 月', why: '里面写着「去年 9 月」。', can_back: true });
    const undo = await putBack(u, row);
    expect([episodeById(u, ep.id).event_time, await list(u)]).toEqual([null, []]);
    await apply(u, undo);
    expect(await list(u)).toEqual([row]);
    // 你自己定了日子（就算定的是同一个月）：不再是它补的
    await apply(u, { op: 'memory.edit', episode_id: ep.id, set: { event_time: { value: '2025-09' } } });
    expect(episodeById(u, ep.id).event_time).toMatchObject({ value: '2025-09' });
    expect(await list(u)).toEqual([]);
  });

  it('自动记到一张卡上的事：退回原来那样，撤得回来；你后来改过就退不了', async () => {
    const u = x.newUser();
    const who = Store().upsertEntity(u, { entity_type: 'person', name: '江屿', facts: [{ k: 'birthday', v: '3 月 1 日' }] });
    const fact = (k, v, prev) => Store().createCapture(u, { kind: 'entity_fact', source: 'auto_extract', status: 'saved', payload: { entity_id: who.id, entity_name: '江屿', k, v, prev }, evidence: [{ kind: 'turn', excerpt: '江屿生日是三月十四' }], confidence: 0.95 });
    Store().upsertEntityFact(u, who.id, { k: 'birthday', v: '3 月 14 日' });
    const c = fact('birthday', '3 月 14 日', '3 月 1 日');
    const row = await one(u, 'card');
    expect(row).toMatchObject({ id: `c.${c.id}`, text: '记下：江屿的生日：3 月 14 日', why: '当时看到的是这句：「江屿生日是三月十四」', entity_id: who.id, can_back: true });
    const undo = await putBack(u, row);
    expect([Store().getEntity(u, who.id).facts, Store().getCapture(u, c.id).status, await list(u)]).toEqual([[{ k: 'birthday', v: '3 月 1 日' }], 'undone', []]);
    await apply(u, undo);
    expect(await list(u)).toEqual([row]);
    await apply(u, { op: 'entity.edit', entity_id: who.id, set: { facts: { birthday: '3 月 15 日' } } });
    expect(await one(u, 'card')).toMatchObject({ can_back: false });
    await apply(u, { op: 'entity.edit', entity_id: who.id, set: { facts: { birthday: '3 月 1 日' } } });
    expect(await list(u)).toEqual([]); // 你自己改回去了
  });
});

describe('列出来', () => {
  it('那条已经不在了：哪一种都不再列，也不报错', async () => {
    const u = x.newUser();
    const { id: filed } = await x.call(u, 'POST', '/v1/memory/episodes', { type: 'key_event', content_raw: '早上跑步' });
    const old = x.add(u, '住在杭州');
    const { id: newer } = await correction(u, old.id, '搬到了无锡');
    for (const t of ['不吃香菜', '不吃香菜。']) x.add(u, t);
    runOrganizeForUser(u);
    const merged = await one(u, 'merged');
    // 只删掉这几条自己，收起来的那几条放回来在用
    for (const e of Mem.listEpisodes(u, { includeSuperseded: true }).filter((r) => r.superseded_by)) Mem.setEpisodeFlag(u, e.id, { put_back: { status: 'active', superseded_by: undefined } }, {});
    for (const id of [filed, newer, merged.episode_id]) Mem.deleteEpisode(u, id);
    expect(await list(u)).toEqual([]);
  });

  it('新的在前；从哪天起照账号时区算；日子写得不对回 400', async () => {
    const u = x.newUser();
    vi.useFakeTimers({ now: new Date('2026-11-30T15:00:00Z'), toFake: ['Date'] });
    auto(u, '十一月最后一天的事');
    vi.setSystemTime(new Date('2026-11-30T17:00:00Z')); // 上海已经是 12 月 1 日
    auto(u, '十二月头一天的事');
    vi.setSystemTime(new Date('2026-12-25T02:00:00Z'));
    expect(await x.call(u, 'GET', '/v1/memory/changes?since=2026-12-01')).toMatchObject({ since: '2026-12-01', total: 1, items: [{ text: '记下：十二月头一天的事', day: '2026-12-01' }] });
    expect((await x.call(u, 'GET', '/v1/memory/changes')).since).toBe('2026-11-25');
    expect((await list(u)).map((i) => i.day)).toEqual(['2026-12-01', '2026-11-30']);
    for (const bad of ['2026-13-01', '2026-12', '昨天', '']) expect(await x.call(u, 'GET', `/v1/memory/changes?since=${encodeURIComponent(bad)}`)).toMatchObject({ status: 400, detail: 'since' });
  });

  it('标了不让 AI 提起的照列，带上记号', async () => {
    const u = x.newUser();
    const { id } = auto(u, '和沈遥聊了评审的分寸');
    Mem.setEpisodeFlag(u, id, { ai_excluded: true }, { actor: 'user' });
    const who = Store().upsertEntity(u, { entity_type: 'person', name: '江屿', facts: [{ k: 'birthday', v: '3 月 14 日' }], ai_excluded: true });
    Store().createCapture(u, { kind: 'entity_fact', source: 'auto_extract', status: 'saved', payload: { entity_id: who.id, k: 'birthday', v: '3 月 14 日', prev: null }, confidence: 0.95 });
    expect((await list(u)).map((i) => [i.kind, i.ai_excluded, i.can_back]).sort()).toEqual([['card', true, true], ['recorded', true, true]]);
  });

  it('改过字以后才标的：说着旧那句的那几行也算，不给模型看', async () => {
    const u = x.newUser();
    const { id } = auto(u, '在看心理医生');
    const r = await apply(u, { op: 'memory.edit', episode_id: id, set: { content_raw: '每周看一次心理医生' } });
    expect((await one(u, 'recorded')).ai_excluded).toBeUndefined();
    await x.call(u, 'PATCH', '/v1/me/episodes/:id', { ai_excluded: true }, { id: r.done[0].id });
    expect(await one(u, 'recorded')).toMatchObject({ text: '记下：在看心理医生', ai_excluded: true });
    const prompt = x.model({ kind: 'ask' });
    await hear(u, '最近改了什么');
    expect(prompt()).not.toContain('心理医生');
  });

  it('英文、日文账号', async () => {
    const make = async (language) => {
      const u = x.newUser({ language });
      auto(u, 'Talked to Shen about reviews');
      const ep = x.add(u, 'Started pottery last March');
      Mem.setEpisodeFlag(u, ep.id, { event_time: { value: '2025-03', precision: 'month', label: 'last March', guessed: true } }, { op: 'backfill' });
      Mem.recordBackfillRun(u, { run_id: 'n1', kind: 'annotations', items: [{ id: ep.id, when: '2025-03' }] });
      guardedProfileWrite(u, { core_identity: { traits: ['Patient'] } }, { read: [ep.id] });
      return Object.fromEntries((await list(u)).map((i) => [i.kind, [i.text, i.why]]));
    };
    expect(await make('en')).toEqual({
      recorded: ['Saved: Talked to Shen about reviews', `This was based on “${QUOTE}”`],
      dated: ['Added a date to “Started pottery last March”: March 2025', 'It says “last March”.'],
      portrait: ['Traits: Patient', 'That time Gedo read 1 new memory. There is no record of which one led to this.'],
    });
    expect(await make('ja')).toEqual({
      recorded: ['記録しました：Talked to Shen about reviews', `もとになったのはこの一文です：「${QUOTE}」`],
      dated: ['「Started pottery last March」に日付を付けました：2025 年 3 月', '「last March」と書かれています。'],
      portrait: ['特性：Patient', 'そのとき読んだ新しい記憶は 1 件です。どれがもとになったかは記録がありません。'],
    });
  });

  it('别人的退不了；没有的编号回 404', async () => {
    const [u, other] = [x.newUser(), x.newUser()];
    const { id } = auto(u, '和沈遥聊了评审的分寸');
    expect(await apply(other, { op: 'gedo.back', change_id: `r.${id}` })).toMatchObject({ status: 404, error: 'not_found' });
    expect(await apply(u, { op: 'gedo.back' })).toMatchObject({ status: 404 });
    expect(episodeById(u, id)).not.toBeNull();
  });

  it('旧的那张账一个字没变：多记的几样不出现在里面', async () => {
    const u = x.newUser();
    auto(u, '和沈遥聊了评审的分寸');
    guardedProfileWrite(u, { core_identity: { north_star: '开店' } }, { source: 'consolidation.semantic', read: ['a'] });
    const old = gedoChanges(u);
    expect(old.memories.map((m) => Object.keys(m))).toEqual([['at', 'op', 'actor', 'episode_id', 'excerpt', 'status', 'undo']]);
    expect(old.profile).toEqual([{ at: expect.any(String), source: 'consolidation.semantic', fields: [{ field: 'core_identity.north_star', removed: [], added: ['开店'] }] }]);
    await x.call(u, 'POST', '/v1/memory/episodes', { type: 'key_event', content_raw: '早上跑步' });
    expect(Log.listChanges(u).at(-1)).toMatchObject({ op: 'create', actor: 'user', filed: ['health'] });
  });
});

describe('在那一页说一句', () => {
  it('问为什么改：答的是存着的那句，不问模型要；不退、不改', async () => {
    const u = x.newUser();
    const { id } = auto(u, '和沈遥聊了评审的分寸');
    const prompt = x.model({ ops: [['m1', 'why', 'yes']] });
    expect(await hear(u, '怎么记了这条')).toMatchObject({ status: 200, kind: 'tell', tell: [{ change_id: `r.${id}`, text: `当时看到的是这句：「${QUOTE}」` }] });
    expect(prompt()).toMatch(/\[\{"a":"m1","day":"\d{4}-\d\d-\d\d","text":"记下：和沈遥聊了评审的分寸"\}\]/);
    expect(prompt()).not.toContain(QUOTE); // 当时那句不给它看
  });

  it('说退回去：撤得回的直接退，要删一条的先问', async () => {
    const u = x.newUser();
    await x.call(u, 'POST', '/v1/memory/episodes', { type: 'key_event', content_raw: '早上跑步' });
    const { id } = auto(u, '和沈遥聊了评审的分寸');
    const [recorded, filed] = await list(u);
    x.model({ ops: [['m2', 'back', 'yes']] });
    expect(await hear(u, '跑步那条别归到健康')).toMatchObject({ kind: 'ops', confirm: false, ops: [{ op: 'gedo.back', change_id: filed.id, title: filed.text }] });
    x.model({ ops: [['m1', 'back', '']] });
    const said = await hear(u, '沈遥那条别记');
    expect(said).toMatchObject({ kind: 'ops', confirm: true, ops: [{ op: 'gedo.back', change_id: recorded.id, deletes: true }] });
    expect(await apply(u, said.ops)).toMatchObject({ ok: true });
    expect(episodeById(u, id)).toBeNull();
  });

  it('退不了的说退不了；一句话又问又退，两样都给', async () => {
    const u = x.newUser();
    guardedProfileWrite(u, { core_identity: { north_star: '开店', traits: ['慢热'] } }, {});
    Mem.updateProfile(u, { core_identity: { north_star: '开书店' } }, { actor: 'user' });
    const at = (await list(u)).map((i) => i.field);
    const [star, trait] = ['core_identity.north_star', 'core_identity.traits'].map((f) => `m${at.indexOf(f) + 1}`);
    x.model({ ops: [[star, 'back', 'yes']] });
    expect(await hear(u, '愿景改回去')).toMatchObject({ kind: 'tell', tell: [{ text: '这一处后来又改过，退不回去了。' }] });
    x.model({ ops: [[star, 'why', 'yes'], [trait, 'back', 'yes']] });
    expect(await hear(u, '愿景为什么改，特质那处退回去')).toMatchObject({ kind: 'ops', ops: [{ op: 'gedo.back' }], tell: [{ text: '查不到当时看到了什么。' }] });
  });

  it('同一格被两晚动过、中间你自己又改过，两处都说要退：退近的那处，远的说退不了；交给 apply 整批做得成', async () => {
    const u = x.newUser();
    const night = (north_star) => guardedProfileWrite(u, { core_identity: { north_star, traits: ['慢热'] } }, {});
    night('开店');
    Mem.updateProfile(u, { core_identity: { north_star: '开书店' } }, { actor: 'user' });
    night('开店');
    const rows = await list(u);
    const [near, far] = rows.filter((i) => i.field === 'core_identity.north_star');
    const trait = rows.find((i) => i.field === 'core_identity.traits');
    expect([near, far, trait].map((i) => i.can_back)).toEqual([true, true, true]);
    x.model({ ops: [far, trait, near].map((i) => [`m${rows.indexOf(i) + 1}`, 'back', 'yes']) });
    const said = await hear(u, '愿景那两处、特质那处都不对，都退回去');
    expect(said).toMatchObject({ kind: 'ops', confirm: true, tell: [{ change_id: far.id, text: '这一处后来又改过，退不回去了。' }] });
    expect(said.ops.map((o) => o.change_id)).toEqual(rows.filter((i) => i !== far).map((i) => i.id));
    expect(await apply(u, said.ops)).toMatchObject({ status: 200, ok: true });
    expect(Mem.getProfile(u).core_identity).toMatchObject({ north_star: '开书店', traits: [] });
  });

  it('分不清是哪一处：问为什么的，像的几处都答；要退的摆出来让他点', async () => {
    const u = x.newUser();
    for (const t of ['早上跑步', '晚上跑步']) await x.call(u, 'POST', '/v1/memory/episodes', { type: 'key_event', content_raw: t });
    x.model({ kind: 'unclear', candidates: ['m1', 'm2'], ops: [['', 'why', 'yes']] });
    expect(await hear(u, '跑步那条怎么归的')).toMatchObject({ kind: 'tell', tell: [{ text: '里面写着「跑步」。' }, { text: '里面写着「跑步」。' }] });
    x.model({ kind: 'unclear', candidates: ['m1', 'm2'], ops: [['', 'back', 'yes']] });
    expect(await hear(u, '跑步那条退回去')).toMatchObject({ kind: 'candidates', candidates: [{ kind: 'change', op: { op: 'gedo.back' }, confirm: false }, { kind: 'change' }] });
  });

  it('标了不让 AI 提起的不给模型看', async () => {
    const u = x.newUser();
    const { id } = auto(u, '和沈遥聊了评审的分寸');
    auto(u, '周末去了趟苏州');
    Mem.setEpisodeFlag(u, id, { ai_excluded: true }, { actor: 'user' });
    const prompt = x.model({ kind: 'ask', ops: [] });
    expect(await hear(u, '这个月动了几处')).toMatchObject({ kind: 'ask' });
    expect(prompt()).toContain('苏州');
    expect(prompt()).not.toContain('沈遥');
  });
});
