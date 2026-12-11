// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 没写年份的「大二那年」落到年份上（src/memory/relative-time.mjs；MEMORY_UNDERSTANDING_LOOP_2026-11 §9「P3 续」、§4.5、§4.6）：
 * 锚点只用你自己给的——你说过这一段哪年开始（先用它），或你认过的出生年 + 那一地的学制；开着的推测不当锚点。
 * 说别人的、有年份的、说的是现在的、地区对不上的、落在将来的，都不算。依据一行三语，照 basisLine 已拍的写法。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Readable } from 'node:stream';
import { inferRelativeTimes, basisLines, relativeOf, stageAnchors, stageYearsFor } from '../src/memory/relative-time.mjs';
import { lookupBackground } from '../src/memory/background.mjs';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';
import { createApi } from '../api.mjs';
import * as Mem from '../src/memory/memory-file.service.mjs';

const NOW = new Date('2026-11-28T00:00:00Z');
let n = 0;
const ep = (content_raw, extra = {}) => ({ id: `r${++n}`, content_raw, created_at: '2026-01-01T00:00:00Z', ...extra });
const label = (l) => ({ event_time: { value: null, label: l, precision: 'era', approximate: true } });
const span = (x) => (x ? [x.value, x.end?.value ?? null, x.precision] : null);
const one = (e, opts = {}) => inferRelativeTimes({ episodes: [e, ...(opts.more || [])], now: NOW, ...opts })[e.id];

describe('认哪些说法', () => {
  it('读第几年：抽取给了时间说法就算；没给的要带「那年 / 的时候 / in my …」；「我在读大三」「I\'m a junior」是现在，不算', () => {
    expect(relativeOf(ep('去日本交换了一学期', label('大二那年')))).toEqual({ kind: 'grade', key: 'university.start', n: 2 });
    expect(relativeOf(ep('高三的时候每天自习到十点'))).toEqual({ kind: 'grade', key: 'high.start', n: 3 });
    expect(relativeOf(ep('In my junior year of college I studied abroad'))).toEqual({ kind: 'grade', key: 'university.start', n: 3 });
    expect(relativeOf(ep('大学2年の時に初めて海外へ行った'))).toEqual({ kind: 'grade', key: 'university.start', n: 2 });
    expect(relativeOf(ep('Primary 3 的时候学会了游泳'))).toEqual({ kind: 'grade', key: 'primary.start', n: 3, regions: ['SG'] });
    expect(relativeOf(ep('我在读大三'))).toBeNull();
    expect(relativeOf(ep("I'm a junior in college now"))).toBeNull();
    expect(relativeOf(ep('我大三'))).toBeNull();
  });

  it('那一年：只认带「那年 / the year I / した年」的；「上大学的时候」是那几年，不算', () => {
    expect(relativeOf(ep('大学毕业那年去了深圳'))).toEqual({ kind: 'event', key: 'university.end' });
    expect(relativeOf(ep('上大学那年第一次坐飞机'))).toEqual({ kind: 'event', key: 'university.start' });
    expect(relativeOf(ep('服役那年认识了他'))).toEqual({ kind: 'event', key: 'service.start' });
    expect(relativeOf(ep('The year I graduated from college, I moved to Austin'))).toEqual({ kind: 'event', key: 'university.end' });
    expect(relativeOf(ep('大学を卒業した年に上京した'))).toEqual({ kind: 'event', key: 'university.end' });
    expect(relativeOf(ep('上大学的时候很喜欢打篮球'))).toBeNull();
  });

  it('不归这里：有年份的（哪怕两个）、碎片自己有时间的、说别人的', () => {
    expect(relativeOf(ep('2010 年大三那年去了日本'))).toBeNull();
    expect(relativeOf(ep('2008 到 2012 年在厦门读书，大二那年去了日本'))).toBeNull();
    expect(relativeOf(ep('大二那年去了日本', { event_time: { value: '2009', precision: 'year' } }))).toBeNull();
    expect(relativeOf(ep('我女儿大二那年去了日本'))).toBeNull();
    expect(relativeOf(ep('大二那年去了日本', { subject: { name: '小林' } }))).toBeNull();
  });
});

describe('① 你认过的出生年 + 那一地的学制', () => {
  const daer = () => ep('去日本交换了一学期', { ...label('大二那年'), place: { country: 'CN', city: 'Xiamen' } });
  it('中国大陆 9 月开学：出生到月分得清是哪一学年；只到年是相邻两学年', () => {
    expect(span(one(daer(), { birth: '1990-03' }))).toEqual(['2009-09', '2010-08', 'month']);
    expect(span(one(daer(), { birth: '1990-10' }))).toEqual(['2010-09', '2011-08', 'month']);
    expect(span(one(daer(), { birth: '1990' }))).toEqual(['2009-09', '2011-08', 'month']);
    expect(one(daer(), { birth: { value: '1990-03', precision: 'month' } }).basis).toEqual({
      anchor: 'birth', region: 'CN', key: 'university.start', n: 2, birth: '1990', grade: 'estimated', as_of: '2026-11',
    });
  });

  it('四地：新加坡 1 月开学是那一年；美国、日本按学年（日本 4 月）', () => {
    expect(span(one(ep('Primary 3 的时候在新加坡学会了游泳'), { birth: '1995' }))).toEqual(['2004', null, 'year']);
    expect(span(one(ep('In my junior year of college in New York I interned at a bank'), { birth: '1994-05' }))).toEqual(['2014-09', '2015-08', 'month']);
    expect(span(one(ep('大学2年の時に東京で一人暮らしを始めた'), { birth: '1995-02' }))).toEqual(['2014-04', '2015-03', 'month']);
  });

  it('那一年：「大学毕业那年」「服役那年」按岁数算到年', () => {
    expect(span(one(ep('大学毕业那年在深圳找到了第一份工作'), { birth: '1990-03' }))).toEqual(['2012', null, 'year']);
    expect(span(one(ep('大学毕业那年在深圳找到了第一份工作'), { birth: '1990' }))).toEqual(['2012', '2013', 'year']);
    // 「去了深圳」：深圳是去处，在哪上的学说不准，不落
    expect(one(ep('大学毕业那年去了深圳'), { birth: '1990' })).toBeUndefined();
    expect(span(one(ep('服役那年在新加坡认识了他'), { birth: '1995' }))).toEqual(['2013', null, 'year']);
    // 新加坡上大学男女差两年：两头都包进去
    expect(span(one(ep('上大学那年在新加坡搬进了宿舍'), { birth: '1995' }))).toEqual(['2014', '2016', 'year']);
  });

  it('在哪一地：句子里的地点 → 那几年的住处时期 → 长大的地方；都对不上、或不在表里的地区不落', () => {
    const p = ep('高三的时候每天自习到十点');
    expect(one(p, { birth: '1995' })).toBeUndefined();
    const sg = [{ kind: 'residence', place: { name: '新加坡', country: 'SG' }, start: { value: '1995' }, end: null }];
    // 新加坡没有「高中」那一格：落不了；换成读小学的说法就落在新加坡
    expect(one(p, { birth: '1995', periods: sg })).toBeUndefined();
    expect(span(one(ep('小学三年级的时候养了一只猫'), { birth: '1995', periods: sg }))).toEqual(['2004', null, 'year']);
    expect(span(one(p, { birth: '1990-03', home: ['厦门'] }))).toEqual(['2007-09', '2008-08', 'month']);
    // 「去日本交换」：日本是去处，在厦门上的学
    expect(span(one(ep('大二那年去日本交换了一学期，那时在厦门大学读书'), { birth: '1990-03' }))).toEqual(['2009-09', '2010-08', 'month']);
    expect(span(one(ep('大二那年去日本交换了一学期'), { birth: '1990-03', home: ['厦门'] }))).toEqual(['2009-09', '2010-08', 'month']);
    // 在伦敦：不在表里的地区不落，也不退回长大的地方
    expect(one(ep('在伦敦读大二的时候学会了做饭'), { birth: '1990', home: ['厦门'] })).toBeUndefined();
    // 两地的住处时期都对得上：拿不准，不落
    const both = [...sg, { kind: 'residence', place: { name: '厦门', country: 'CN' }, start: { value: '1990' }, end: null }];
    expect(one(ep('小学三年级的时候养了一只猫'), { birth: '1995', periods: both })).toBeUndefined();
  });

  it('没有出生年、也没有说过入学那年：不落（开着的推测不当锚点，这里根本不收）；落在将来的不出', () => {
    expect(inferRelativeTimes({ episodes: [ep('大二那年去了日本，在厦门读书')], now: NOW })).toEqual({});
    expect(one(ep('大二那年去了日本，在厦门读书'), { birth: '2010' })).toBeUndefined();
  });
});

describe('② 你说过这一段哪年开始', () => {
  it('「2008 年考上了厦门大学」→「大二那年」＝2009-09 到 2010-08，不用岁数；和出生年都有时先用它', () => {
    const said = ep('2008 年考上了厦门大学');
    const d = ep('去日本交换了一学期', label('大二那年'));
    const x = one(d, { more: [said] });
    expect(span(x)).toEqual(['2009-09', '2010-08', 'month']);
    expect(x.basis).toEqual(expect.objectContaining({ anchor: 'said', region: 'CN', key: 'university.start', n: 2, said: { key: 'university.start', year: 2008 }, said_id: said.id }));
    // 出生年说的是 1990（会是相邻两学年）：先用你说过的入学年
    expect(span(one(d, { more: [said], birth: '1990' }))).toEqual(['2009-09', '2010-08', 'month']);
    // 「上大学那年」就是那一年
    expect(span(one(ep('上大学那年第一次坐飞机'), { more: [said] }))).toEqual(['2008', null, 'year']);
  });

  it('「2010 年在厦门读大三」也是锚点（倒推入学那年）；几句对不上就不用，退回出生年', () => {
    const a = stageAnchors([ep('2010 年在厦门读大三', { event_time: { value: '2010-10', precision: 'month' } })], [], 2026);
    expect(a['university.start']).toEqual(expect.objectContaining({ starts: [2008], region: 'CN', said: { key: 'university.start', year: 2010, n: 3 } }));
    const clash = [ep('2008 年考上了厦门大学'), ep('2011 年考上了厦门大学')];
    expect(stageAnchors(clash, [], 2026)['university.start']).toBeUndefined();
    const d = ep('去日本交换了一学期', label('大二那年'));
    expect(one(d, { more: clash, birth: '1990-03', home: ['厦门'] }).basis.anchor).toBe('birth');
  });
});

describe('依据那一行（三语）', () => {
  it('出生年：「你 1990 年出生；中国大陆一般 18 岁上大学」；新加坡上大学男女两个岁数都说', () => {
    const b = { anchor: 'birth', region: 'CN', key: 'university.start', n: 2, birth: '1990' };
    expect(basisLines(b, 'zh')).toEqual(['你 1990 年出生；中国大陆一般 18 岁上大学']);
    expect(basisLines(b, 'en')).toEqual(['You were born in 1990; in mainland China, people usually start university at 18']);
    expect(basisLines(b, 'ja')).toEqual(['1990 年生まれとのこと。中国本土ではふつう 18 歳で大学に入学']);
    const sg = { anchor: 'birth', region: 'SG', key: 'university.start', birth: '1995' };
    expect(basisLines(sg, 'zh')).toEqual(['你 1995 年出生；新加坡一般女生 19 岁、男生服役后 21 岁上大学']);
    expect(basisLines({ anchor: 'birth', region: 'SG', key: 'service.start', birth: '1995' }, 'en')).toEqual(['You were born in 1995; in Singapore, people usually start National Service at 18']);
    expect(basisLines({ anchor: 'birth', region: 'SG', key: 'high.end', birth: '1995' }, 'ja')).toEqual(['1995 年生まれとのこと。シンガポールではふつう 18 歳で A レベル試験を終える']);
  });

  it('你说过的入学年：「你说 2008 年上大学」「你说 2010 年读大学 3 年级」；认不出回 []', () => {
    const s = { anchor: 'said', region: 'CN', key: 'university.start', said: { key: 'university.start', year: 2008 } };
    expect(basisLines(s, 'zh')).toEqual(['你说 2008 年上大学']);
    expect(basisLines(s, 'en')).toEqual(['You said you started university in 2008']);
    expect(basisLines(s, 'ja')).toEqual(['2008 年に大学に入学とのこと']);
    const g = { ...s, said: { key: 'university.start', year: 2010, n: 3 } };
    expect(basisLines(g, 'zh')).toEqual(['你说 2010 年读大学 3 年级']);
    expect(basisLines(g, 'en')).toEqual(['You said you were in year 3 of university in 2010']);
    expect(basisLines(g, 'ja')).toEqual(['2010 年に大学 3 年生だったとのこと']);
    expect(basisLines({ anchor: 'birth', region: 'UK', key: 'university.start', birth: '1990' })).toEqual([]);
    expect(basisLines(null)).toEqual([]);
  });

  it('stageYearsFor：生日在开学月以前是那一年、以后是下一年、正是开学月两个都算', () => {
    const cn = lookupBackground({ kind: 'school_system', region: 'CN', key: 'primary.start' });
    expect(stageYearsFor(cn, { year: 1990, month: 3 })).toEqual([1996]);
    expect(stageYearsFor(cn, { year: 1990, month: 10 })).toEqual([1997]);
    expect(stageYearsFor(cn, { year: 1990, month: 9 })).toEqual([1996, 1997]);
    expect(stageYearsFor(cn, { year: 1990, month: null })).toEqual([1996, 1997]);
  });
});

describe('GET /v1/me/episodes 带 event_time_inferred（现算、不写回碎片）', () => {
  let t; let routes; let api;
  beforeAll(async () => { t = await createRealTestHost(); routes = createRoutes(t.host); api = createApi(t.host); });
  afterAll(() => { unbindHost(); t?.cleanup(); });
  const get = async (userId, qs = '') => {
    const path = `/v1/me/episodes${qs}`;
    const r = routes.find((x) => x.method === 'GET' && x.path === '/v1/me/episodes');
    let out = '';
    const req = Object.assign(Readable.from([]), { method: 'GET', url: path, headers: {} });
    const res = { req, writeHead() {}, setHeader() {}, end(x) { out += x ?? ''; }, write(x) { out += x; } };
    await r.handler(req, res, { u: new URL(path, 'http://local'), params: {}, user: { id: userId, email: `${userId}@example.com` } });
    return JSON.parse(out).items;
  };
  const byText = (items, text) => items.find((i) => i.content_raw === text);

  it('认了出生年才出、跟着出生年变；碎片自己有时间的不带；按语言写依据；「让 Gedo 推测」关了不出', async () => {
    const u = 'rel-route';
    const daer = '大二那年去日本交换了一学期，那时在厦门大学读书';
    // 自己标了时间的那条（「高三那年」标成 2007）：不再算；它也只是高中那一段的锚点，不碍大学那条
    const own = '高三那年在厦门学会了游泳';
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: daer, writeOrigin: 'test' });
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: own, writeOrigin: 'test', eventTime: { value: '2007', precision: 'year' } });
    expect(byText(await get(u), daer).event_time_inferred).toBeUndefined();

    api['profile.update'](u, { core_identity: { basics: { birth: '1990-03' } } });
    const zh = byText(await get(u, '?lang=zh'), daer);
    expect(zh.event_time_inferred).toEqual({
      value: '2009-09', end: { value: '2010-08', precision: 'month' }, precision: 'month', approximate: true,
      basis: ['你 1990 年出生；中国大陆一般 18 岁上大学'],
    });
    // 碎片不动
    expect(zh.event_time ?? null).toBeNull();
    expect(byText(await get(u, '?lang=zh'), own).event_time_inferred).toBeUndefined();
    expect(byText(await get(u, '?lang=en'), daer).event_time_inferred.basis).toEqual(['You were born in 1990; in mainland China, people usually start university at 18']);

    // 改了出生年：下次取就跟上
    api['profile.update'](u, { core_identity: { basics: { birth: '1992-03' } } });
    expect(byText(await get(u, '?lang=zh'), daer).event_time_inferred.value).toBe('2011-09');

    t.ports.seed.setSettings(u, { privacy_settings: { allow_guess: false } });
    expect(byText(await get(u), daer).event_time_inferred).toBeUndefined();
  });

  it('旧问卷的生日也当出生年；说过入学那年就先用它', async () => {
    const u = 'rel-route-legacy';
    const daer = '大二那年去日本交换了一学期，那时在厦门大学读书';
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: daer, writeOrigin: 'test' });
    api['profile.update'](u, { core_identity: { birthday: '1990-03-14' } });
    expect(byText(await get(u, '?lang=zh'), daer).event_time_inferred.basis).toEqual(['你 1990 年出生；中国大陆一般 18 岁上大学']);
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: '2009 年考上了厦门大学', writeOrigin: 'test' });
    expect(byText(await get(u, '?lang=zh'), daer).event_time_inferred).toEqual(expect.objectContaining({ value: '2010-09', basis: ['你说 2009 年上大学'] }));
  });
});

describe('GET /v1/me/episodes 带 with_totals=1（记忆首页只取条数和最近几条）', () => {
  let t; let routes; let api;
  beforeAll(async () => { t = await createRealTestHost(); routes = createRoutes(t.host); api = createApi(t.host); });
  afterAll(() => { unbindHost(); t?.cleanup(); });
  const call = async (userId, qs = '') => {
    const path = `/v1/me/episodes${qs}`;
    const r = routes.find((x) => x.method === 'GET' && x.path === '/v1/me/episodes');
    let out = '';
    const req = Object.assign(Readable.from([]), { method: 'GET', url: path, headers: {} });
    const res = { req, writeHead() {}, setHeader() {}, end(x) { out += x ?? ''; }, write(x) { out += x; } };
    await r.handler(req, res, { u: new URL(path, 'http://local'), params: {}, user: { id: userId, email: `${userId}@example.com` } });
    return JSON.parse(out);
  };

  it('不带参数回包只有 items；带上多回条数：不受 limit 截断，current 不算被取代的，筛选口径跟清单走', async () => {
    const u = 'totals-route';
    const texts = ['周一去银行办了一张新卡', '周二开始跟教练学自由泳', '周三搬进了城东的新家', '周四和大学同学吃了一顿火锅'];
    for (const contentRaw of texts) api['capture.write']({ userId: u, type: 'important_info', contentRaw, writeOrigin: 'test' });
    const all = (await call(u)).items;
    expect(all).toHaveLength(4);
    const idOf = (text) => all.find((i) => i.content_raw === text).id;
    Mem.setEpisodeFlag(u, idOf(texts[0]), { status: 'superseded' }, { actor: 'user' });
    Mem.setEpisodeFlag(u, idOf(texts[1]), { ai_excluded: true }, { actor: 'user' });

    const plain = await call(u, '?limit=2');
    expect(Object.keys(plain)).toEqual(['items']);
    expect(plain.items).toHaveLength(2);

    const withTotals = await call(u, '?limit=2&with_totals=1');
    expect(withTotals.items.map((i) => i.id)).toEqual(plain.items.map((i) => i.id));
    expect(withTotals.totals).toEqual({ all: 4, current: 3 });

    expect((await call(u, '?with_totals=1&includeExcluded=false')).totals).toEqual({ all: 3, current: 2 });
    expect(Object.keys(await call(u, '?with_totals=true'))).toEqual(['items']);
  });
});
