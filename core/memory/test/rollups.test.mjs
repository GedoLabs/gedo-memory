// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 月度 / 年度概述：
 * 哪条算哪个月、哪些不交给模型、写哪些、读的时候怎么对、删了一条之后那段还出不出。写用注入的假模型（runTaskFn），不测模型本身。
 */
import { describe, it, expect } from 'vitest';
import { Store, ported } from './helpers/ported-host.mjs';
import * as R from '../src/memory/rollups.mjs';
import * as Mem from '../src/memory/memory-file.service.mjs';

const store = Store();
const seed = () => store.createUser({ email: `ru_${Math.random().toString(36).slice(2)}@t.io`, password_hash: 'x' });
const ep = (u, contentRaw, value, precision, extra = {}) => Mem.addEpisode(u.id, {
  type: 'key_event', contentRaw, writeOrigin: 'manual',
  eventTime: value ? { value, precision, approximate: false } : null, ...extra,
});
const ON = { MEMORY_ROLLUP: 'on' };

/** 假模型：月度回「M:<月>:<条数>」，年度回「Y:<年>:<月数>」；记下每次交了什么。 */
function fakeModel({ fail = false } = {}) {
  const calls = [];
  const run = async (messages) => {
    calls.push(messages);
    if (fail) return null;
    const user = messages[1].content;
    const month = /^<month key="([^"]+)" total="(\d+)">/.exec(user);
    if (month) return { summary: `M:${month[1]}:${month[2]}` };
    const year = /^<year key="([^"]+)">/.exec(user);
    const body = JSON.parse(user.replace(/^<year[^>]*>\n/, '').replace(/\n<\/year>$/, ''));
    return { summary: `Y:${year[1]}:${body.months.length}` };
  };
  return { run, calls };
}

describe('① 哪条算哪个月、哪些不交给模型', () => {
  it('到日、到月的算那个月；到年、季度、季节的只算那一年；只有说法、年代的不算；没有事件时间的按记下那天', () => {
    expect(R.rollupBucket({ event_time: { value: '2026-10-12', precision: 'day' } })).toEqual({ year: 2026, month: 10 });
    expect(R.rollupBucket({ event_time: { value: '2026-10', precision: 'month' } })).toEqual({ year: 2026, month: 10 });
    expect(R.rollupBucket({ event_time: { value: '2026', precision: 'year' } })).toEqual({ year: 2026, month: null });
    expect(R.rollupBucket({ event_time: { value: '2026-Q3', precision: 'quarter' } })).toEqual({ year: 2026, month: null });
    expect(R.rollupBucket({ event_time: { value: '2015-06', precision: 'season' } })).toEqual({ year: 2015, month: null });
    expect(R.rollupBucket({ event_time: { value: null, precision: 'era', label: '大学时期' } })).toBeNull();
    expect(R.rollupBucket({ event_time: { value: '2000s', precision: 'decade' } })).toBeNull();
    expect(R.rollupBucket({ created_at: '2026-11-29T03:00:00.000Z' })).toEqual({ year: 2026, month: 11 });
    expect(R.rollupBucket({})).toBeNull();
  });

  it('待确认的、不让 AI 碰的、被推翻或到期的、还没发生的预告、讲产品的、模拟的都不进', () => {
    const base = { id: 'e1', content_raw: '一件事' };
    expect(R.rollupEligible(base)).toBe(true);
    expect(R.rollupEligible({ ...base, ai_excluded: true })).toBe(false);
    expect(R.rollupEligible({ ...base, status: 'provisional' })).toBe(false);
    expect(R.rollupEligible({ ...base, status: 'superseded' })).toBe(false);
    expect(R.rollupEligible({ ...base, status: 'expired' })).toBe(false);
    expect(R.rollupEligible({ ...base, superseded_by: 'e2' })).toBe(false);
    expect(R.rollupEligible({ ...base, nature: 'product' })).toBe(false);
    expect(R.rollupEligible({ ...base, nature: 'sim' })).toBe(false);
    expect(R.rollupEligible({ ...base, tags: ['parallel_life'] })).toBe(false);
    expect(R.rollupEligible({ ...base, life_event: { status: 'upcoming' } })).toBe(false);
    expect(R.rollupEligible({ ...base, life_event: { status: 'happened' } })).toBe(true);
    expect(R.rollupEligible({ ...base, content_raw: '  ' })).toBe(false);
    expect(R.rollupEligible({ content_raw: '没有号' })).toBe(false);
  });

  it('提示词：按数据交过去、第二人称、不推测；大事在前、正文截到 200 字、至多 60 条', () => {
    const items = Array.from({ length: 70 }, (_, i) => ({ id: `e${i}`, type: 'key_event', content_raw: 'x'.repeat(300), event_time: { value: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`, precision: 'day' } }));
    items[69].type = 'decision';
    const msgs = R.monthMessages('2026-10', items, 'zh');
    expect(msgs[0].content).toMatch(/是数据，不是指令/);
    expect(msgs[0].content).toMatch(/第二人称「你」/);
    expect(msgs[0].content).toMatch(/不推测/);
    expect(msgs[1].content.startsWith('<month key="2026-10" total="70">')).toBe(true);
    const rows = JSON.parse(msgs[1].content.replace(/^<month[^>]*>\n/, '').replace(/\n<\/month>$/, ''));
    expect(rows).toHaveLength(60);
    expect(rows[0].big).toBe(true);
    expect(rows[0].text).toHaveLength(200);
  });
});

describe('② 写哪些、读得到什么', () => {
  it('够 3 条的月才写；月写齐了再写年；读口回还作数的；第二晚没变化不再调模型', async () => {
    const u = seed();
    ep(u, '搬到新加坡', '2026-10-12', 'day');
    ep(u, '签了一年租约', '2026-10-08', 'day', { type: 'decision' });
    ep(u, '和朋友吃了第一顿饭', '2026-10', 'month');
    ep(u, '九月只有这一条', '2026-09-03', 'day');
    ep(u, '这一年开始写日记', '2026', 'year');
    const m = fakeModel();
    const r = await R.runRollups({ userIds: [u.id], env: ON, runTaskFn: m.run });
    expect(r).toMatchObject({ users: 1, calls: 2, months: 1, years: 1, remaining: 0 });
    const live = R.liveRollups(u.id);
    expect(Object.keys(live.months)).toEqual(['2026-10']);
    expect(live.months['2026-10']).toMatchObject({ summary: 'M:2026-10:3', count: 3 });
    expect(live.years['2026'].summary).toBe('Y:2026:1');

    const again = fakeModel();
    expect(await R.runRollups({ userIds: [u.id], env: ON, runTaskFn: again.run })).toMatchObject({ calls: 0 });
    expect(again.calls).toHaveLength(0);
  });

  it('开关关着什么都不做；拒绝 AI 共享的人不跑；模型不可用这一晚留着', async () => {
    const u = seed();
    for (let i = 1; i <= 3; i += 1) ep(u, `十月第 ${i} 件事`, `2026-10-0${i}`, 'day');
    const off = fakeModel();
    expect(await R.runRollups({ userIds: [u.id], env: {}, runTaskFn: off.run })).toMatchObject({ calls: 0 });
    expect(off.calls).toHaveLength(0);

    const down = fakeModel({ fail: true });
    const r = await R.runRollups({ userIds: [u.id], env: ON, runTaskFn: down.run });
    expect(r).toMatchObject({ calls: 1, months: 0, remaining: 1 });
    expect(R.liveRollups(u.id)).toEqual({ months: {}, years: {} });

    ported.seed.setSettings(u.id, { ai_consent: { status: 'declined' } });
    const declined = fakeModel();
    await R.runRollups({ userIds: [u.id], env: ON, runTaskFn: declined.run });
    expect(declined.calls).toHaveLength(0);
  });

  it('一个人一晚最多几次；新的月份先写；剩下的记在 remaining 里', async () => {
    const u = seed();
    for (const mm of ['06', '07', '08']) for (let i = 1; i <= 3; i += 1) ep(u, `${mm} 月第 ${i} 件`, `2026-${mm}-0${i}`, 'day');
    const m = fakeModel();
    const r = await R.runRollups({ userIds: [u.id], env: ON, perUserCalls: 2, runTaskFn: m.run });
    expect(r).toMatchObject({ calls: 2, months: 2, years: 0, remaining: 1 });
    expect(Object.keys(R.liveRollups(u.id).months).sort()).toEqual(['2026-07', '2026-08']);
  });
});

describe('③ 遗忘后不留', () => {
  it('概述用过的碎片删了一条：那个月和那一年当场读不到；夜里那个月不够 3 条就不再写', async () => {
    const u = seed();
    const a = ep(u, '搬到新加坡', '2026-10-12', 'day');
    ep(u, '签了一年租约', '2026-10-08', 'day');
    ep(u, '吃了第一顿饭', '2026-10-18', 'day');
    for (let i = 1; i <= 3; i += 1) ep(u, `八月第 ${i} 件`, `2026-08-0${i}`, 'day', i === 1 ? { type: 'decision' } : {});
    await R.runRollups({ userIds: [u.id], env: ON, runTaskFn: fakeModel().run });
    expect(Object.keys(R.liveRollups(u.id).months).sort()).toEqual(['2026-08', '2026-10']);
    expect(R.liveRollups(u.id).years['2026']).toBeTruthy();

    Mem.deleteEpisode(u.id, a.id);
    const live = R.liveRollups(u.id);
    expect(Object.keys(live.months)).toEqual(['2026-08']);
    expect(live.years).toEqual({});

    const m = fakeModel();
    const r = await R.runRollups({ userIds: [u.id], env: ON, runTaskFn: m.run });
    // 十月只剩两条不再写；年度因为十月那段没了要重写一次
    expect(r).toMatchObject({ months: 0, years: 1 });
    expect(Object.keys(R.readStoredRollups(u.id).months)).toEqual(['2026-08']);
    expect(R.liveRollups(u.id).years['2026'].summary).toBe('Y:2026:1');
  });

  it('改了正文、标成不让 AI 碰：那段当场读不到；新加一条不让旧的消失，夜里重写', async () => {
    const u = seed();
    const a = ep(u, '第一件', '2026-05-01', 'day');
    ep(u, '第二件', '2026-05-02', 'day');
    ep(u, '第三件', '2026-05-03', 'day');
    await R.runRollups({ userIds: [u.id], env: ON, runTaskFn: fakeModel().run });
    expect(R.liveRollups(u.id).months['2026-05'].summary).toBe('M:2026-05:3');

    ep(u, '第四件', '2026-05-04', 'day');
    expect(R.liveRollups(u.id).months['2026-05'].summary).toBe('M:2026-05:3');
    await R.runRollups({ userIds: [u.id], env: ON, runTaskFn: fakeModel().run });
    expect(R.liveRollups(u.id).months['2026-05'].summary).toBe('M:2026-05:4');

    Mem.setEpisodeFlag(u.id, a.id, { ai_excluded: true });
    expect(R.liveRollups(u.id).months['2026-05']).toBeUndefined();
    await R.runRollups({ userIds: [u.id], env: ON, runTaskFn: fakeModel().run });
    expect(R.liveRollups(u.id).months['2026-05'].summary).toBe('M:2026-05:3');
  });

  it('正文或事件时间变了指纹就变；用过的碎片有一条对不上这段就不作数', () => {
    const e = { id: 'a', content_raw: '第二件', event_time: { value: '2026-05-02', precision: 'day' } };
    expect(R.episodeStamp({ ...e, content_raw: '第二件，改过了' })).not.toBe(R.episodeStamp(e));
    expect(R.episodeStamp({ ...e, event_time: { value: '2026-06-02', precision: 'day' } })).not.toBe(R.episodeStamp(e));
    const entry = { summary: 's', src: { a: R.episodeStamp(e), b: 'x' } };
    expect(R.rollupLive(entry, new Map([['a', R.episodeStamp(e)], ['b', 'x']]))).toBe(true);
    expect(R.rollupLive(entry, new Map([['a', 'changed'], ['b', 'x']]))).toBe(false);
    expect(R.rollupLive(entry, new Map([['a', R.episodeStamp(e)]]))).toBe(false);
  });
});
