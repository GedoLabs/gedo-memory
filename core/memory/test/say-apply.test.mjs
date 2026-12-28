// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「说一句就改」动手的那一半。
 * 每一种都看三件：改了；撤回去和没动过一样；后来又改过就不撤、也不盖掉后来那次。不碰模型。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Store } from '../src/lib/store.mjs';
import * as Mem from '../src/memory/memory-file.service.mjs';
import { guardedProfileWrite, listProfileSnapshots } from '../src/memory/profile-guard.mjs';
import { hiddenRawIndex } from '../src/memory/raw-hidden.mjs';
import { getKnowledgeTree } from '../src/memory/engines/cognition-tree.service.mjs';
import { sayBench } from './support/say-bench.mjs';

let x;
beforeAll(async () => { x = await sayBench('say-apply'); });
afterAll(() => x.done());

const newUser = () => x.newUser();
const call = (...a) => x.call(...a);
const add = (...a) => x.add(...a);
const say = (userId, ops) => call(userId, 'POST', '/v1/memory/command/apply', { ops: [ops].flat() });
/** 做一次，做成了才往下走。 */
async function did(userId, ops) {
  const r = await say(userId, ops);
  expect(r).toMatchObject({ status: 200, ok: true, failed: [] });
  expect(r.undo).toEqual([{ op: 'undo.token', token: expect.any(String) }]);
  return r;
}
const { episodeById } = Mem;
const without = ({ updated_at: _at, ...row }) => row;
const profile = (userId) => { const p = structuredClone(Mem.getProfile(userId)); p.semantic_memory.life ??= { periods: [], dismissed_drafts: [] }; p.semantic_memory.own_skills ??= []; return without(p); };
const card = (userId, id) => { const { updated_at: _at, ...c } = Store().getEntity(userId, id); return JSON.parse(JSON.stringify({ span: null, ...c })); };

describe('改一条记忆', () => {
  it('改正文：新的一版在用、旧的留得下；归哪一面、哪天、关于谁、是件什么事都带过去；撤了只剩原来那条', async () => {
    const u = newUser();
    const who = Store().upsertEntity(u, { entity_type: 'person', name: '沈遥' });
    const old = add(u, '周四和沈遥聊了评审的分寸。', { dimensions: ['career', 'social'], entityIds: [who.id], eventTime: { value: '2026-12-17', precision: 'day' }, annotations: { nature: 'event' } });
    const before = episodeById(u, old.id);
    const r = await did(u, { op: 'memory.edit', episode_id: old.id, set: { content_raw: '周五和沈遥聊了评审的分寸。', event_time: { value: '2026-12-18' } } });
    const { id, row } = r.done[0];
    expect(id).not.toBe(old.id);
    expect(row).toMatchObject({ content_raw: '周五和沈遥聊了评审的分寸。', nature: before.nature, dimensions: ['career', 'social'], entity_ids: [who.id], event_time: { value: '2026-12-18', precision: 'day' }, supersedes: [old.id] });
    expect(episodeById(u, old.id)).toMatchObject({ status: 'superseded', superseded_by: id, content_raw: before.content_raw });

    expect(await say(u, r.undo)).toMatchObject({ status: 200, ok: true, undo: null });
    expect(episodeById(u, id)).toBeNull();
    expect(without(episodeById(u, old.id))).toEqual(without(before));
    expect(Mem.listEpisodes(u, {}).map((e) => e.id)).toEqual([old.id]);
  });

  it('改正文又撤了：当初那句原话还翻得到，哪一晚读过它也还在；整条真删了才跟着没', async () => {
    const u = newUser();
    const ep = add(u, '周四和沈遥聊了评审的分寸。', { evidence: [{ kind: 'turn', conversation_id: 'c1', turn_id: 't1', excerpt: '周四和沈遥聊了评审的分寸' }] });
    guardedProfileWrite(u, { core_identity: { summary: '在学着做评审。' } }, { source: 'consolidation.semantic', read: [ep.id] });
    const left = () => [[...hiddenRawIndex(u).turns], listProfileSnapshots(u).map((s) => s.read)];
    expect(left()).toEqual([[], [[ep.id]]]);
    const back = async () => say(u, (await did(u, { op: 'memory.edit', episode_id: ep.id, set: { content_raw: '周五和沈遥聊了评审的分寸。' } })).undo);
    await back();
    expect(left()).toEqual([[], [[ep.id]]]);
    // 标着「不让 AI 提起」的时候改了又撤：原话照旧藏着，放开就回来
    for (const ai_excluded of [true, false]) {
      Mem.setEpisodeFlag(u, ep.id, { ai_excluded }, { actor: 'user' });
      if (ai_excluded) await back();
      expect(left()[0]).toEqual(ai_excluded ? ['c1|t1'] : []);
    }
    Mem.deleteEpisode(u, ep.id);
    expect(left()).toEqual([['c1|t1'], [[]]]);
  });

  it('只改哪天、归哪一面、关于谁、是件什么事：就地改；撤了连「推测的」这个标也还在', async () => {
    const u = newUser();
    const who = Store().upsertEntity(u, { entity_type: 'person', name: '妈妈' });
    const ep = add(u, '她的体检结果都正常。', { dimensions: ['growth'], eventTime: { value: '2026-12', precision: 'month', guessed: true } });
    const before = episodeById(u, ep.id);
    expect(before.event_time.guessed).toBe(true);
    const r = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { event_time: { value: '2026-12-17' }, dimensions: ['health', 'family'], entity_ids: [who.id], nature: 'event' } });
    expect(r.done[0]).toMatchObject({ id: ep.id, row: { type: 'key_event', nature: 'event', dimensions: ['health', 'family'], entity_ids: [who.id], event_time: { value: '2026-12-17', precision: 'day' } } });
    expect(r.done[0].row.event_time.guessed).toBeUndefined();
    await say(u, r.undo);
    expect(without(episodeById(u, ep.id))).toEqual(without(before));
  });

  it('标进「一生」、计划做了没做，也能撤', async () => {
    const u = newUser();
    const ep = add(u, '搬到无锡。', { annotations: { nature: 'plan' }, lifeEvent: { kind: 'journey', level: 'minor', place: { name: '无锡' } } });
    const before = episodeById(u, ep.id);
    const r = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { life_event: { kind: 'relocation', level: 'major' }, plan_outcome: 'done' } });
    // 地点是整理时算出来的，标节点不冲掉它
    expect(r.done[0].row).toMatchObject({ life_event: { kind: 'relocation', level: 'major', provenance: 'user', place: { name: '无锡' } }, plan_outcome: 'done' });
    await say(u, r.undo);
    expect(without(episodeById(u, ep.id))).toEqual(without(before));
  });

  it('标签、节点「之后有什么不一样」：点着改也走这一条；机器打的那种标签还在，撤得回来', async () => {
    const u = newUser();
    const ep = add(u, '搬到无锡。', { tags: ['搬家', 'slot:home'], lifeEvent: { kind: 'relocation', level: 'major', transition: { from: '上海', to: '无锡' }, place: { name: '无锡' } } });
    const before = episodeById(u, ep.id);
    const r = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { tags: ['新生活 ', '新生活', '无锡'], life_event: { kind: 'relocation', level: 'major', transition: { to: '离家近了' } } } });
    expect(r.done[0].row).toMatchObject({ tags: expect.arrayContaining(['新生活', '无锡', 'slot:home']), life_event: { transition: { from: null, to: '离家近了' }, place: { name: '无锡' } } });
    expect(r.done[0].row.tags).toHaveLength(3);
    // 换一类，那句话还在；给 null 才是清掉
    const next = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { life_event: { kind: 'family', level: 'major' } } });
    expect(next.done[0].row.life_event).toMatchObject({ kind: 'family', transition: { to: '离家近了' } });
    const none = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { life_event: { kind: 'family', level: 'major', transition: null } } });
    expect(none.done[0].row.life_event).toMatchObject({ kind: 'family', transition: null, place: { name: '无锡' } });
    for (const one of [none, next]) await say(u, one.undo);
    await say(u, r.undo);
    expect(without(episodeById(u, ep.id))).toEqual(without(before));
    for (const tags of [['字'.repeat(41)], Array.from({ length: 21 }, (_, i) => `标签${i}`), ['  '], '搬家']) expect(await say(u, { op: 'memory.edit', episode_id: ep.id, set: { tags } })).toMatchObject({ status: 400, error: 'invalid_op' });
  });

  it('分量给 0 到 1；日子写到了日、说只到月的，就只留到月', async () => {
    const u = newUser();
    const ep = add(u, '开始学木工。');
    const before = episodeById(u, ep.id);
    const edit = (set) => ({ op: 'memory.edit', episode_id: ep.id, set });
    const r = await did(u, edit({ impact_score: 0, event_time: { value: '2026-05-01', precision: 'month' } }));
    expect(r.done[0].row).toMatchObject({ impact_score: 0, event_time: { value: '2026-05', precision: 'month' } });
    expect((await did(u, edit({ event_time: { value: '2024-05-01', precision: 'year' } }))).done[0].row.event_time).toMatchObject({ value: '2024', precision: 'year' });
    expect((await did(u, edit({ event_time: { value: '2024-05-01', precision: 'day' } }))).done[0].row.event_time).toMatchObject({ value: '2024-05-01', precision: 'day' });
    await say(u, edit({ event_time: { value: '2026-05' } }));
    await say(u, r.undo);
    expect(without(episodeById(u, ep.id))).toEqual(without(before));
    for (const impact_score of [1.1, -0.1, '0.5', null]) expect(await say(u, edit({ impact_score }))).toMatchObject({ status: 400, error: 'invalid_op' });
  });

  it('不给外面的 AI 看：智伴照样能用；打开的时候旧的几版一起打开，撤了一起关回去', async () => {
    const u = newUser();
    const ep = add(u, '妈妈的体检有一项偏高。', { annotations: { nature: 'event' } });
    const open = episodeById(u, ep.id);
    const shut = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { outside_ai_excluded: true } });
    expect(shut.done[0]).toMatchObject({ id: ep.id, row: { outside_ai_excluded: true, ai_excluded: false } });
    expect(Mem.listEpisodes(u, {}).map((e) => e.id)).toEqual([ep.id]);
    await say(u, shut.undo);
    expect(without(episodeById(u, ep.id))).toEqual(without(open));

    // 关着的时候改过一次字：两版都关着
    await did(u, { op: 'memory.edit', episode_id: ep.id, set: { outside_ai_excluded: true } });
    const { id } = (await did(u, { op: 'memory.edit', episode_id: ep.id, set: { content_raw: '妈妈的体检有两项偏高。' } })).done[0];
    const both = () => [ep.id, id].map((x) => without(episodeById(u, x)));
    const before = both();
    expect(before.map((e) => e.outside_ai_excluded)).toEqual([true, true]);
    const again = await did(u, { op: 'memory.edit', episode_id: id, set: { outside_ai_excluded: false } });
    expect(both().map((e) => e.outside_ai_excluded)).toEqual([undefined, undefined]);
    expect(await say(u, again.undo)).toMatchObject({ status: 200, ok: true });
    expect(both()).toEqual(before);

    // 中间在页面上又点过那颗开关：不撤
    const last = await did(u, { op: 'memory.edit', episode_id: id, set: { outside_ai_excluded: false } });
    await call(u, 'PATCH', '/v1/me/episodes/:id', { outside_ai_excluded: true }, { id });
    expect(await say(u, last.undo)).toMatchObject({ status: 409, error: 'changed' });
    // 记新的一条时就关着，也一样
    const fresh = await did(u, { op: 'memory.add', set: { content_raw: '爸爸的体检都正常。', outside_ai_excluded: true } });
    expect(fresh.done[0].row.outside_ai_excluded).toBe(true);
    await call(u, 'PATCH', '/v1/me/episodes/:id', { outside_ai_excluded: false }, { id: fresh.done[0].id });
    expect(await say(u, fresh.undo)).toMatchObject({ status: 409, error: 'changed' });
  });

  it('不给外面的 AI 看，连着改了字：撤了只剩原来那条，还是开着的', async () => {
    const u = newUser();
    const ep = add(u, '妈妈的体检有一项偏高。');
    const before = episodeById(u, ep.id);
    const r = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { content_raw: '妈妈的体检有两项偏高。', outside_ai_excluded: true } });
    expect(r.done[0].row.outside_ai_excluded).toBe(true);
    await say(u, r.undo);
    expect(Mem.listEpisodes(u, { includeSuperseded: true })).toHaveLength(1);
    expect(without(episodeById(u, ep.id))).toEqual(without(before));
  });

  it('不给外面的 AI 看，撤之前夜里整理过一遍：照样撤得回来，画像也补得上', async () => {
    const u = newUser();
    const [shut, open] = [add(u, '妈妈的体检有一项偏高。'), add(u, '爸爸的体检都正常。')];
    // 关着的那一晚：记成「画像没写它」。撤了＝重新打开，下一晚要补上
    const off = await did(u, { op: 'memory.edit', episode_id: shut.id, set: { outside_ai_excluded: true } });
    Mem.markEpisodesConsolidated(u, [shut.id, open.id], { keptOut: [shut.id] });
    expect(await say(u, off.undo)).toMatchObject({ status: 200, ok: true });
    expect(episodeById(u, shut.id)).toMatchObject({ consolidated: false });
    expect(Mem.getUnconsolidatedEpisodes(u).map((e) => e.id)).toEqual([shut.id]);

    // 反过来：打开的那一晚写进了画像。撤了＝关回去，画像里已经有它，不能还记着「没写过」
    await did(u, { op: 'memory.edit', episode_id: shut.id, set: { outside_ai_excluded: true } });
    Mem.markEpisodesConsolidated(u, [shut.id], { keptOut: [shut.id] });
    const on = await did(u, { op: 'memory.edit', episode_id: shut.id, set: { outside_ai_excluded: false } });
    Mem.markEpisodesConsolidated(u, [shut.id]);
    expect(await say(u, on.undo)).toMatchObject({ status: 200, ok: true });
    expect(episodeById(u, shut.id)).toMatchObject({ outside_ai_excluded: true, consolidated: true });
    expect(episodeById(u, shut.id).not_in_profile).toBeUndefined();
  });

  it('记成新的一条：原话照写，挂上那张卡，写了是哪天、是件什么事的照写；撤了就没有这条', async () => {
    const u = newUser();
    const who = Store().upsertEntity(u, { entity_type: 'person', name: '江屿' });
    const r = await did(u, { op: 'memory.add', set: { content_raw: '2023 年 5 月和他去爬过一次山。', entity_ids: [who.id] } });
    expect(r.done).toMatchObject([{ index: 0, op: 'memory.add', id: r.done[0].row.id, row: { content_raw: '2023 年 5 月和他去爬过一次山。', type: 'important_info', entity_ids: [who.id], provenance: { kind: 'user_stated' }, event_time: { value: '2023-05' } } }]);
    const more = await did(u, { op: 'memory.add', set: { content_raw: '想学木工。', nature: 'plan', dimensions: ['hobby'], event_time: { value: '2027' } } });
    expect(more.done[0].row).toMatchObject({ type: 'date_reminder', nature: 'plan', dimensions: ['hobby'], event_time: { value: '2027' } });
    for (const one of [r, more]) await say(u, one.undo);
    expect(Mem.listEpisodes(u, { includeSuperseded: true })).toEqual([]);
    for (const set of [undefined, {}, { nature: 'plan' }, { content_raw: ' ' }, { content_raw: '好', entity_ids: ['nope'] }]) expect(await say(u, { op: 'memory.add', set })).toMatchObject({ status: 400, error: 'invalid_op' });
  });

  it('后来又改过：不撤，后来那次还在', async () => {
    const u = newUser();
    const ep = add(u, '喜欢喝拿铁。');
    const r = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { content_raw: '喜欢喝美式。' } });
    await did(u, { op: 'memory.edit', episode_id: r.done[0].id, set: { dimensions: ['hobby'] } });
    expect(await say(u, r.undo)).toMatchObject({ status: 409, error: 'changed', index: 0 });
    expect(episodeById(u, r.done[0].id)).toMatchObject({ content_raw: '喜欢喝美式。', dimensions: ['hobby'] });
  });

  it('后来改过字、或者整条忘掉了：前面那次撤不动，不能说撤了其实动的是收起来的旧版本', async () => {
    const u = newUser();
    const ep = add(u, '打算去看展。', { annotations: { nature: 'plan' }, eventTime: { value: '2026-12-01', precision: 'day' } });
    const when = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { event_time: { value: '2026-12-05' } } });
    const words = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { content_raw: '打算去看两个展。' } });
    const old = episodeById(u, ep.id);
    expect(await say(u, when.undo)).toMatchObject({ status: 409, error: 'changed' });
    expect(episodeById(u, ep.id)).toEqual(old);
    // 先撤改字，再撤日子，照样一步一步退得回去
    for (const undo of [words.undo, when.undo]) expect(await say(u, undo)).toMatchObject({ status: 200, ok: true });
    expect(episodeById(u, ep.id)).toMatchObject({ content_raw: '打算去看展。', event_time: { value: '2026-12-01' }, superseded_by: null });

    // 早先记下的，那一行上没有「被哪条取代」这一格
    Mem.setEpisodeFlag(u, ep.id, { put_back: { superseded_by: undefined } }, { actor: 'user' });
    await did(u, { op: 'memory.edit', episode_id: ep.id, set: { plan_outcome: 'done' } });
    const cleared = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { plan_outcome: null } });
    Mem.deleteEpisode(u, ep.id);
    expect(await say(u, cleared.undo)).toMatchObject({ status: 409, error: 'changed' });
  });

  it('不是他的、已经不是现在那一版、平行人生里的：不动', async () => {
    const [u, other] = [newUser(), newUser()];
    const ep = add(u, '家在滨江。');
    const edit = (id) => ({ op: 'memory.edit', episode_id: id, set: { content_raw: '家在西湖。' } });
    expect(await say(other, edit(ep.id))).toMatchObject({ status: 404, error: 'not_found' });
    await did(u, edit(ep.id));
    expect(await say(u, edit(ep.id))).toMatchObject({ status: 409, error: 'changed' });
    const sim = add(u, '那一次留在了北京。', { tags: ['parallel_life'] });
    expect(await say(u, edit(sim.id))).toMatchObject({ status: 409, error: 'not_editable' });
  });
});

describe('还没点头的', () => {
  const pending = (u, content, extra = {}) => Store().createCapture(u, { kind: 'memory', payload: { content, type: 'personal_trait', ...extra }, source: 'import', confidence: 0.9 });

  it('改的是单子上那一条，还在等你点头；撤了是原话', async () => {
    const u = newUser();
    const c = pending(u, '不吃香菜。');
    const before = structuredClone(Store().getCapture(u, c.id).payload);
    const r = await did(u, { op: 'capture.edit', capture_id: c.id, set: { content: '香菜现在能吃了。', nature: 'state' } });
    // 回来的一条和单子上取回来的一个样，不用重取
    expect(r.done[0].row).toMatchObject({ id: c.id, status: 'pending', content: '香菜现在能吃了。', type: 'important_info' });
    expect((await call(u, 'GET', '/v1/memory/inbox')).items.map((i) => i.candidate)).toEqual([r.done[0].row]);
    expect(Store().getCapture(u, c.id).payload).toEqual({ ...before, content: '香菜现在能吃了。', type: 'important_info', nature: 'state' });
    expect(Mem.listEpisodes(u, {})).toHaveLength(0);
    await say(u, r.undo);
    expect(Store().getCapture(u, c.id).payload).toEqual(before);
  });

  it('不要的那条，撤了回到单子上；点过头的、别的种类不在这儿改', async () => {
    const u = newUser();
    const c = pending(u, '每周打一次羽毛球。');
    const r = await did(u, { op: 'capture.drop', capture_id: c.id });
    expect(Store().getCapture(u, c.id).status).toBe('rejected');
    expect(await say(u, { op: 'capture.edit', capture_id: c.id, set: { content: '每周打两次。' } })).toMatchObject({ status: 409, error: 'changed' });
    await say(u, r.undo);
    expect(Store().getCapture(u, c.id)).toMatchObject({ status: 'pending', payload: { content: '每周打一次羽毛球。' } });
    // 一次又改又不要：一份凭据全撤回去
    const both = await did(u, [{ op: 'capture.edit', capture_id: c.id, set: { content: '每周打两次。' } }, { op: 'capture.drop', capture_id: c.id }]);
    await say(u, both.undo);
    expect(Store().getCapture(u, c.id)).toMatchObject({ status: 'pending', payload: { content: '每周打一次羽毛球。' } });
    // 改过以后点了头：记忆已经照改过的写下了，单子上那次改动不再撤，也不说撤成了
    const edited = await did(u, { op: 'capture.edit', capture_id: c.id, set: { content: '每周打两次。' } });
    await call(u, 'POST', '/v1/me/captures/:id/decide', { decision: 'approve' }, { id: c.id });
    expect(await say(u, edited.undo)).toMatchObject({ status: 409, error: 'changed' });
    expect(Store().getCapture(u, c.id)).toMatchObject({ status: 'confirmed', payload: { content: '每周打两次。' } });
    const fact = Store().createCapture(u, { kind: 'entity_fact', payload: { entity_name: '妈妈', k: 'birthday', v: '3 月 5 日' }, source: 'import', confidence: 0.9 });
    expect(await say(u, { op: 'capture.edit', capture_id: fact.id, set: { content: '3 月 6 日' } })).toMatchObject({ status: 409, error: 'not_editable' });
  });
});

describe('画像里的几样', () => {
  it('一次填好几样基础事实，一次撤掉；原来的来源和确认时间也放回去', async () => {
    const u = newUser();
    Mem.updateProfile(u, { core_identity: { location: '杭州', basics: { hometown: '成都' } } }, { basicsGrade: 'bulk_accepted' });
    const before = profile(u);
    const r = await did(u, [
      { op: 'basics.set', field: 'location', value: '无锡' },
      { op: 'basics.set', field: 'profession', value: '产品设计' },
      { op: 'basics.set', field: 'hometown', value: '绵阳' },
      { op: 'basics.set', field: 'birth', value: '1996-03' },
    ]);
    expect(r.done.at(-1).row).toMatchObject({ location: '无锡', profession: '产品设计', basics: { hometown: { name: '绵阳' }, birth: { value: '1996-03', precision: 'month' }, source: { hometown: 'self_written' } } });
    await say(u, r.undo);
    expect(profile(u)).toEqual(before);
  });

  it('一样一样填，头一回也一样：填了第二样，照样能只撤第一样；都撤了和没填过一样', async () => {
    const u = newUser();
    const before = structuredClone(Mem.getProfile(u));
    const [hometown, gender] = [await did(u, { op: 'basics.set', field: 'hometown', value: '绵阳' }), await did(u, { op: 'basics.set', field: 'gender', value: 'female' })];
    await say(u, hometown.undo);
    expect(Mem.getProfile(u).core_identity.basics).toEqual({ gender: 'female', source: { gender: 'self_written' }, confirmed_at: { gender: expect.any(String) }, updated_at: expect.any(String) });
    await say(u, gender.undo);
    expect(Mem.getProfile(u).core_identity).toEqual(before.core_identity);
  });

  it('清掉一格；写得不对整批不做', async () => {
    const u = newUser();
    Mem.updateProfile(u, { core_identity: { location: '杭州' } });
    const r = await did(u, { op: 'basics.set', field: 'location', value: null });
    expect(Mem.getProfile(u).core_identity.location).toBeNull();
    await say(u, r.undo);
    expect(Mem.getProfile(u).core_identity.location).toBe('杭州');
    expect(await say(u, [{ op: 'basics.set', field: 'location', value: '上海' }, { op: 'basics.set', field: 'birth', value: '九六年' }])).toMatchObject({ status: 400, error: 'bad_birth', index: 1 });
    expect(Mem.getProfile(u).core_identity.location).toBe('杭州');
  });

  it('现居、现在在做：有一段日子还开着，页面上读的就是它，没说从什么时候不收；说了写成一段日子', async () => {
    const u = newUser();
    const set = (field, value, since) => ({ op: 'basics.set', field, value, ...(since ? { since } : {}) });
    const periods = () => Mem.listPeriods(u).periods.map((p) => [p.kind, p.label, p.start.value, p.end?.value ?? null, p.place?.name ?? null]);
    // 没有哪一段开着：写那一格；说得出从什么时候，直接写成一段
    expect((await did(u, set('profession', '产品设计'))).done[0]).toMatchObject({ op: 'basics.set', id: 'profession', row: { profession: '产品设计', location: null } });
    await did(u, set('location', '上海', '2019'));
    expect(periods()).toEqual([['residence', '上海', '2019', null, '上海']]);
    expect(Mem.getProfile(u).core_identity.location ?? null).toBeNull();
    expect(await say(u, set('location', '无锡'))).toMatchObject({ status: 409, error: 'since_needed', index: 0 });
    expect(await say(u, set('location', null))).toMatchObject({ status: 409, error: 'since_needed' });
    const before = profile(u);
    const r = await did(u, set('location', '无锡', '2026-09'));
    expect(r.done[0].row).toMatchObject({ location: '无锡', profession: '产品设计' });
    expect(periods()).toEqual([['residence', '上海', '2019', '2026', '上海'], ['residence', '无锡', '2026-09', null, '无锡']]);
    await say(u, r.undo);
    expect(profile(u)).toEqual(before);
    // 说的就是现在这一段：改从什么时候，不另加；说不在那儿了，那一段到那时为止
    await did(u, set('location', '上海', '2017'));
    expect(periods()).toEqual([['residence', '上海', '2017', null, '上海']]);
    expect((await did(u, set('location', null, '2026-11'))).done[0].row).toMatchObject({ location: null });
    expect(periods()).toEqual([['residence', '上海', '2017', '2026-11', '上海']]);
    // 正开着的是一段上班：说现在在做别的，加的是一段阶段，那一段上班还在
    await did(u, { op: 'period.put', set: { kind: 'work', label: '青石工作室', start: '2021' } });
    expect(await say(u, set('profession', '自己接单'))).toMatchObject({ status: 409, error: 'since_needed' });
    expect((await did(u, set('profession', '自己接单', '2026'))).done[0].row).toMatchObject({ profession: '自己接单' });
    expect(periods().filter(([, , , end]) => !end)).toEqual([['work', '青石工作室', '2021', null, null], ['stage', '自己接单', '2026', null, null]]);
    expect(await say(u, set('location', '无锡', '九月'))).toMatchObject({ status: 400, error: expect.stringMatching(/^bad_/) });
    // 清空、又没有哪一段开着：就是清掉那一格
    const v = newUser();
    Mem.updateProfile(v, { core_identity: { location: '杭州' } });
    await did(v, set('location', null, '2026-09'));
    expect(Mem.getProfile(v).core_identity.location).toBeNull();
  });

  it('家里有谁、兄弟姐妹：没写连着哪张卡的，照名字带回来；写了 null 的才是断开；抄一遍原样不算改', async () => {
    const u = newUser();
    const [girl, cat] = ['小满', '阿橘'].map((name) => Store().upsertEntity(u, { entity_type: 'person', name }));
    const family = [{ name: '小满', relation: '女儿', entity_id: girl.id }, { name: '小满', relation: '外甥' }];
    Mem.updateProfile(u, { core_identity: { basics: { family } } });
    const now = () => Mem.getProfile(u).core_identity.basics.family;
    const set = (value) => ({ op: 'basics.set', field: 'family', value });
    const r = await did(u, set([{ name: ' 小满 ' }, '小满', { name: '阿橘', relation: '猫', entity_id: cat.id }]));
    expect(now()).toEqual([...family, { name: '阿橘', relation: '猫', entity_id: cat.id }]);
    await say(u, r.undo);
    expect(now()).toEqual(family);
    await did(u, set([{ name: '小满', relation: '大女儿' }]));
    expect(now()).toEqual([{ name: '小满', relation: '大女儿', entity_id: girl.id }]);
    await did(u, set([{ name: '小满', relation: '', entity_id: null }]));
    expect(now()).toEqual([{ name: '小满' }]);
    await did(u, set(null));
    expect(now()).toEqual([]);
    expect(await say(u, set('小满'))).toMatchObject({ status: 400, error: 'invalid_op' });
  });

  it('加一项会的：认知树上当场有；夜里整理把那一面整列换掉也还在，说不算的不会再长出来', async () => {
    const u = newUser();
    Mem.updateProfile(u, { core_identity: { expertise: { skill_graph: [{ from: '画原型', to: '写需求' }] } }, semantic_memory: { dimensions: { career: { skills: ['写需求', '画原型'] } } } });
    const before = profile(u);
    const a = await did(u, { op: 'skill.set', label: '弹吉他', dimension: 'hobby' });
    const b = await did(u, { op: 'skill.set', label: '画原型', dimension: null });
    const leaves = async () => (await getKnowledgeTree(u)).nodes.filter((x) => x.kind === 'leaf').map((x) => [x.label, x.dim]).sort();
    expect(await leaves()).toEqual([['写需求', 'career'], ['弹吉他', 'hobby']].sort());
    guardedProfileWrite(u, { semantic_memory: { dimensions: { career: { skills: ['写需求', '画原型', '弹吉他'] }, hobby: { skills: [] } } } });
    expect(await leaves()).toEqual([['写需求', 'career'], ['弹吉他', 'hobby']].sort());
    await say(u, b.undo);
    await say(u, a.undo);
    expect(profile(u)).toEqual(before);
  });

  it('先加两项，照样能只撤前一项', async () => {
    const u = newUser();
    const a = await did(u, { op: 'skill.set', label: '蛙泳', dimension: 'health' });
    await did(u, { op: 'skill.set', label: '自由泳', dimension: 'health' });
    expect(await say(u, a.undo)).toMatchObject({ ok: true });
    expect(Mem.getProfile(u).semantic_memory.dimensions.health.skills).toEqual(['自由泳']);
  });
});

describe('时期', () => {
  const list = (u) => Mem.listPeriods(u).periods;

  it('加一段：前一段跟着收尾；撤了前一段也放回去', async () => {
    const u = newUser();
    Mem.savePeriod(u, { kind: 'residence', label: '杭州', start: '2018' });
    const before = profile(u);
    const r = await did(u, [
      { op: 'period.put', set: { kind: 'residence', label: '上海', start: '2021', end: '2023', place: '上海' } },
      { op: 'period.put', set: { kind: 'school', label: '工业设计', start: '2014', end: '2018' } },
    ]);
    expect(r.done[0].row).toMatchObject({ kind: 'residence', label: '上海', start: { value: '2021' }, end: { value: '2023' }, status: 'confirmed' });
    expect(list(u).find((p) => p.label === '杭州').end).toEqual({ value: '2021', precision: 'year' });
    await say(u, r.undo);
    expect(profile(u)).toEqual(before);
  });

  it('改一段、删一段都撤得回，排在原来的位置；删的是草稿也一样', async () => {
    const u = newUser();
    const [a] = ['杭州', '上海', '无锡'].map((label, i) => Mem.savePeriod(u, { kind: 'residence', label, start: `${2010 + i * 5}` }));
    add(u, '去了青石设计。', { lifeEvent: { kind: 'career', level: 'major', transition: { from: null, to: '青石设计' } }, eventTime: { value: '2019', precision: 'year' } });
    const before = profile(u);
    const edit = await did(u, { op: 'period.put', period_id: a.id, set: { start: '2011' } });
    expect(list(u).find((p) => p.id === a.id).start.value).toBe('2011');
    await say(u, edit.undo);
    const drop = await did(u, { op: 'period.drop', period_id: a.id });
    expect(list(u).some((p) => p.id === a.id)).toBe(false);
    await say(u, drop.undo);
    expect(profile(u)).toEqual(before);

    const draft = list(u).find((p) => p.status === 'draft');
    expect(draft.label).toBe('青石设计');
    const gone = await did(u, { op: 'period.drop', period_id: draft.id });
    expect(list(u).some((p) => p.id === draft.id)).toBe(false);
    await say(u, gone.undo);
    const keep = await did(u, { op: 'period.put', period_id: draft.id, set: { label: '青石设计，产品设计师' } });
    expect(keep.done[0].row).toMatchObject({ kind: 'work', label: '青石设计，产品设计师', start: { value: '2019' }, status: 'confirmed' });
    await say(u, keep.undo);
    expect(profile(u)).toEqual(before);
    expect(list(u).some((p) => p.id === draft.id)).toBe(true);
    // 草稿还没点过头，不算「正开着的那一段」：说现在在做什么，照旧写那一格
    expect((await did(u, { op: 'basics.set', field: 'profession', value: '产品设计' })).done[0].row).toMatchObject({ profession: '产品设计' });
  });

  it('一段日子分两回改的是两格：能只撤头一回', async () => {
    const u = newUser();
    const { id } = (await did(u, { op: 'period.put', set: { kind: 'work', label: '青石设计', start: '2019' } })).done[0];
    const label = await did(u, { op: 'period.put', period_id: id, set: { label: '青石' } });
    await did(u, { op: 'period.put', period_id: id, set: { end: '2022' } });
    await say(u, label.undo);
    expect(list(u)[0]).toMatchObject({ label: '青石设计', end: { value: '2022' } });
    expect((await say(u, { op: 'period.put', period_id: id, set: { label: '青石设计' } })).undo).toBeNull();   // 照原样写回去，没什么可撤
  });

  it('后来又改过那一段：不撤', async () => {
    const u = newUser();
    const r = await did(u, { op: 'period.put', set: { kind: 'work', label: '青石设计', start: '2019' } });
    await did(u, { op: 'period.put', period_id: r.done[0].id, set: { end: '2022' } });
    expect(await say(u, r.undo)).toMatchObject({ status: 409, error: 'changed' });
    expect(list(u)[0].end.value).toBe('2022');
    expect(await say(u, { op: 'period.put', set: { kind: 'work', label: '青石设计', start: '九几年' } })).toMatchObject({ status: 400, error: 'bad_period_time' });
  });
});

describe('图鉴上的一样', () => {
  it('改几样、清一样，别的不动；撤了是原来那张', async () => {
    const u = newUser();
    const c = Store().upsertEntity(u, { entity_type: 'person', name: '沈遥', relation: '同事', aliases: ['小沈'], facts: [{ k: 'personality', v: '爽快' }, { k: 'likes', v: '手冲' }], note: '在青石认识的' });
    const before = card(u, c.id);
    const r = await did(u, { op: 'entity.edit', entity_id: c.id, set: { relation: '朋友', facts: { how_we_met: '2023 年在青石', likes: null }, span: { to: '2025', end: 'lost_touch' } } });
    expect(r.done[0].row).toMatchObject({ name: '沈遥', relation: '朋友', aliases: ['小沈'], note: '在青石认识的', facts: [{ k: 'personality', v: '爽快' }, { k: 'how_we_met', v: '2023 年在青石' }], span: { to: '2025', end: 'lost_touch' }, interaction_count: 0 });
    await say(u, r.undo);
    expect(card(u, c.id)).toEqual(before);
  });

  it('分身叫他什么、关系怎么变过、换个类别：撤了连换类别时清掉的那几格也回来', async () => {
    const u = newUser();
    const c = Store().upsertEntity(u, { entity_type: 'person', name: '沈遥', relation: '同事', span: { from: '2023' } });
    const edit = (set) => ({ op: 'entity.edit', entity_id: c.id, set });
    await did(u, edit({ persona_nickname: '阿遥', relations: [{ relation: '同事', from: '2023', to: '2025' }, { relation: '合伙人', from: '2025' }] }));
    const before = card(u, c.id);
    expect(before).toMatchObject({ persona_nickname: '阿遥', relations: [{ relation: '同事', from: '2023', to: '2025' }, { relation: '合伙人', from: '2025', to: null }] });
    const r = await did(u, edit({ entity_type: 'pet' }));
    expect(card(u, c.id)).toMatchObject({ entity_type: 'pet', span: null, relations: null });
    await say(u, r.undo);
    expect(card(u, c.id)).toEqual(before);
    await did(u, edit({ persona_nickname: null, relations: null }));
    expect(card(u, c.id)).toMatchObject({ persona_nickname: null, relations: null });
    for (const set of [{ entity_type: 'robot' }, { persona_nickname: '字'.repeat(31) }, { relations: [{ relation: '同事' }] }, { relations: [{ relation: '同事', from: '2023' }, { relation: '合伙人' }] }, { relations: '同事' }, { entity_type: 'pet', span: { from: '2020' } }, { entity_type: 'org', relations: [{ relation: '同事', from: '2023' }] }]) expect(await say(u, edit(set)), JSON.stringify(set)).toMatchObject({ status: 400, error: 'invalid_op' });
    // 新加的不一定是人
    const cup = await did(u, { op: 'entity.edit', set: { name: '保温杯', entity_type: 'object' } });
    expect(cup.done[0].row).toMatchObject({ entity_type: 'object', name: '保温杯' });
  });

  it('表情、哪几面、标签、多信任：也走这一条，撤得回去', async () => {
    const u = newUser();
    const c = Store().upsertEntity(u, { entity_type: 'person', name: '沈遥', emoji: '🙂', tags: ['同事'] });
    const before = card(u, c.id);
    const edit = (set) => ({ op: 'entity.edit', entity_id: c.id, set });
    const r = await did(u, edit({ emoji: null, dimensions: ['career', 'social', 'hobby', 'growth'], tags: [], trust: 'high' }));
    expect(card(u, c.id)).toMatchObject({ emoji: '', dimensions: ['career', 'social', 'hobby', 'growth'], tags: [], trust: 'high' });
    await say(u, r.undo);
    expect(card(u, c.id)).toEqual(before);
    for (const set of [{ trust: 'max' }, { dimensions: ['work'] }, { emoji: '字'.repeat(17) }]) expect(await say(u, edit(set)), JSON.stringify(set)).toMatchObject({ status: 400, error: 'invalid_op' });
  });

  it('只动说到的那几样：原来同名的两条，没说到就都留着；说到的那样留一条', async () => {
    const u = newUser();
    const facts = [{ k: 'likes', v: '手冲' }, { k: '电话', v: '1' }, { k: '电话', v: '2' }, { k: 'likes', v: '爬山' }];
    const c = Store().upsertEntity(u, { entity_type: 'person', name: '沈遥', facts });
    const now = () => Store().getEntity(u, c.id).facts.map((f) => `${f.k}:${f.v}`);
    const edit = (said) => did(u, { op: 'entity.edit', entity_id: c.id, set: { facts: said } });
    const r = await edit({ birthday: '3 月 5 日' });
    expect(now()).toEqual(['likes:手冲', '电话:1', '电话:2', 'likes:爬山', 'birthday:3 月 5 日']);
    await edit({ likes: '手冲、爬山' });
    expect(now()).toEqual(['likes:手冲、爬山', '电话:1', '电话:2', 'birthday:3 月 5 日']);
    await edit({ 电话: null, birthday: '3 月 6 日' });
    expect(now()).toEqual(['likes:手冲、爬山', 'birthday:3 月 6 日']);
    expect(await say(u, r.undo)).toMatchObject({ status: 409, error: 'changed' });
  });

  it('几样事实分几回改，各撤各的：后改的还在；去掉的那样回到原来的位置，同名的两条都回来', async () => {
    const u = newUser();
    const facts = [{ k: 'likes', v: '手冲' }, { k: '电话', v: '1' }, { k: 'personality', v: '爽快' }, { k: '电话', v: '2' }];
    const c = Store().upsertEntity(u, { entity_type: 'person', name: '沈遥', facts });
    const before = card(u, c.id);
    const now = () => Store().getEntity(u, c.id).facts.map((f) => `${f.k}:${f.v}`);
    const edit = (said) => did(u, { op: 'entity.edit', entity_id: c.id, set: { facts: said } });
    const [birthday, phone, nature] = [await edit({ birthday: '3 月 5 日' }), await edit({ 电话: null }), await edit({ personality: '话不多' })];
    expect(now()).toEqual(['likes:手冲', 'personality:话不多', 'birthday:3 月 5 日']);
    expect(await say(u, birthday.undo)).toMatchObject({ status: 200, ok: true });
    expect(now()).toEqual(['likes:手冲', 'personality:话不多']);
    expect(await say(u, phone.undo)).toMatchObject({ status: 200, ok: true });
    expect(now()).toEqual(['likes:手冲', '电话:1', 'personality:话不多', '电话:2']);
    await say(u, nature.undo);
    expect(card(u, c.id)).toEqual(before);
  });

  it('写成页面上的名字也认：落在现成的那一格上，不另起一格；原来写成名字的收成同一格', async () => {
    const u = newUser();
    const add = async (type, facts) => (await did(u, { op: 'entity.edit', set: { name: `${type}一张`, entity_type: type, facts } })).done[0].row.facts;
    expect(await add('person', { 生日: '1 月 26 日', 怎么认识的: '大学同学', 'How we met': '在杭州', 性格: '话不多', 血型: 'O' })).toEqual([
      { k: 'birthday', v: '1 月 26 日' }, { k: 'how_we_met', v: '在杭州' }, { k: 'personality', v: '话不多' }, { k: '血型', v: 'O' }]);
    expect(await add('pet', { 誕生日: '3 月', Breed: '柯基', 喜好: '晒太阳' })).toEqual([{ k: 'birthday', v: '3 月' }, { k: 'breed', v: '柯基' }, { k: '喜好', v: '晒太阳' }]);
    // 同一个名字，在地方和活动上是两格
    expect([await add('place', { 時期: '2021' }), await add('event', { 時期: '2021' })]).toEqual([[{ k: 'period', v: '2021' }], [{ k: 'when', v: '2021' }]]);

    const c = Store().upsertEntity(u, { entity_type: 'person', name: '沈遥', facts: [{ k: '生日', v: '3 月 5 日' }, { k: 'likes', v: '手冲' }] });
    const r = await did(u, { op: 'entity.edit', entity_id: c.id, set: { facts: { birthday: '3 月 6 日' } } });
    expect(Store().getEntity(u, c.id).facts).toEqual([{ k: 'birthday', v: '3 月 6 日' }, { k: 'likes', v: '手冲' }]);
    await say(u, r.undo);
    expect(Store().getEntity(u, c.id).facts).toEqual([{ k: '生日', v: '3 月 5 日' }, { k: 'likes', v: '手冲' }]);
    await did(u, { op: 'entity.edit', entity_id: c.id, set: { facts: { 生日: null } } });
    expect(Store().getEntity(u, c.id).facts).toEqual([{ k: 'likes', v: '手冲' }]);
  });

  it('撤掉新加的卡：和页面上删一张一样，叫世界把用到它的地方打码', async () => {
    const u = newUser();
    const [a, b] = [await did(u, { op: 'entity.edit', set: { name: '周遥' } }), await did(u, { op: 'entity.edit', set: { name: '老马' } })];
    const told = () => x.worlds.filter((w) => w[1] === u);
    await say(u, a.undo);
    await vi.waitFor(() => expect(told()).toEqual([['worlds.redactSources', u, [{ kind: 'entity', id: a.done[0].id }]]]));
    // 撤之前已经在别处删掉了：撤不了，也不再叫一次
    Store().deleteEntity(u, b.done[0].id);
    expect(await say(u, b.undo)).toMatchObject({ status: 409 });
    expect(told()).toHaveLength(1);
  });

  it('还没有卡的人，加一张；撤了就没有这张', async () => {
    const [u, other] = [newUser(), newUser()];
    const r = await did(u, { op: 'entity.edit', set: { name: '周遥', relation: '同学', facts: { birthday: '3 月 5 日' } } });
    expect(r.done[0].row).toMatchObject({ entity_type: 'person', name: '周遥', relation: '同学' });
    expect(await say(other, { op: 'entity.edit', entity_id: r.done[0].id, set: { relation: '邻居' } })).toMatchObject({ status: 404 });
    // 系统自己记的（卡面小结写好了、见过一回）不算改过
    Store().setEntityAiSummary(u, r.done[0].id, '同学。', { at: '2026-12-25' });
    Store().touchEntity(u, r.done[0].id);
    await say(u, r.undo);
    expect(Store().listEntities(u)).toHaveLength(0);
  });

  it('新加的卡，接着又改过：不撤，后来那次还在；改回原样就撤得了', async () => {
    const u = newUser();
    const r = await did(u, { op: 'entity.edit', set: { name: '周遥' } });
    const note = (said) => did(u, { op: 'entity.edit', entity_id: r.done[0].id, set: { note: said } });
    await note('不吃香菜');
    expect(await say(u, r.undo)).toMatchObject({ status: 409, error: 'changed' });
    expect(Store().getEntity(u, r.done[0].id).note).toBe('不吃香菜');
    await note(null);
    expect(await say(u, r.undo)).toMatchObject({ status: 200, ok: true });
    expect(Store().listEntities(u)).toHaveLength(0);
  });
});

describe('一批和凭据', () => {
  it('有一条不对，前面的也不做', async () => {
    const u = newUser();
    const ep = add(u, '住在滨江。');
    const r = await say(u, [{ op: 'memory.edit', episode_id: ep.id, set: { dimensions: ['family'] } }, { op: 'memory.edit', episode_id: ep.id, set: { mood: 'good' } }]);
    expect(r).toMatchObject({ status: 400, error: 'invalid_op', index: 1 });
    expect(episodeById(u, ep.id).dimensions).not.toContain('family');
    for (const bad of [{}, { op: 'toString' }, { op: 'memory.edit', episode_id: ep.id, set: {} }, { op: 'memory.edit', episode_id: ep.id, set: { event_time: { value: '2026-02-30' } } }]) expect(await say(u, bad)).toMatchObject({ status: 400, error: 'invalid_op', index: 0 });
    expect(await say(u, [])).toMatchObject({ status: 400, error: 'invalid_input' });
  });

  it('写坏了的一格回 400，不当成清掉', async () => {
    const u = newUser();
    const jy = Store().upsertEntity(u, { entity_type: 'person', name: '江屿', facts: [{ k: 'birthday', v: '1 月 26 日' }], span: { from: '2019', to: '2023', end: 'lost_touch' }, relations: [{ relation: '同学', from: '2014', to: '2018' }] });
    const ep = add(u, '搬到无锡。', { eventTime: { value: '2026-09-01', precision: 'day' }, lifeEvent: { kind: 'relocation', level: 'minor', transition: { from: '杭州', to: '无锡' } } });
    Mem.updateProfile(u, { core_identity: { basics: { call_me: '阿言', hometown: { name: '无锡' }, gender: 'female', marital: 'married', family: [{ name: '小满', relation: '女儿', entity_id: jy.id }] } } });
    const period = (await did(u, { op: 'period.put', set: { kind: 'cohabit', label: '和江屿', start: '2021', end: '2023', place: { name: '无锡' }, entity_ids: [jy.id] } })).done[0].id;
    const now = () => ({ p: profile(u), e: card(u, jy.id), ep: without(episodeById(u, ep.id)), n: Mem.listEpisodes(u, {}).length });
    const before = now();
    const basics = (field, ...values) => values.map((value) => ({ op: 'basics.set', field, value }));
    const cells = (op, key, ...values) => values.map((v) => ({ ...op, set: { [key]: v } }));
    const [a, e, p] = [{ op: 'memory.edit', episode_id: ep.id }, { op: 'entity.edit', entity_id: jy.id }, { op: 'period.put', period_id: period }];
    const change = (...values) => cells(a, 'life_event', ...values.map((transition) => ({ kind: 'relocation', level: 'minor', transition })));
    const bad = [
      ...basics('call_me', '', {}, ['阿言'], '言'.repeat(31)), ...basics('hometown', '', {}, { value: '杭州' }, { name: 1 }, { name: '杭州', entity_id: {} }), ...basics('gender', '', []), ...basics('marital', '', [null]),
      ...basics('family', '', {}, [{}], [{ nam: '阿橘' }], [{ name: '小满' }, { nam: '阿橘' }], [{ name: '小满', entity_id: '' }], [{ name: '小满', relation: {} }], Array(21).fill('小满')),
      ...basics('location', '', {}), ...basics('toString', 'x'), ...basics({ toString: 1 }, 'x'),
      ...cells(e, 'facts', 'birthday', ['x'], {}), ...cells(e, 'relations', 0, '', {}, [{}], [{ relation: '同学', from: '2014', to: '一八年' }], [{ relation: '同学', from: '2014', to: '2010' }], [{ relation: {}, from: '2014' }]),
      ...cells(e, 'span', 'x', {}, { from: '一九年', to: '2023' }, { from: '2019', to: '2010' }, { from: '2019', to: '2023', end: 'x' }),
      ...cells(a, 'event_time', '', {}, { value: '2026-09-01', end: { value: '2026-08-01' } }, { value: '2026-09-01', end: 0 }), ...change('无锡', {}, { value: '无锡' }, { to: 1 }), ...cells(a, 'life_event', { kind: 'relocation', level: 'big' }), ...cells(a, 'outside_ai_excluded', null, 'yes', 1),
      ...cells(p, 'label', '', {}, ['x']), ...cells(p, 'place', '', {}, { value: '杭州' }), ...cells(p, 'entity_ids', 0, '', {}, [1]), ...cells(p, 'end', '二三年', 0, []), ...cells(p, 'mood', 'good'),
      p, { ...p, set: null }, { ...p, set: {} }, { ...a, episode_id: { toString: 1 } }, { op: { toString: 1 } }, { op: 'undo.token', token: ['x'] },
    ];
    for (const op of bad) expect([op, (await say(u, op)).status]).toEqual([op, 400]);
    expect(now()).toEqual(before);
  });

  it('能清的每一格：写 null 是清掉，名单写 [] 也行；清了是真没了，撤了原样回来', async () => {
    const u = newUser();
    const jy = Store().upsertEntity(u, { entity_type: 'person', name: '江屿' }).id;
    // 一次一样的：同名的卡、同一句话会接到原来那一张、那一条上
    let year = 1950;
    const memory = () => ({ op: 'memory.edit', episode_id: add(u, `${year += 1} 年和江屿沿河跑步。`).id });
    const waiting = (kind, payload) => () => ({ op: 'capture.edit', capture_id: Store().createCapture(u, { kind, source: 'import', confidence: 0.9, payload: payload(`${year += 1} 年的一条`) }).id });
    const [note, todo] = [waiting('memory', (content) => ({ content, type: 'important_info' })), waiting('task', (title) => ({ title }))];
    const person = () => ({ op: 'entity.edit', entity_id: Store().upsertEntity(u, { entity_type: 'person', name: `第 ${year += 1} 位` }).id });
    const period = (kind) => () => ({ op: 'period.put', period_id: Mem.savePeriod(u, { kind, label: '某处', start: `${year += 1}`, end: `${year}` }).id });
    const day = { value: '2026-12-19', precision: 'day' };
    const node = (transition) => ({ life_event: { kind: 'health', level: 'major', transition } });
    // 写上什么、清成什么；没写清成什么的是名单
    const cells = [
      [memory, { event_time: day }, null], [memory, { dimensions: ['health'] }], [memory, { entity_ids: [jy] }], [memory, { tags: ['跑步'] }], [memory, { plan_outcome: 'done' }, null],
      [memory, node(null), null], [memory, node({ to: '每周都跑' }), node(null).life_event],
      [note, { event_time: day }, null], [note, { dimensions: ['health'] }], [todo, { due_date: '2026-12-30' }, null],
      [person, { relation: '同事' }, null], [person, { aliases: ['小沈'] }], [person, { note: '不吃香菜' }, null], [person, { persona_nickname: '沈老师' }, null], [person, { emoji: '🧗' }, null],
      [person, { dimensions: ['social'] }], [person, { tags: ['爬山'] }], [person, { facts: { birthday: '1 月 27 日' } }, { birthday: null }],
      [person, { span: { from: '2023', to: null } }, null], [person, { relations: [{ relation: '同学', from: '2014', to: '2018' }] }],
      [period('residence'), { place: { name: '无锡' } }, null], [period('work'), { org: { name: '青石设计' } }, null], [period('work'), { employment_form: 'regular' }, null], [period('school'), { end: '2024' }, null],
      [period('cohabit'), { entity_ids: [jy] }], [period('partner'), { entity_ids: [jy] }],
    ];
    const gone = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
    for (const [make, on, off] of cells.flatMap(([make, on, ...off]) => (off.length ? off : [null, []]).map((v) => [make, on, v]))) {
      const target = make();
      const id = target.episode_id ?? target.capture_id ?? target.entity_id ?? target.period_id;
      const [key] = Object.keys(on);
      const row = () => JSON.parse(JSON.stringify(
        { 'memory.edit': () => episodeById(u, id), 'capture.edit': () => Store().getCapture(u, id).payload, 'entity.edit': () => card(u, id), 'period.put': () => Mem.listPeriods(u).periods.find((p) => p.id === id) }[target.op](),
        (k, v) => (k === 'updated_at' ? undefined : v),
      ));
      const cell = () => ('transition' in Object(off) ? row()[key].transition : row()[key]);
      await did(u, { ...target, set: on });
      const had = row();
      expect(gone(cell()), `${target.op} ${key} 写上了`).toBe(false);
      const r = await did(u, { ...target, set: { [key]: off } });
      expect(gone(cell()), `${target.op} ${key} 清掉了`).toBe(true);
      await say(u, r.undo);
      expect(row(), `${target.op} ${key} 撤回来了`).toEqual(had);
    }
  });

  it('一段工作换成别的种类：工作形式跟着去掉，撤了回来；只改名字的还在，换的同时又写工作形式的不收', async () => {
    const u = newUser();
    const { id } = Mem.savePeriod(u, { kind: 'work', label: '青石', start: '2022', employment_form: 'regular' });
    const kind = (more) => ({ op: 'period.put', period_id: id, set: { kind: 'stage', ...more } });
    expect((await did(u, { ...kind(), set: { label: '青石设计' } })).done[0].row).toMatchObject({ label: '青石设计', employment_form: 'regular' });
    const before = profile(u);
    expect(await say(u, kind({ employment_form: 'regular' }))).toMatchObject({ status: 400, error: 'bad_period_form' });
    const r = await did(u, kind());
    expect(r.done[0].row).toMatchObject({ kind: 'stage', label: '青石设计' });
    expect(r.done[0].row).not.toHaveProperty('employment_form');
    await say(u, r.undo);
    expect(profile(u)).toEqual(before);
  });

  it('空着的「到什么时候」是还在继续；草稿不用写哪一格，原样收下', async () => {
    const u = newUser();
    const jy = Store().upsertEntity(u, { entity_type: 'person', name: '江屿' });
    const r = await did(u, { op: 'entity.edit', entity_id: jy.id, set: { span: { from: '2019', to: '', end: '' }, relations: [{ relation: '同事', from: '2019', to: '' }] } });
    expect(r.done[0].row).toMatchObject({ span: { from: '2019', to: null }, relations: [{ relation: '同事', from: '2019', to: null }] });
    const lived = await did(u, { op: 'period.put', set: { kind: 'residence', label: '杭州', start: '2019', end: '' } });
    expect(lived.done[0].row.end).toBeNull();
    const ep = add(u, '搬到无锡。', { eventTime: { value: '2026-09-01', precision: 'day' }, lifeEvent: { kind: 'relocation', level: 'major', transition: { from: '杭州', to: '无锡' } } });
    const set = (transition) => ({ op: 'memory.edit', episode_id: ep.id, set: { life_event: { kind: 'relocation', level: 'major', transition } } });
    expect((await did(u, set({ from: '', to: '无锡滨湖' }))).done[0].row.life_event.transition).toEqual({ from: null, to: '无锡滨湖' });
    expect((await did(u, set({ to: null }))).done[0].row.life_event.transition).toBeNull();
    add(u, '进了青石设计。', { eventTime: { value: '2024', precision: 'year' }, lifeEvent: { kind: 'career', level: 'major', transition: { to: '青石设计' } } });
    const draft = Mem.listPeriods(u).periods.find((x) => x.status === 'draft');
    const kept = await did(u, { op: 'period.put', period_id: draft.id, set: {} });
    expect(kept.done[0].row).toMatchObject({ label: draft.label, start: draft.start, status: 'confirmed' });
  });

  it('带 check 只核不做：能做回 ok，不能做的和真做一样报', async () => {
    const u = newUser();
    const check = (...ops) => call(u, 'POST', '/v1/memory/command/apply', { check: true, ops });
    const before = profile(u);
    expect(await check({ op: 'basics.set', field: 'birth', value: '1996-03' }, { op: 'memory.add', set: { content_raw: '想学木工。' } })).toEqual({ status: 200, ok: true });
    expect(profile(u)).toEqual(before);
    expect(Mem.listEpisodes(u, {})).toEqual([]);
    expect(await check({ op: 'basics.set', field: 'birth', value: '1996-03' }, { op: 'basics.set', field: 'gender', value: '不好说' })).toMatchObject({ status: 400, error: 'bad_gender', index: 1 });
    expect(await check()).toMatchObject({ status: 400, error: 'invalid_input' });
  });

  it('凭据只有本人能用、只用一次', async () => {
    const [u, other] = [newUser(), newUser()];
    const ep = add(u, '住在滨江。', { dimensions: ['career'] });
    const r = await did(u, { op: 'memory.edit', episode_id: ep.id, set: { dimensions: ['health'] } });
    expect(await say(other, r.undo)).toMatchObject({ status: 409, error: 'undo_expired' });
    expect(await say(u, r.undo)).toMatchObject({ status: 200 });
    expect(await say(u, r.undo)).toMatchObject({ status: 409, error: 'undo_expired' });
  });

  it('改成和原来一样：没有要撤的', async () => {
    const u = newUser();
    const ep = add(u, '住在滨江。', { dimensions: ['health'] });
    expect(await say(u, { op: 'memory.edit', episode_id: ep.id, set: { content_raw: '住在滨江。', dimensions: ['health'] } })).toMatchObject({ status: 200, ok: true, undo: null });
  });
});
