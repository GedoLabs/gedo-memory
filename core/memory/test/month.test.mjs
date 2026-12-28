// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一个月记了几件（ops/month.mjs、GET /v1/memory/month；1.0「记忆」图 75、79、80 的数和底下那句）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';
import { memoryMonth } from '../ops/month.mjs';
import * as Mem from '../src/memory/memory-file.service.mjs';
import { Store } from '../src/lib/store.mjs';

const TZ = 'Asia/Shanghai';
const NOW = new Date('2026-12-23T01:41:00Z');           // 上海 12-23 09:41
let seq = 0;
/** 记下的那天 written，说的是 on 那天（没给＝没写哪天）。 */
const ep = (written, { on = null, precision = 'day', dims = [], ...rest } = {}) => ({
  id: `ep_${seq += 1}`, content_raw: 'x', status: 'active', created_at: `${written}T04:00:00Z`, dimensions: dims,
  ...(on ? { event_time: { value: on, precision } } : {}), ...rest,
});
const month = (list, key = '2026-12', opts = {}) => memoryMonth(list, { month: key, timezone: TZ, lang: 'zh', now: NOW, ...opts });
const dec = (n, dim) => ep(`2026-12-${String(n).padStart(2, '0')}`, { dims: dim ? [dim] : [] });
const said = (days, opts = {}) => month(days.map((d) => (Array.isArray(d) ? dec(...d) : dec(d))).concat(opts.more || [ep('2026-10-01')]), opts.key, opts).text;

/** 图 79 那个演示账号：12 月 12 条，11 月从 17 日起 6 条。 */
const DEMO = [[21, 'health'], [19, 'growth'], [17, 'family'], [15, 'social'], [15, 'health'], [13, 'self_realization'], [11, 'career'], [9, 'growth'], [7, 'hobby'], [5, 'finance'], [3, 'family'], [1, 'career']].map(([n, d]) => dec(n, d))
  .concat([17, 18, 19, 23, 25, 29].map((n) => ep(`2026-11-${n}`, { dims: ['career'] })));

describe('图上的数', () => {
  it('概览「这个月记住了 12 件事 / 一共 18 条，从 11 月 17 日开始」，按天那条细带，按年十二根柱子', () => {
    const m = month(DEMO);
    expect(m.recorded).toEqual({ count: 12, since: '2026-11-17' });
    expect([m.month, m.today, m.count, m.total]).toEqual(['2026-12', '2026-12-23', 12, 18]);
    expect(m.days).toHaveLength(11);
    expect(m.days[0]).toEqual({ date: '2026-12-01', count: 1 });
    expect(m.days.find((d) => d.date === '2026-12-15').count).toBe(2);
    expect(m.year).toEqual({ year: 2026, count: 18, months: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 6, 12] });
    expect(m.text).toBe('这个月你记下 12 件事，分在 11 天里。');         // 四面并列，不说哪面多
    expect('dimension' in m).toBe(false);
  });
  it('翻到上个月、去年：数跟着走，不写「这个月」', () => {
    const nov = month(DEMO, '2026-11');
    expect([nov.count, nov.total, nov.dimension]).toEqual([6, 18, { id: 'career', count: 6 }]);
    expect(nov.text).toBe('11 月你记下 6 件事，多半在事业上，26 日到 28 日没记。');   // 17 日才开始用，前面的不算没记
    expect(month([ep('2025-11-03'), ep('2025-11-04')], '2025-11').text).toBe('2025 年 11 月你记下 2 件事，5 日到 30 日没记。');
    expect(month(DEMO, '2026-10')).toMatchObject({ count: 0, days: [], total: 18, recorded: { count: 0, since: '2026-11-17' } });
    expect('text' in month(DEMO, '2026-10')).toBe(false);
  });
  it('一条都没有：没有「从哪天开始」，也没有那一句', () => {
    expect(month([])).toEqual({ month: '2026-12', today: '2026-12-23', timezone: TZ, count: 0, days: [], year: { year: 2026, count: 0, months: Array(12).fill(0) }, total: 0, recorded: { count: 0 } });
  });
});

describe('两种数分开', () => {
  it('今天说了一件小时候的事：「这个月记住了」加一，按天那页不加', () => {
    const before = month(DEMO); const after = month([...DEMO, ep('2026-12-23', { on: '1999', precision: 'year' })]);
    expect([after.recorded.count, after.total]).toEqual([before.recorded.count + 1, before.total + 1]);
    expect([after.count, after.days, after.year]).toEqual([before.count, before.days, before.year]);
  });
  it('说得到月的进那个月、不进哪一天；说得到年的只进那一年；年代、只有说法的哪年都不进', () => {
    const m = month([ep('2026-12-20', { on: '2026-12', precision: 'month' }), ep('2026-12-20', { on: '2026', precision: 'year' }), ep('2026-12-20', { on: '2020s', precision: 'decade' }), ep('2026-12-20', { event_time: { label: '小时候' } })]);
    expect([m.count, m.days, m.year.count, m.year.months[11], m.total]).toEqual([1, [], 2, 1, 4]);
    expect(m.text).toBe('这个月你记下 1 件事。');
  });
  it('还没到的计划不算；过了一个月还没说做没做的，归回它那天；旧版本不算，但「从哪天开始」认它', () => {
    const upcoming = { life_event: { status: 'upcoming' } };
    const m = (rows, key) => month(rows, key).count;
    expect(m([ep('2026-12-20', { on: '2026-12-28', ...upcoming })])).toBe(0);
    expect(m([ep('2026-12-01', { on: '2026-12-05', ...upcoming })])).toBe(0);
    expect(m([ep('2026-11-01', { on: '2026-11-05', ...upcoming })], '2026-11')).toBe(1);
    expect(month([ep('2026-10-02', { status: 'superseded' }), ep('2026-12-20')])).toMatchObject({ count: 1, total: 1, recorded: { count: 1, since: '2026-10-02' } });
  });
  it('日子按账号时区：北京时间 12 月 1 日凌晨记的是 12 月', () => {
    const late = [{ ...ep('2026-11-30'), created_at: '2026-11-30T17:00:00Z' }];
    expect(month(late).days).toEqual([{ date: '2026-12-01', count: 1 }]);
    expect(month(late, '2026-11', { timezone: 'UTC' }).days).toEqual([{ date: '2026-11-30', count: 1 }]);
  });
});

describe('「这个月你……」那一句', () => {
  it('多半（过半）和最多（没过半但比别的都多）分开说；并列、只有一条的不说', () => {
    expect(said([[22, 'health'], [21, 'health'], [20, 'career']])).toMatch(/^这个月你记下 3 件事，多半在健康上/);
    expect(said([[22, 'health'], [21, 'health'], [20, 'career'], [19, 'family'], [18, 'social']])).toMatch(/^这个月你记下 5 件事，健康最多/);
    expect(said([[22, 'health'], [21, 'health'], [20, 'career'], [19, 'career']])).toBe('这个月你记下 4 件事，1 日到 18 日没记。');
    expect(said([[22, 'health']])).toBe('这个月你记下 1 件事，1 日到 21 日没记。');
  });
  it('哪几天没记：一直空到现在、连着空一段、零星两三天、天天都有', () => {
    const upTo = (n, but = []) => Array.from({ length: n }, (_, i) => i + 1).filter((d) => !but.includes(d));
    expect(said(upTo(18))).toBe('这个月你记下 18 件事，18 日以后还没记。');
    expect(said([...upTo(18), 23])).toBe('这个月你记下 19 件事，19 日到 22 日没记。');      // 今天又记了，就不是「还没记」
    expect(said(upTo(22, [5, 6, 7, 8, 9, 15]))).toBe('这个月你记下 16 件事，5 日到 9 日没记。');
    expect(said(upTo(22, [3, 9]))).toBe('这个月你记下 20 件事，3 日、9 日没记。');
    expect(said(upTo(22))).toBe('这个月你记下 22 件事，每天都记了。');                      // 今天还没过完，空着不算
  });
  it('这个月才开始用：前面的日子不算没记；头两天不说这一半', () => {
    expect(said([20, 21, 22], { more: [] })).toBe('这个月你记下 3 件事，每天都记了。');
    expect(said([22, 23], { more: [] })).toBe('这个月你记下 2 件事。');
  });
  it('英文、日文说的是同一件事', () => {
    const rows = [[18, 'career'], [17, 'career'], [16, 'family'], ...Array.from({ length: 15 }, (_, i) => [i + 1, 'career'])];
    expect(said(rows, { lang: 'en' })).toBe('You noted 18 things this month, mostly about your career. Nothing noted since December 18.');
    expect(said(rows, { lang: 'ja' })).toBe('今月は 18 件を記録しました。仕事のことが中心です。18 日のあとは、まだ記録がありません。');
    expect(said([[22, 'health']], { lang: 'en' })).toBe('You noted 1 thing this month. Nothing noted December 1–21.');
    expect(month(DEMO, '2026-12', { lang: 'en' }).text).toBe('You noted 12 things this month. Spread over 11 days.');
    expect(month(DEMO, '2026-12', { lang: 'ja' }).text).toBe('今月は 12 件を記録しました。記録した日が 11 日あります。');
    expect(month(DEMO, '2026-11', { lang: 'en' }).text).toBe('You noted 6 things in November, mostly about your career. Nothing noted November 26–28.');
    expect(month([ep('2025-11-03'), ep('2025-11-04')], '2025-11', { lang: 'ja' }).text).toBe('2025 年 11 月は 2 件を記録しました。5 日から 30 日は記録がありません。');
    const all = Array.from({ length: 22 }, (_, i) => i + 1);
    expect(said(all.filter((d) => ![3, 9, 14].includes(d)), { lang: 'en' })).toBe('You noted 19 things this month. Nothing noted on December 3, 9 or 14.');
    expect(said(all.filter((d) => ![3, 9].includes(d)), { lang: 'ja' })).toBe('今月は 20 件を記録しました。3 日、9 日は記録がありません。');
    expect([said(all, { lang: 'en' }), said(all, { lang: 'ja' })]).toEqual(['You noted 22 things this month. Something every day.', '今月は 22 件を記録しました。毎日記録しています。']);
  });
});

describe('GET /v1/memory/month', () => {
  let t; let route;
  beforeAll(async () => { t = await createRealTestHost(); route = createRoutes(t.host).find((r) => r.path === '/v1/memory/month'); });
  afterAll(() => { unbindHost(); t?.cleanup(); });
  async function get(userId, query = '') {
    let out = ''; let status = 0;
    const res = { writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
    await route.handler({ method: 'GET', headers: {} }, res, { u: new URL(`/v1/memory/month${query}`, 'http://x'), params: {}, user: { id: userId } });
    return { status, body: JSON.parse(out) };
  }
  it('要登录；没给月份是账号时区的这个月；写错了 400；看不到别人的', async () => {
    const u = 'month-u1';
    Store().updateSettings(u, { timezone: TZ, language: 'zh' });
    Mem.addEpisode(u, { type: 'important_info', contentRaw: '第一次跑完 10 公里', source: 'text', writeOrigin: 'manual' });
    expect(route.auth).toBe('user');
    const { status, body } = await get(u);
    expect(status).toBe(200);
    expect(body).toMatchObject({ timezone: TZ, count: 1, total: 1, text: '这个月你记下 1 件事。', recorded: { count: 1, since: body.today } });
    expect(body.month).toBe(body.today.slice(0, 7));
    expect((await get(u, '?month=2020-01')).body.count).toBe(0);
    for (const bad of ['2026-13', '2026', '2026-W01', 'x']) expect(await get(u, `?month=${bad}`)).toEqual({ status: 400, body: { error: 'bad_month' } });
    expect((await get('month-u2')).body).toMatchObject({ count: 0, total: 0 });
  });
});
