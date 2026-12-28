// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「说一句就改」听懂的那一半。
 * 模型是假的：这里看的是给它看了什么、它答的东西怎么落成要改的那几格、听出来的原样交给 apply 做不做得成。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { Store } from '../src/lib/store.mjs';
import * as Mem from '../src/memory/memory-file.service.mjs';
import { sayBench } from './support/say-bench.mjs';

let x;
beforeAll(async () => { x = await sayBench('say-preview'); });
afterAll(() => x.done());
beforeEach(() => { vi.stubEnv('ENABLE_LLM', 'true'); vi.stubEnv('FEATURE_TASK_COMMAND', 'true'); vi.useFakeTimers({ now: new Date('2026-12-25T02:00:00Z'), toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

const hear = (userId, text, at, more = {}) => x.call(userId, 'POST', '/v1/memory/command', { text, ...at, ...more });
const apply = (userId, ops) => x.call(userId, 'POST', '/v1/memory/command/apply', { ops });
/** 听出来的原样交回去，得做得成；再撤一次，得撤得成。 */
async function runs(userId, ops) {
  const r = await apply(userId, ops);
  expect(r).toMatchObject({ status: 200, ok: true, failed: [] });
  return r;
}
const undone = async (userId, r) => expect(await apply(userId, r.undo)).toMatchObject({ status: 200, ok: true });
const person = (userId, name, extra = {}) => Store().upsertEntity(userId, { entity_type: 'person', name, ...extra });
const profile = (userId) => Mem.getProfile(userId);

describe('谁能用', () => {
  it('不在名单里、没开模型、说过不让把数据给 AI 的：都是没开，说了不听', async () => {
    const u = x.newUser();
    const at = { page: 'skills' };
    expect(await x.call(u, 'GET', '/v1/memory/command')).toEqual({ status: 200, enabled: true, daily_limit: 100, remaining: 100 });
    vi.stubEnv('FEATURE_TASK_COMMAND', '');
    for (const list of ['', 'someone-else']) {
      vi.stubEnv('TASK_COMMAND_USERS', list);
      expect(await x.call(u, 'GET', '/v1/memory/command')).toMatchObject({ enabled: false });
      expect(await hear(u, '我会弹吉他', at)).toEqual({ status: 403, error: 'not_enabled' });
    }
    vi.stubEnv('TASK_COMMAND_USERS', u);
    expect(await x.call(u, 'GET', '/v1/memory/command')).toMatchObject({ enabled: true });
    vi.stubEnv('ENABLE_LLM', 'false');
    expect(await x.call(u, 'GET', '/v1/memory/command')).toMatchObject({ enabled: false });
    vi.stubEnv('ENABLE_LLM', 'true');
    x.t.ports.identity.patchSettings(u, { ai_consent: { status: 'declined' } });
    expect(await x.call(u, 'GET', '/v1/memory/command')).toMatchObject({ enabled: false });
    expect(await hear(u, '我会弹吉他', at)).toMatchObject({ status: 403 });
  });

  it('写得不对的都退回去，不问模型；一天一百次，过了就不问了', async () => {
    const u = x.newUser();
    const ep = x.add(u, '早上跑步。');
    const n = x.asked();
    for (const [body, detail] of [
      [{ episode_id: ep.id }, 'text'], [{ text: '  ', episode_id: ep.id }, 'text'], [{ text: '字'.repeat(301), episode_id: ep.id }, 'text'], [{ text: '改', episode_id: ep.id, before: ['a', 3] }, 'text'],
      [{ text: '改' }, 'target'], [{ text: '改', episode_id: ep.id, page: 'skills' }, 'target'], [{ text: '改', page: 'episode_id' }, 'target'], [{ text: '改', page: 'toString' }, 'target'], [{ text: '改', capture_ids: [] }, 'target'], [{ text: '改', entity_id: { a: 1 } }, 'target'],
    ]) expect(await x.call(u, 'POST', '/v1/memory/command', body)).toEqual({ status: 400, error: 'invalid_input', detail });
    expect(x.asked()).toBe(n);
    x.model({ kind: 'ask' });
    for (let i = 0; i < 100; i += 1) expect(await hear(u, '这是哪天？', { episode_id: ep.id })).toMatchObject({ status: 200, kind: 'ask' });
    expect(await hear(u, '这是哪天？', { episode_id: ep.id })).toEqual({ status: 429, error: 'rate_limited' });
    expect(await x.call(u, 'GET', '/v1/memory/command')).toMatchObject({ remaining: 0 });
    vi.setSystemTime(new Date('2026-12-26T02:00:00Z'));
    expect(await x.call(u, 'GET', '/v1/memory/command')).toMatchObject({ remaining: 100 });
  });

  it('别人的、换过版本的、标了「不让 AI 提起」的：不问模型，后一种不算次数', async () => {
    const [u, other] = [x.newUser(), x.newUser()];
    const [mine, theirs] = [x.add(u, '在看心理医生。'), x.add(other, '别人的事。')];
    const [card, theirCard] = [person(u, '老周', { ai_excluded: true }), person(other, '别人')];
    const n = x.asked();
    for (const at of [{ episode_id: theirs.id }, { entity_id: theirCard.id }, { period_id: 'per_nope' }, { capture_ids: ['nope'] }]) expect(await hear(u, '改一下', at)).toEqual({ status: 404, error: 'not_found' });
    Mem.setEpisodeFlag(u, mine.id, { ai_excluded: true }, { actor: 'user' });
    for (const at of [{ episode_id: mine.id }, { entity_id: card.id }]) expect(await hear(u, '改一下', at)).toMatchObject({ status: 200, kind: 'unclear', source: 'ai_excluded', add: { op: 'memory.add', set: { content_raw: '改一下' } } });
    // 点名说到那张卡，在哪一页说都一样；名字在前面说过的那几句里也一样
    const plain = x.add(u, '周六去爬山。');
    for (const at of [...['people', 'periods', 'skills', 'portrait', 'basics', 'changes'].map((page) => ({ page })), { episode_id: plain.id }]) {
      expect(await hear(u, '那是和老周一起的', at)).toMatchObject({ kind: 'unclear', source: 'ai_excluded' });
      expect(await hear(u, '不对', { ...at, before: ['是老周说的'] })).toMatchObject({ kind: 'unclear', source: 'ai_excluded' });
    }
    const old = x.add(u, '喜欢喝拿铁。');
    await runs(u, [{ op: 'memory.edit', episode_id: old.id, set: { content_raw: '喜欢喝美式。' } }]);
    expect(await hear(u, '改一下', { episode_id: old.id })).toEqual({ status: 409, error: 'changed' });
    expect(x.asked()).toBe(n);
    expect(await x.call(u, 'GET', '/v1/memory/command')).toMatchObject({ remaining: 100 });
  });

  it('点没点到那张卡：拉丁字母的名字按整个词认，也叫什么也算', async () => {
    const u = x.newUser({ language: 'en' });
    person(u, 'Al', { ai_excluded: true, aliases: ['Big A'] });
    x.model({ kind: 'ask' });
    for (const [text, hidden] of [['I also can draw', false], ['Also al', true], ['al’s idea', true], ['Alice said so', false], ['BIG A said so', true]]) {
      expect((await hear(u, text, { page: 'skills' })).source, text).toBe(hidden ? 'ai_excluded' : 'model');
    }
  });

  it('不是在改的分三种：在问；在说一件新的事；没听懂。后两种带着「记成一条」，原样交给 apply', async () => {
    const u = x.newUser();
    const [jy, sy] = [person(u, '江屿'), person(u, '沈遥')];
    const text = '今天和他去爬山了';
    let n = x.asked();
    x.model({ kind: 'create' });
    const r = await hear(u, text, { entity_id: jy.id });
    expect(r).toEqual({ status: 200, kind: 'create', add: { op: 'memory.add', set: { content_raw: text, entity_ids: [jy.id] }, names: { [jy.id]: '江屿' } }, source: 'model', today: '2026-12-25' });
    const done = await runs(u, [r.add]);
    expect(done.done[0].row).toMatchObject({ content_raw: text, entity_ids: [jy.id], provenance: { kind: 'user_stated' } });
    await undone(u, done);
    expect(Mem.countEpisodes(u)).toBe(0);

    // 哪一页都分得出来；不在一张卡里说的，挂上他提到的人
    const plain = x.add(u, '周六去爬山。');
    const pending = Store().createCapture(u, { kind: 'memory', payload: { content: '不吃香菜。' }, source: 'import', confidence: 0.9 });
    const life = Mem.savePeriod(u, { kind: 'school', label: '工业设计', start: '2014', end: '2018' });
    for (const at of [{ entity_id: jy.id }, { episode_id: plain.id }, { period_id: life.id }, { capture_ids: [pending.id] }, ...['people', 'periods', 'skills', 'portrait', 'basics', 'changes'].map((page) => ({ page }))]) {
      const prompt = x.model({ kind: 'create' });
      expect((await hear(u, '今天和沈遥吃了饭', at)).add.set, JSON.stringify(at)).toEqual({ content_raw: '今天和沈遥吃了饭', entity_ids: at.entity_id ? [jy.id, sy.id] : [sy.id] });
      expect(prompt()).toContain('- create：在说一件发生过或要去做的事');
      x.model({ kind: 'unclear' });
      expect(await hear(u, '嗯嗯', at)).toMatchObject({ kind: 'unclear', add: { op: 'memory.add', set: { content_raw: '嗯嗯' } }, source: 'model' });
      x.model({ kind: 'ask' });
      n = x.asked();
      expect(await hear(u, '他是谁', at)).toEqual({ status: 200, kind: 'ask', source: 'model', today: '2026-12-25' });
      expect(x.asked()).toBe(n + 1); // 分这三种不多问一次
    }
    // 写着要改、落下来一格都没变：也算没听懂
    x.model({ ops: [['m1', 'nature', 'state']] });
    expect(await hear(u, '这是个状态', { episode_id: plain.id })).toMatchObject({ kind: 'unclear', add: { set: { content_raw: '这是个状态' } } });
  });

  it('模型五秒没回、出错、答得不成样子：没听懂，写明是哪一种', async () => {
    const u = x.newUser();
    const at = { episode_id: x.add(u, '早上跑步。').id };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    x.t.kernel.llm.answers.set('memory.command', async () => { throw new Error('down'); });
    const add = { op: 'memory.add', set: { content_raw: '改成晚上' } }; // 没问成的，也能记成一条
    expect(await hear(u, '改成晚上', at)).toEqual({ status: 200, kind: 'unclear', add, source: 'error', today: '2026-12-25' });
    x.t.kernel.llm.answers.set('memory.command', async () => ({ text: '好的，我来改' }));
    expect(await hear(u, '改成晚上', at)).toMatchObject({ kind: 'unclear', source: 'error' });
    x.model({ kind: 'nonsense' });
    expect(await hear(u, '改成晚上', at)).toMatchObject({ kind: 'unclear', source: 'model' });
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    x.t.kernel.llm.answers.set('memory.command', () => new Promise(() => {}));
    const slow = hear(u, '改成晚上', at);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await slow).toMatchObject({ kind: 'unclear', add, source: 'timeout' });
    log.mockRestore();
  });
});

describe('一条记忆', () => {
  it('错的那几个字：只动那几个字；撤回去还是原来那条', async () => {
    const u = x.newUser();
    const ep = x.add(u, '第一次跑完 10 公里，用时 1 小时 10 分。', { dimensions: ['health'] });
    x.model({ ops: [['m1', 'text', '8 公里', '10 公里']] });
    const r = await hear(u, '其实是 8 公里', { episode_id: ep.id });
    expect(r).toMatchObject({ kind: 'ops', confirm: false, source: 'model', ops: [{ op: 'memory.edit', episode_id: ep.id, set: { content_raw: '第一次跑完 8 公里，用时 1 小时 10 分。' }, before: { content_raw: ep.content_raw } }] });
    const done = await runs(u, r.ops);
    expect(done.done[0].row).toMatchObject({ content_raw: '第一次跑完 8 公里，用时 1 小时 10 分。', dimensions: ['health'] });
    await undone(u, done);
    // 原文里没有那几个字、没说换哪几个：不改，不拿半句话盖掉整条
    for (const was of ['12 公里', '']) { x.model({ ops: [['m1', 'text', '8 公里', was]] }); expect(await hear(u, '其实是 8 公里', { episode_id: ep.id })).toMatchObject({ kind: 'unclear', source: 'model' }); }
  });

  it('写的是美元符号：照写，不当成记号', async () => {
    const u = x.newUser();
    const ep = x.add(u, '相机花了一百块。');
    x.model({ ops: [['m1', 'text', '$$100、$&、$1', '一百块']] });
    expect((await hear(u, '是 $$100、$&、$1', { episode_id: ep.id })).ops[0].set.content_raw).toBe('相机花了$$100、$&、$1。');
  });

  it('改日子：给模型一张前后两周的日历；说不准、一段都收，没有的那天不收', async () => {
    const u = x.newUser();
    const ep = x.add(u, '和朋友爬山。', { eventTime: { value: '2026-12-20', precision: 'day' } });
    const prompt = x.model({ ops: [['m1', 'when', '2026-12-19']] });
    const r = await hear(u, '是上周六，不是周日', { episode_id: ep.id });
    expect(r.ops).toEqual([expect.objectContaining({ set: { event_time: expect.objectContaining({ value: '2026-12-19', precision: 'day' }) }, before: { event_time: expect.objectContaining({ value: '2026-12-20', precision: 'day' }) } })]);
    for (const line of ['2026-12-11 周五', '2026-12-19 周六', '2026-12-25 周五（今天）', '2027-01-08 周五', '"when":"2026-12-20"']) expect(prompt()).toContain(line);
    await undone(u, await runs(u, r.ops));
    for (const [value, want] of [['none', null], ['2021-03/2023', expect.objectContaining({ value: '2021-03', end: expect.objectContaining({ value: '2023' }) })]]) {
      x.model({ ops: [['m1', 'when', value]] });
      expect((await hear(u, '说不准', { episode_id: ep.id })).ops[0].set).toEqual({ event_time: want });
    }
    for (const value of ['2026-02-30', '上周六', '2026-12-20']) { x.model({ ops: [['m1', 'when', value]] }); expect(await hear(u, '改', { episode_id: ep.id }), value).toMatchObject({ kind: 'unclear' }); }
  });

  it('手机上的今天和账号时区差一天以内才信，日历跟着它走', async () => {
    const u = x.newUser();
    const at = { episode_id: x.add(u, '和朋友爬山。').id };
    const prompt = x.model({ kind: 'ask' });
    for (const [said, today] of [['2026-12-26', '2026-12-26'], ['2026-12-24', '2026-12-24'], ['2027-03-01', '2026-12-25'], ['2026-12', '2026-12-25'], [20261226, '2026-12-25'], [undefined, '2026-12-25']]) {
      expect(await hear(u, '是昨天', at, { today: said }), String(said)).toMatchObject({ today });
      expect(prompt()).toMatch(new RegExp(`${today} 周.（今天）`));
    }
  });

  it('归哪一面、是件什么事、节点、做没做成，一句话几样算一处改', async () => {
    const u = x.newUser();
    const ep = x.add(u, '想把作品集做完。', { dimensions: ['growth'], annotations: { nature: 'event' }, lifeEvent: { kind: 'achievement', level: 'minor' } });
    x.model({ ops: [['m1', 'dimensions', 'career、hobby'], ['m1', 'nature', 'plan'], ['m1', 'milestone', 'career'], ['m1', 'outcome', 'done']] });
    const r = await hear(u, '这算工作和兴趣，是个计划，做成了，标成节点', { episode_id: ep.id });
    expect(r).toMatchObject({ kind: 'ops', confirm: false, ops: [{ set: { dimensions: ['career', 'hobby'], nature: 'plan', life_event: { kind: 'career', level: 'major' }, plan_outcome: 'done' }, before: { dimensions: ['growth'], nature: 'event', life_event: { kind: 'achievement', level: 'minor' }, plan_outcome: null } }] });
    await undone(u, await runs(u, r.ops));
    // 四面、没有这一面：不收
    for (const dims of ['career、hobby、health、family', 'work']) { x.model({ ops: [['m1', 'dimensions', dims]] }); expect(await hear(u, '改', { episode_id: ep.id }), dims).toMatchObject({ kind: 'unclear' }); }
  });

  it('外面的 AI 看不看得到：关上、打开都说得动，撤得回来；关着的写给模型看，开着的不写', async () => {
    const u = x.newUser();
    const at = { episode_id: x.add(u, '妈妈的体检有一项偏高。').id };
    const prompt = x.model({ ops: [['m1', 'outside', 'no']] });
    const off = await hear(u, '别给外面的 AI 看', at);
    expect(off).toMatchObject({ kind: 'ops', confirm: false, ops: [{ op: 'memory.edit', set: { outside_ai_excluded: true }, before: { outside_ai_excluded: false } }] });
    expect(off.ops).toHaveLength(1);
    const row = () => /^\[\{"a":"m1".*$/m.exec(prompt())[0];
    expect(row()).not.toMatch(/outside/);
    const shut = await runs(u, off.ops);
    // 说的就是现在这样、写的不是这两种：不当成一处改
    expect(await hear(u, '别给外面的 AI 看', at)).toMatchObject({ kind: 'unclear' });
    expect(row()).toMatch(/"outside":"no"/);
    x.model({ ops: [['m1', 'outside', '也许']] });
    expect(await hear(u, '外面的随便', at)).toMatchObject({ kind: 'unclear' });
    x.model({ ops: [['m1', 'outside', 'Yes']] });
    expect(await hear(u, '让外面的也能看', at)).toMatchObject({ kind: 'ops', ops: [{ set: { outside_ai_excluded: false }, before: { outside_ai_excluded: true } }] });
    await undone(u, shut);
    expect(Mem.episodeById(u, at.episode_id).outside_ai_excluded).toBeUndefined();
  });

  it('几选一的格子：模型写代号、写中文、两样都写，都认得；写了别的不当真', async () => {
    const u = x.newUser();
    const ep = x.add(u, '下个月去考潜水证。');
    const at = { episode_id: ep.id };
    for (const [nature, dimensions, milestone] of [['plan', 'hobby、health', 'achievement'], ['计划', '兴趣、健康', '成就'], ['Plan 计划', 'hobby 兴趣、health（健康）', '成就（achievement）']]) {
      x.model({ ops: [['m1', 'nature', nature], ['m1', 'dimensions', dimensions], ['m1', 'milestone', milestone]] });
      const r = await hear(u, '这是个计划，算兴趣和健康，标成节点', at);
      expect(r.ops[0].set, nature).toEqual({ nature: 'plan', dimensions: ['hobby', 'health'], life_event: { kind: 'achievement', level: 'major' } });
    }
    // 写错的那格不要，别的照给；归到哪几面里有一面不认得，整格不要，不能只留下认得的
    x.model({ ops: [['m1', 'nature', '愿望'], ['m1', 'dimensions', '兴趣'], ['m1', 'when', '2026-13-40']] });
    expect((await hear(u, '这是个愿望', at)).ops).toMatchObject([{ set: { dimensions: ['hobby'] }, before: { dimensions: [] } }]);
    x.model({ ops: [['m1', 'dimensions', '兴趣、玩']] });
    expect((await hear(u, '算兴趣和玩', at)).kind).toBe('unclear');
    const prompt = x.model({ ops: [['m1', 'gender', '女'], ['m1', 'marital', '已婚']] });
    expect((await hear(u, '结婚了', { page: 'basics' })).ops.map((o) => o.value)).toEqual(['female', 'married']);
    expect(prompt()).toContain('- marital 婚姻状况：single 单身、partnered 恋爱中、married 已婚、divorced 离婚、widowed 丧偶');
  });

  it('和谁：图鉴里有的挂上，没有的写出是谁、不替他建；改了正文，人跟着正文走', async () => {
    const u = x.newUser();
    const [jy, sy] = [person(u, '江屿', { aliases: ['小江'] }), person(u, '沈遥')];
    const ep = x.add(u, '和江屿聊了评审。', { entityIds: [jy.id] });
    x.model({ ops: [['m1', 'with', '沈遥、老马'], ['m1', 'without', '小江']] });
    const r = await hear(u, '是和沈遥、老马，没有小江', { episode_id: ep.id });
    expect(r).toMatchObject({ kind: 'ops', missing: ['老马'], ops: [{ set: { entity_ids: [sy.id] }, before: { entity_ids: [jy.id] }, names: { [sy.id]: '沈遥', [jy.id]: '江屿' } }] });
    x.model({ ops: [['m1', 'with', '老马']] });
    expect(await hear(u, '还有老马', { episode_id: ep.id })).toMatchObject({ kind: 'unclear', missing: ['老马'] });
    x.model({ ops: [['m1', 'text', '沈遥', '江屿']] });
    const moved = await hear(u, '是沈遥，不是江屿', { episode_id: ep.id });
    expect(moved.ops).toMatchObject([{ set: { content_raw: '和沈遥聊了评审。', entity_ids: [sy.id] } }]);
    const done = await runs(u, moved.ops);
    expect(done.done[0].row.entity_ids).toEqual([sy.id]);
    await undone(u, done);
    expect(Mem.episodeById(u, ep.id)).toMatchObject({ status: 'active', content_raw: '和江屿聊了评审。', entity_ids: [jy.id] });
  });

  it('没说到的一格给了空串：当没说，不清掉；说了要清空才清', async () => {
    const u = x.newUser();
    const e = person(u, '江屿', { relation: '同事', note: '住得近' });
    x.model({ ops: [['m1', 'relation', ''], ['m1', 'note', 'none'], ['m1', 'likes', '']] });
    expect((await hear(u, '备注删了', { entity_id: e.id })).ops).toEqual([{ op: 'entity.edit', entity_id: e.id, title: '江屿', set: { note: null }, before: { note: '住得近' } }]);
    x.model({ ops: [['m1', 'relation', ''], ['m1', 'when', '2023'], ['m1', 'constructor', 'x']] });
    expect(await hear(u, '嗯', { entity_id: e.id })).toMatchObject({ kind: 'unclear' });
  });

  it('「别再提这条」：不替他点，说清点哪里；同一句里别的照改', async () => {
    const said = (r) => [r.kind, r.tell, r.add];
    for (const [language, text] of [
      ['zh', '在这一页的「智伴」那一格点，有「少提起」和「不让 AI 提起」。'],
      ['en', 'Set that under Companion on this page: “Mention less” or “Don’t let AI mention”.'],
      ['ja', 'このページの「相棒」で、「控えめにする」か「AI に話させない」を選べます。'],
    ]) {
      const u = x.newUser({ language });
      const at = { episode_id: x.add(u, '早上跑步。').id };
      const before = Mem.episodeById(u, at.episode_id);
      // 模型不写值也算说到了
      for (const value of ['', 'yes']) {
        x.model({ ops: [['m1', 'mute', value]] });
        expect(said(await hear(u, '别再提这条', at))).toEqual(['tell', [{ text }], undefined]);
      }
      expect(Mem.episodeById(u, at.episode_id)).toEqual(before);
      x.model({ ops: [['m1', 'mute', 'yes'], ['m1', 'outside', 'no']] });
      expect(await hear(u, '别再提这条，外面的 AI 也别给看', at)).toMatchObject({ kind: 'ops', confirm: false, ops: [{ set: { outside_ai_excluded: true } }], tell: [{ text }] });
    }
  });

  it('要忘掉的不在这儿删；问的交给对话；给模型看的没有编号，标了不让 AI 提起的人不写名字', async () => {
    const u = x.newUser();
    const [hidden, seen] = [person(u, '老周', { ai_excluded: true }), person(u, '沈遥')];
    const ep = x.add(u, '周三一起吃饭。', { entityIds: [hidden.id, seen.id] });
    const prompt = x.model({ kind: 'forget' });
    expect(await hear(u, '忘掉这条', { episode_id: ep.id })).toMatchObject({ kind: 'forget' });
    expect(prompt()).toContain('"people":["沈遥"]');
    for (const secret of [ep.id, hidden.id, seen.id, '老周', u]) expect(prompt(), secret).not.toContain(secret);
    x.model({ kind: 'ask' });
    expect(await hear(u, '这是哪天的事？', { episode_id: ep.id })).toMatchObject({ kind: 'ask' });
  });
});

describe('还没点头的一列', () => {
  const task = (u, title) => Store().createCapture(u, { kind: 'task', source: 'chat', payload: { title } });
  const cap = (u, content, payload = {}) => Store().createCapture(u, { kind: 'memory', source: 'import', payload: { content, type: 'important_info', ...payload } });

  it('改的是单子上那一条；不要的、是待办的各走各的；已经点过头的不在里面', async () => {
    const u = x.newUser();
    const [a, b, c, gone] = [cap(u, '不吃香菜。'), cap(u, '喜欢打羽毛球。'), task(u, '给妈妈打电话'), cap(u, '住在成都。')];
    Store().updateCapture(u, gone.id, { status: 'confirmed' });
    const ids = [a, b, c, gone].map((y) => y.id);
    const prompt = x.model({ ops: [['m1', 'text', '吃香菜', '不吃香菜'], ['m2', 'drop', ''], ['m3', 'when', '2026-12-27']] });
    const r = await hear(u, '香菜现在能吃了，打羽毛球那条不要，打电话是周日', { capture_ids: ids });
    expect(prompt()).not.toContain('住在成都');
    expect(r).toMatchObject({ kind: 'ops', confirm: true });
    expect(r.ops).toEqual([
      expect.objectContaining({ op: 'capture.edit', capture_id: a.id, set: { content: '吃香菜。' }, before: { content: '不吃香菜。' }, title: '不吃香菜。' }),
      { op: 'capture.drop', capture_id: b.id, title: '喜欢打羽毛球。' },
      expect.objectContaining({ op: 'capture.edit', capture_id: c.id, set: { due_date: '2026-12-27' }, before: { due_date: null } }),
    ]);
    const done = await runs(u, r.ops);
    expect(Store().getCapture(u, a.id)).toMatchObject({ status: 'pending', payload: { content: '吃香菜。' } });
    await undone(u, done);
    expect([a, b, c].map((y) => Store().getCapture(u, y.id).status)).toEqual(['pending', 'pending', 'pending']);
    expect(await hear(u, '改一下', { capture_ids: [gone.id] })).toEqual({ status: 409, error: 'changed' });
  });

  it('分不清是哪条：把像的几条摆出来，每条带着点了会怎么改', async () => {
    const u = x.newUser();
    const [a, b] = [cap(u, '周三和沈遥开会。'), cap(u, '周三和江屿开会。')];
    x.model({ kind: 'unclear', candidates: ['m1', 'm2', 'm9'], ops: [['', 'text', '周四', '周三']] });
    const r = await hear(u, '开会是周四', { capture_ids: [a.id, b.id] });
    expect(r).toMatchObject({ kind: 'candidates', candidates: [
      { kind: 'capture', id: a.id, title: '周三和沈遥开会。', confirm: false, op: { op: 'capture.edit', capture_id: a.id, set: { content: '周四和沈遥开会。' } } },
      { kind: 'capture', id: b.id, op: { set: { content: '周四和江屿开会。' } } },
    ] });
    await runs(u, [r.candidates[1].op]);
    expect(Store().getCapture(u, b.id).payload.content).toBe('周四和江屿开会。');
    // 只有一条真有那几个字：就是它，先给他看一眼
    expect(await hear(u, '开会是周四', { capture_ids: [a.id, b.id] })).toMatchObject({ kind: 'ops', confirm: true, ops: [{ capture_id: a.id }] });
  });

  it('单子很长：只给模型八十条，和那句话沾边的先给', async () => {
    const u = x.newUser();
    const ids = Array.from({ length: 90 }, (_, i) => cap(u, i === 89 ? '不吃香菜。' : `第 ${i} 件事记一下。`).id);
    const prompt = x.model({ ops: [['m1', 'drop', '']] });
    expect((await hear(u, '香菜那条不要', { capture_ids: ids })).ops).toEqual([{ op: 'capture.drop', capture_id: ids[89], title: '不吃香菜。' }]);
    expect(prompt().match(/"a":"m\d+"/g)).toHaveLength(80);
  });
});

describe('图鉴', () => {
  it('一张卡：怎么认识的、哪年认识的一起改；原来的别的几样还在', async () => {
    const u = x.newUser();
    const e = person(u, '江屿', { relation: '同事', facts: [{ k: 'likes', v: '咖啡' }, { k: '血型', v: 'O' }] });
    x.model({ ops: [['m1', 'how_we_met', '在杭州的一次活动上'], ['m1', 'since', '2023'], ['m1', 'also', '小江']] });
    const r = await hear(u, '他是 2023 年认识的，在杭州一次活动上，也叫小江', { entity_id: e.id });
    expect(r).toMatchObject({ kind: 'ops', confirm: false, ops: [{ op: 'entity.edit', entity_id: e.id, title: '江屿', set: { aliases: ['小江'], facts: { how_we_met: '在杭州的一次活动上' }, span: { from: '2023', to: null, end: null } }, before: { aliases: [], facts: { how_we_met: null }, span: null } }] });
    const done = await runs(u, r.ops);
    expect(Object.fromEntries(Store().getEntity(u, e.id).facts.map((f) => [f.k, f.v]))).toEqual({ likes: '咖啡', 血型: 'O', how_we_met: '在杭州的一次活动上' });
    await undone(u, done);
    x.model({ kind: 'forget' });
    expect(await hear(u, '删掉这张卡', { entity_id: e.id })).toMatchObject({ kind: 'forget' });
  });

  it('不是人的卡没有「从哪年认识的」：不说改好了又存不进去', async () => {
    const u = x.newUser();
    const cup = Store().upsertEntity(u, { entity_type: 'other', name: '保温杯' });
    x.model({ ops: [['m1', 'since', '2020']] });
    expect(await hear(u, '2020 年买的', { entity_id: cup.id })).toMatchObject({ kind: 'unclear' });
    x.model({ ops: [['m1', 'note', '2020 年买的']] });
    await undone(u, await runs(u, (await hear(u, '备注写 2020 年买的', { entity_id: cup.id })).ops));
  });

  it('宠物、东西、地方各有各的几样；写成「品种」的也认得是那一格', async () => {
    const u = x.newUser();
    const cat = Store().upsertEntity(u, { entity_type: 'pet', name: '阿橘', facts: [{ k: '品种', v: '橘猫' }] });
    let prompt = x.model({ ops: [['m1', 'breed', '中华田园猫']] });
    const r = await hear(u, '它是中华田园猫', { entity_id: cat.id });
    expect(prompt()).toContain('"breed":"橘猫"');
    expect(prompt()).toMatch(/\n- breed 品种\n- birthday 生日/);
    expect(prompt()).not.toMatch(/\n- (likes|how_we_met|brand) /);
    expect(r).toMatchObject({ kind: 'ops', ops: [{ set: { facts: { breed: '中华田园猫' } }, before: { facts: { breed: '橘猫' } } }] });
    const done = await runs(u, r.ops);
    expect(Store().getEntity(u, cat.id).facts).toEqual([{ k: 'breed', v: '中华田园猫' }]);
    await undone(u, done);
    // 在图鉴那一页：提到哪几类的卡，就多给那几类的
    prompt = x.model({ kind: 'ask' });
    await hear(u, '阿橘呢', { page: 'people' });
    expect(prompt()).toMatch(/\n- how_we_met 怎么认识的\n- breed 品种\n/);
    await hear(u, '江屿呢', { page: 'people' });
    expect(prompt()).not.toContain('breed');
  });

  it('同名的有两条：给模型的是页面上看到的那条；说的是哪一类也能改，新加的不一定是人', async () => {
    const u = x.newUser();
    const e = person(u, '江屿', { facts: [{ k: 'likes', v: '咖啡' }, { k: 'likes', v: '爬山' }] });
    const prompt = x.model({ ops: [['m1', 'likes', '咖啡、钓鱼'], ['m1', 'type', 'PET']] });
    const r = await hear(u, '还喜欢钓鱼。它是只猫', { entity_id: e.id });
    expect(prompt()).toContain('"likes":"咖啡"');
    expect(prompt()).toContain('"type":"person"');
    expect(r).toMatchObject({ kind: 'ops', ops: [{ set: { entity_type: 'pet', facts: { likes: '咖啡、钓鱼' } }, before: { entity_type: 'person', facts: { likes: '咖啡' } } }] });
    const done = await runs(u, r.ops);
    expect(Store().getEntity(u, e.id)).toMatchObject({ entity_type: 'pet', facts: [{ k: 'likes', v: '咖啡、钓鱼' }] });
    await undone(u, done);
    expect(Store().getEntity(u, e.id).facts).toHaveLength(2);

    x.model({ ops: [['new1', 'name', '保温杯'], ['new1', 'type', 'object'], ['new1', 'note', '沈遥送的']] });
    const cup = await hear(u, '保温杯是沈遥送的', { page: 'people' });
    expect(cup).toMatchObject({ confirm: true, ops: [{ set: { name: '保温杯', entity_type: 'object', note: '沈遥送的' } }] });
    expect((await runs(u, cup.ops)).done[0].row).toMatchObject({ entity_type: 'object' });
    // 没说是哪一类：是人，不另写一格
    x.model({ ops: [['new1', 'name', '老马']] });
    expect((await hear(u, '认识了老马', { page: 'people' })).ops[0].set).toEqual({ name: '老马' });
  });

  it('在图鉴里说说他：只把提到的那张给模型；没有卡的先给看、点头才建；同名的不另建', async () => {
    const u = x.newUser();
    const [jy] = [person(u, '江屿'), person(u, '沈遥')];
    let prompt = x.model({ ops: [['m1', 'birthday', '1 月 26 日']] });
    const r = await hear(u, '江屿生日是 1 月 26 日', { page: 'people' });
    expect(r).toMatchObject({ confirm: false, ops: [{ entity_id: jy.id, set: { facts: { birthday: '1 月 26 日' } } }] });
    expect(prompt()).not.toContain('沈遥');
    prompt = x.model({ ops: [['new1', 'name', '老马'], ['new1', 'relation', '房东']] });
    const fresh = await hear(u, '老马是我房东', { page: 'people' });
    expect(fresh).toMatchObject({ kind: 'ops', confirm: true, ops: [{ op: 'entity.edit', set: { name: '老马', relation: '房东' } }] });
    expect(fresh.ops[0]).not.toHaveProperty('entity_id');
    const done = await runs(u, fresh.ops);
    expect(Store().listEntities(u).map((e) => e.name)).toContain('老马');
    await undone(u, done);
    expect(Store().listEntities(u).map((e) => e.name)).not.toContain('老马');
    x.model({ ops: [['new1', 'name', '江屿'], ['new1', 'relation', '同事']] });
    expect((await hear(u, '江屿是我同事', { page: 'people' })).ops).toMatchObject([{ entity_id: jy.id, set: { relation: '同事' } }]);
  });

  it('「别再提他」：说清在那张卡的哪里点；还没有卡的先说没有，不替他建一张', async () => {
    const u = x.newUser();
    const [zhou] = [person(u, '老周'), person(u, '老周', { entity_type: 'pet' })];
    const there = [{ text: '在那张卡的「⋯」里点「不让 AI 提起」。' }];
    x.model({ ops: [['m1', 'mute', 'yes'], ['m1', 'relation', '前同事']] });
    expect(await hear(u, '他是我前同事，别再提他', { entity_id: zhou.id })).toMatchObject({ kind: 'ops', ops: [{ entity_id: zhou.id, set: { relation: '前同事' } }], tell: there });
    // 两张都叫老周，分不清说的是哪张：点哪里是一样的，只答一句
    x.model({ ops: [['', 'mute', 'yes']], candidates: ['m1', 'm2'] });
    expect(await hear(u, '别再提老周', { page: 'people' })).toMatchObject({ kind: 'tell', tell: there });
    const cards = Store().listEntities(u).length;
    x.model({ ops: [['new1', 'name', '老马'], ['new1', 'mute', 'yes']] });
    const none = await hear(u, '别再提老马', { page: 'people' });
    expect([none.kind, none.tell, none.ops, Store().listEntities(u).length]).toEqual(['tell', [{ text: '图鉴里还没有这张卡。先加上，再在「⋯」里点「不让 AI 提起」。' }], undefined, cards]);
  });
});

describe('一生', () => {
  const add = (u, p) => Mem.savePeriod(u, p);

  it('一句话两段：先给看，点头才存；住在哪就是那座城', async () => {
    const u = x.newUser();
    x.model({ ops: [['new1', 'kind', 'residence'], ['new1', 'label', '无锡'], ['new1', 'start', '2014'], ['new1', 'end', '2018'], ['new2', 'kind', 'school'], ['new2', 'label', '工业设计'], ['new2', 'place', '无锡'], ['new2', 'start', '2014'], ['new2', 'end', '2018']] });
    const r = await hear(u, '2014 到 2018 在无锡读工业设计', { page: 'periods' });
    expect(r).toMatchObject({ kind: 'ops', confirm: true, ops: [
      { op: 'period.put', set: { kind: 'residence', label: '无锡', place: { name: '无锡' }, start: { value: '2014' }, end: { value: '2018' } } },
      { op: 'period.put', set: { kind: 'school', label: '工业设计', place: { name: '无锡' } } },
    ] });
    expect(profile(u).semantic_memory.life?.periods ?? []).toEqual([]);
    const done = await runs(u, r.ops);
    expect(profile(u).semantic_memory.life.periods.map((p) => p.label)).toEqual(['无锡', '工业设计']);
    await undone(u, done);
    expect(profile(u).semantic_memory.life?.periods ?? []).toEqual([]);
  });

  it('加一段把上一段收住：写在 also 里；没说从哪年起先问；前面没存的几句连起来看', async () => {
    const u = x.newUser();
    const sh = add(u, { kind: 'residence', label: '上海', start: '2018', place: { name: '上海' } });
    x.model({ ops: [['new1', 'kind', 'residence'], ['new1', 'label', '无锡']] });
    expect(await hear(u, '后来搬到无锡了', { page: 'periods' })).toMatchObject({ kind: 'needs', confirm: true, ops: [], needs: [{ field: 'start', label: '无锡', text: '什么时候搬到无锡的？' }] });
    const prompt = x.model({ ops: [['new1', 'kind', 'residence'], ['new1', 'label', '无锡'], ['new1', 'start', '2024']] });
    const r = await hear(u, '2024 年', { page: 'periods' }, { before: ['后来搬到无锡了', 'Gedo：什么时候搬到无锡的？'] });
    expect(prompt()).toContain('["后来搬到无锡了","Gedo：什么时候搬到无锡的？"]');
    expect(r).toMatchObject({ kind: 'ops', ops: [{ set: { label: '无锡', start: { value: '2024' }, end: null }, also: [{ period_id: sh.id, title: '上海', end: { value: '2024' } }] }] });
    const done = await runs(u, r.ops);
    expect(profile(u).semantic_memory.life.periods.find((p) => p.id === sh.id).end).toMatchObject({ value: '2024' });
    await undone(u, done);
    expect(profile(u).semantic_memory.life.periods).toHaveLength(1);
    expect(profile(u).semantic_memory.life.periods[0].end).toBeNull();
  });

  it('那一段里有标了「不让 AI 提起」的人：整段不给模型', async () => {
    const u = x.newUser();
    const who = person(u, '老周', { ai_excluded: true });
    const p = add(u, { kind: 'partner', label: '和老周在一起', start: '2015', end: '2018', entity_ids: [who.id] });
    const lived = add(u, { kind: 'cohabit', label: '老周', start: '2016', end: '2017' }); // 没连着卡，只写了名字
    add(u, { kind: 'school', label: '工业设计', start: '2014', end: '2018' });
    for (const { id } of [p, lived]) expect(await hear(u, '到 2017', { period_id: id })).toMatchObject({ kind: 'unclear', source: 'ai_excluded' });
    const prompt = x.model({ ops: [['m1', 'end', '2017']] });
    expect((await hear(u, '到 2017', { page: 'periods' })).ops).toMatchObject([{ title: '工业设计', set: { end: { value: '2017' } } }]);
    expect(prompt()).not.toContain('老周');
  });

  it('住在哪改了名字，城跟着改；另说过城市的不动', async () => {
    const u = x.newUser();
    const [a, b] = [add(u, { kind: 'residence', label: '上海', start: '2010', end: '2012', place: { name: '上海' } }), add(u, { kind: 'residence', label: '外婆家', start: '2005', end: '2009', place: { name: '绍兴' } })];
    x.model({ ops: [['m1', 'label', '苏州']] });
    expect((await hear(u, '不是上海，是苏州', { period_id: a.id })).ops).toMatchObject([{ set: { label: '苏州', place: { name: '苏州' } }, before: { label: '上海', place: { name: '上海' } } }]);
    x.model({ ops: [['m1', 'label', '老宅']] });
    expect((await hear(u, '叫老宅', { period_id: b.id })).ops[0].set).toEqual({ label: '老宅' });
  });

  it('开着的那一段：改到哪年、和谁住、删掉；已经有的那段不另加', async () => {
    const u = x.newUser();
    const who = person(u, '江屿');
    const p = add(u, { kind: 'cohabit', label: '和朋友合住', start: '2020', end: '2022' });
    x.model({ ops: [['m1', 'end', '2021-06'], ['m1', 'with', '江屿']] });
    const r = await hear(u, '到 21 年 6 月，和江屿', { period_id: p.id });
    expect(r).toMatchObject({ confirm: false, ops: [{ op: 'period.put', period_id: p.id, title: '和朋友合住', set: { end: { value: '2021-06' }, entity_ids: [who.id] }, before: { end: { value: '2022' }, entity_ids: [] }, names: { [who.id]: '江屿' } }] });
    await undone(u, await runs(u, r.ops));
    x.model({ ops: [['m1', 'drop', '']] });
    const drop = await hear(u, '删掉这段', { period_id: p.id });
    expect(drop).toMatchObject({ confirm: false, ops: [{ op: 'period.drop', period_id: p.id }] });
    const done = await runs(u, drop.ops);
    expect(profile(u).semantic_memory.life.periods).toEqual([]);
    await undone(u, done);
    expect(profile(u).semantic_memory.life.periods).toMatchObject([{ id: p.id, end: { value: '2022' } }]);
    x.model({ ops: [['new1', 'kind', 'cohabit'], ['new1', 'label', '和朋友合住'], ['new1', 'start', '2020'], ['new1', 'end', '2023']] });
    expect((await hear(u, '2020 到 2023 和朋友合住', { page: 'periods' })).ops).toMatchObject([{ period_id: p.id, set: { end: { value: '2023' } } }]);
  });

  it('和谁说错了：换成另一个人，名字里写着他的跟着换，另说叫什么的照他说的；只说不是和谁，就空着；撤了都回来', async () => {
    const u = x.newUser();
    const [jy, sy] = [person(u, '江屿'), person(u, '沈遥$&')];
    const p = add(u, { kind: 'cohabit', label: '和江屿住在一起', start: '2024', entity_ids: [jy.id] });
    const swapped = [['m1', 'with', '沈遥$&'], ['m1', 'without', '江屿']];
    const now = () => profile(u).semantic_memory.life.periods.map(({ label, entity_ids }) => ({ label, entity_ids }));
    x.model({ ops: swapped });
    const r = await hear(u, '不是和江屿，是和沈遥', { period_id: p.id });
    expect(r).toMatchObject({ kind: 'ops', confirm: false, ops: [{ set: { label: '和沈遥$&住在一起', entity_ids: [sy.id] }, before: { label: '和江屿住在一起', entity_ids: [jy.id] } }] });
    const done = await runs(u, r.ops);
    expect(now()).toEqual([{ label: '和沈遥$&住在一起', entity_ids: [sy.id] }]);
    await undone(u, done);
    x.model({ ops: [...swapped, ['m1', 'label', '阳光公寓']] });
    expect((await hear(u, '不是和江屿，是和沈遥，叫阳光公寓', { period_id: p.id })).ops[0].set).toEqual({ label: '阳光公寓', entity_ids: [sy.id] });
    x.model({ ops: [['m1', 'with', '沈遥$&']] });
    expect((await hear(u, '沈遥也在', { period_id: p.id })).ops[0].set).toEqual({ entity_ids: [jy.id, sy.id] });
    x.model({ ops: [['m1', 'without', '江屿']] });
    const alone = await hear(u, '不是和江屿', { period_id: p.id });
    expect(alone.ops[0].set).toEqual({ entity_ids: [] });
    const cleared = await runs(u, alone.ops);
    expect(now()).toEqual([{ label: '和江屿住在一起', entity_ids: undefined }]);
    await undone(u, cleared);
    expect(now()).toEqual([{ label: '和江屿住在一起', entity_ids: [jy.id] }]);
    // 名字里没写着他的、一次拿掉两位的：名字不动
    const lived = (label, start, ...who) => add(u, { kind: 'cohabit', label, start, end: start, entity_ids: who.map((w) => w.id) }).id;
    x.model({ ops: swapped });
    expect((await hear(u, '不是和江屿，是和沈遥', { period_id: lived('阳光公寓', '2010', jy) })).ops[0].set).toEqual({ entity_ids: [sy.id] });
    x.model({ ops: [...swapped, ['m1', 'without', '老周']] });
    expect((await hear(u, '不是和他们俩，是和沈遥', { period_id: lived('和江屿、老周合租', '2008', jy, person(u, '老周')) })).ops[0].set).toEqual({ entity_ids: [sy.id] });
  });
});

describe('会的', () => {
  it('说一声就加上，归哪一面模型先放；能改到别的面、能说不算；已经在那一面的不重复加', async () => {
    const u = x.newUser();
    Mem.updateProfile(u, { semantic_memory: { dimensions: { career: { skills: ['写需求'] } } } });
    x.model({ ops: [['new1', 'skill', '弹吉他'], ['new1', 'dimension', 'hobby']] });
    const r = await hear(u, '我会弹吉他', { page: 'skills' });
    expect(r).toMatchObject({ kind: 'ops', confirm: false, ops: [{ op: 'skill.set', label: '弹吉他', dimension: 'hobby', before: { dimension: null } }] });
    await runs(u, r.ops);
    const prompt = x.model({ ops: [['m2', 'dimension', 'growth']] });
    const moved = await hear(u, '吉他算学习', { page: 'skills' });
    expect(prompt()).toContain('{"a":"m2","label":"弹吉他","dimension":"hobby"}');
    expect(moved.ops).toEqual([{ op: 'skill.set', label: '弹吉他', dimension: 'growth', before: { dimension: 'hobby' }, title: '弹吉他' }]);
    x.model({ ops: [['m1', 'dimension', 'none']] });
    const off = await hear(u, '写需求不算', { page: 'skills' });
    expect(off.ops).toMatchObject([{ label: '写需求', dimension: null, before: { dimension: 'career' } }]);
    await undone(u, await runs(u, off.ops));
    x.model({ ops: [['new1', 'skill', '写需求'], ['new1', 'dimension', 'career']] });
    expect(await hear(u, '我会写需求', { page: 'skills' })).toMatchObject({ kind: 'unclear' });
    // 改叫别的：原来那一项收掉，两笔一起给他看；说过不算的不再列给模型
    x.model({ ops: [['m1', 'skill', '写产品文档']] });
    const named = await hear(u, '写需求应该叫写产品文档', { page: 'skills' });
    expect(named).toMatchObject({ confirm: true, ops: [{ label: '写需求', dimension: null, before: { dimension: 'career' } }, { label: '写产品文档', dimension: 'career', before: { dimension: null } }] });
    await runs(u, named.ops);
    const after = x.model({ kind: 'ask' });
    await hear(u, '我会什么', { page: 'skills' });
    expect(after()).toContain('写产品文档');
    expect(after()).not.toContain('"写需求"');
  });
});

describe('基础事实', () => {
  const at = { page: 'basics' };
  const basics = (u) => profile(u).core_identity;

  it('一句话三样：先给单子；私密的标出来；点头才存，撤回去一样不剩', async () => {
    const u = x.newUser();
    x.model({ ops: [['m1', 'birth', '1996-03'], ['m1', 'hometown', '成都'], ['m1', 'location', '上海'], ['m1', 'family', '小满（女儿）、阿橘（猫）'], ['m1', 'marital', 'married']] });
    const r = await hear(u, '96 年 3 月生在成都，现在住上海，结婚了，家里有女儿小满和猫阿橘', at);
    expect(r).toMatchObject({ kind: 'ops', confirm: true, ops: [
      { op: 'basics.set', field: 'location', value: '上海', before: null },
      { field: 'birth', value: { value: '1996-03', precision: 'month' }, private: true }, { field: 'hometown', value: { name: '成都' } },
      { field: 'marital', value: 'married', private: true }, { field: 'family', value: [{ name: '小满', relation: '女儿' }, { name: '阿橘', relation: '猫' }] },
    ] });
    expect(r.ops.filter((o) => o.private)).toHaveLength(2);
    expect(basics(u).location ?? null).toBeNull();
    const done = await runs(u, r.ops);
    expect(basics(u)).toMatchObject({ location: '上海', basics: { birth: { value: '1996-03' }, hometown: { name: '成都' }, marital: 'married' } });
    await undone(u, done);
    expect(basics(u).basics?.birth ?? null).toBeNull();
  });

  it('家里有谁：连着哪张卡的还连着；原样抄回来不算改；清空了就是一个都没有', async () => {
    const u = x.newUser();
    const girl = person(u, '小满');
    Mem.updateProfile(u, { core_identity: { basics: { family: [{ name: '小满', relation: '女儿', entity_id: girl.id }] } } });
    const family = () => basics(u).basics.family;
    const prompt = x.model({ ops: [['m1', 'family', '小满（女儿）、阿橘（猫）']] });
    const r = await hear(u, '家里还有一只猫叫阿橘', at);
    expect(prompt()).toContain('"family":[{"name":"小满","relation":"女儿"}]');
    expect(r).toMatchObject({ kind: 'ops', ops: [{ op: 'basics.set', field: 'family', value: [{ name: '小满', relation: '女儿', entity_id: girl.id }, { name: '阿橘', relation: '猫' }] }] });
    const done = await runs(u, r.ops);
    expect(family()).toEqual([{ name: '小满', relation: '女儿', entity_id: girl.id }, { name: '阿橘', relation: '猫' }]);
    await undone(u, done);
    // 只说了名字的，原来是谁也还在；顺序照原来的
    x.model({ ops: [['m1', 'family', '小满'], ['m1', 'call_me', '阿远']] });
    expect((await hear(u, '叫我阿远', at)).ops.map((o) => o.field)).toEqual(['call_me']);
    x.model({ ops: [['m1', 'family', 'none']] });
    await runs(u, (await hear(u, '家里没别人了', at)).ops);
    expect(family()).toEqual([]);
  });

  it('名单里有一位标了不让 AI 提起：名字不进提示词，存的时候他还在；两页都一样', async () => {
    for (const page of ['basics', 'portrait']) {
      const u = x.newUser();
      const bro = person(u, '林川', { ai_excluded: true });
      person(u, '老周', { ai_excluded: true, aliases: ['周叔'] });
      const siblings = [{ name: '川哥', relation: '哥哥', entity_id: bro.id }, { name: '林晚', relation: '姐姐' }];
      Mem.updateProfile(u, { core_identity: { basics: { siblings, family: [{ name: '周叔', relation: '舅舅' }] } } });
      const prompt = x.model({ ops: [['m1', 'siblings', '林晚（姐姐）、林知夏（妹妹）']] });
      const r = await hear(u, '还有个妹妹叫林知夏', { page });
      expect(prompt()).toContain('"siblings":[{"name":"林晚","relation":"姐姐"}]');
      for (const secret of ['川哥', '哥哥', '周叔', '舅舅', '老周', bro.id]) expect(prompt(), secret).not.toContain(secret);
      const done = await runs(u, r.ops);
      expect(basics(u).basics.siblings).toEqual([...siblings, { name: '林知夏', relation: '妹妹' }]);
      await undone(u, done);
      // 说没有了：清的是看得见的那几位
      x.model({ ops: [['m1', 'siblings', 'none'], ['m1', 'family', 'none']] });
      const none = await hear(u, '姐姐也不算了', { page });
      expect(none.ops.map((o) => [o.field, o.value])).toEqual([['siblings', [siblings[0]]]]);
    }
  });

  it('说了从什么时候：写成一段住处，上一段收住；没说又正住在别处：先问，别的几样照给', async () => {
    const u = x.newUser();
    const sh = Mem.savePeriod(u, { kind: 'residence', label: '上海', start: '2018', place: { name: '上海' } });
    x.model({ ops: [['m1', 'location', '无锡'], ['m1', 'profession', '产品设计'], ['m1', 'location_since', '2026-09']] });
    const r = await hear(u, '我在无锡，做产品设计，九月搬过来的', at);
    expect(r).toMatchObject({ kind: 'ops', confirm: true, ops: [
      { op: 'period.put', field: 'location', set: { kind: 'residence', label: '无锡', place: { name: '无锡' }, start: { value: '2026-09' } }, also: [{ period_id: sh.id, title: '上海', end: { value: '2026' } }] },
      { op: 'basics.set', field: 'profession', value: '产品设计' },
    ] });
    await undone(u, await runs(u, r.ops));
    x.model({ ops: [['m1', 'location', '无锡'], ['m1', 'profession', '产品设计']] });
    expect(await hear(u, '我在无锡，做产品设计', at)).toMatchObject({ kind: 'needs', needs: [{ field: 'location', label: '无锡', text: '什么时候搬到无锡的？' }], ops: [{ op: 'basics.set', field: 'profession' }] });
    // 是原来写错了：改那一段的名字，不当搬家
    x.model({ ops: [['m1', 'location', '苏州'], ['m1', 'location_since', 'same']] });
    expect((await hear(u, '不是上海，是苏州', at)).ops).toMatchObject([{ op: 'period.put', period_id: sh.id, set: { label: '苏州', place: { name: '苏州' } }, before: { label: '上海', place: { name: '上海' } } }]);
    // 还是那座城，说的是从哪年起
    x.model({ ops: [['m1', 'location', '上海'], ['m1', 'location_since', '2017']] });
    expect((await hear(u, '我 2017 年就在上海了', at)).ops).toMatchObject([{ period_id: sh.id, set: { start: { value: '2017' } } }]);
  });

  it('不做了：开着的那段到这个月为止；没有那一段的清掉那一格；写不成的那一样不要，别的照给', async () => {
    const u = x.newUser();
    const job = Mem.savePeriod(u, { kind: 'work', label: '设计工作室', start: '2023' });
    x.model({ ops: [['m1', 'profession', 'none']] });
    expect((await hear(u, '现在没在上班', at)).ops).toMatchObject([{ op: 'period.put', period_id: job.id, set: { end: { value: '2026-12' } } }]);
    const v = x.newUser();
    Mem.updateProfile(v, { core_identity: { profession: '老师', basics: { gender: '女' } } });
    x.model({ ops: [['m1', 'profession', 'none'], ['m1', 'birth', '下个月'], ['m1', 'gender', 'none']] });
    const r = await hear(v, '不当老师了', at);
    expect(r.ops.map((o) => [o.field, o.value, o.before])).toEqual([['profession', null, '老师'], ['gender', null, 'female']]);
    await undone(v, await runs(v, r.ops));
    expect(basics(v)).toMatchObject({ profession: '老师', basics: { gender: 'female' } });
  });

  it('三种语言都问得出来', async () => {
    for (const [language, text] of [['en', 'When did you move to Wuxi?'], ['ja', 'Wuxiにはいつ引っ越しましたか？']]) {
      const u = x.newUser({ language });
      Mem.savePeriod(u, { kind: 'residence', label: 'Shanghai', start: '2018' });
      x.model({ ops: [['m1', 'location', 'Wuxi']] });
      expect((await hear(u, 'I live in Wuxi', at)).needs[0].text).toBe(text);
    }
  });
});
