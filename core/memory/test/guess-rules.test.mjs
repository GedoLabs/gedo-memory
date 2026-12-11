// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 推测的规则一步（src/memory/guess-rules.mjs；MEMORY_UNDERSTANDING_LOOP_2026-11 §4.2 白名单、§4.3 ②、§4.5 第 1 步）：
 * 出生年、长大的地方、现在住的城、现在在做什么、家里有谁——都从你自己给过的东西拼，每条带依据，把握不过 0.85；
 * 说别人的话（标了主语的碎片、「我女儿今年 12 岁」「息子は今年 12 歳」）不算；没有依据的不出。
 */
import { describe, it, expect } from 'vitest';
import { deriveGuesses, guessBirth, guessHometown, guessResidence, guessStage, guessFamily, GUESS_P_MAX, GUESS_TARGETS } from '../src/memory/guess-rules.mjs';

const NOW = new Date('2026-11-27T00:00:00Z');
let n = 0;
const ep = (content_raw, created_at = '2026-01-01T00:00:00Z', extra = {}) => ({ id: `e${++n}`, content_raw, created_at, ...extra });

describe('出生年', () => {
  it('「我今年 N 岁」一句：差一岁的两个年份各一半（选一个）；两句交叉到一个年份：0.85', () => {
    const one = guessBirth([ep('我今年32岁，感觉时间过得好快', '2025-06-01T00:00:00Z')]);
    expect(one.options.map((o) => [o.value, o.p])).toEqual([['1993', 0.45], ['1992', 0.45]]);
    const two = guessBirth([ep('我今年32岁', '2025-06-01T00:00:00Z'), ep('I just turned 33 yesterday', '2026-03-02T00:00:00Z')]);
    expect(two.options).toEqual([{ value: '1993', display: '1993', p: GUESS_P_MAX }]);
    expect(two.evidence.map((e) => e.kind)).toEqual(['episode', 'episode']);
  });

  it('「刚满 / turned / 歳になった」是生日刚过：只投那一年', () => {
    expect(guessBirth([ep('我今天满30岁', '2026-04-01T00:00:00Z')]).options.map((o) => o.value)).toEqual(['1996']);
    expect(guessBirth([ep('今日で30歳になった', '2026-04-01T00:00:00Z')]).options.map((o) => o.value)).toEqual(['1996']);
  });

  it('说别人的不算：「我女儿今年 12 岁」「息子は今年 12 歳」「娘が 15 歳になった」；标了主语的碎片也不算', () => {
    expect(guessBirth([ep('我女儿今年12岁了'), ep('息子は今年12歳'), ep('娘が15歳になった'), ep('My son is 12 years old')])).toBeNull();
    expect(guessBirth([ep('我今年32岁', '2025-06-01T00:00:00Z', { subject: { name: '小林' } })])).toBeNull();
  });
});

describe('出生年：学制（P3，background.mjs）', () => {
  const bg = (g) => (g.background || []).map((b) => `${b.region}:${b.key}:${b.grade}`);
  it('新加坡 2002 年上小学 → 1995（1 月开学，一届一个出生年；只靠这一格，把握到摘要的上限 0.7）；推测带上用了哪一格', () => {
    const g = guessBirth([ep('2002 年在新加坡上小学')], [], NOW);
    expect(g.options).toEqual([{ value: '1995', display: '1995', p: 0.7 }]);
    expect(g.background).toEqual([expect.objectContaining({ kind: 'school_system', region: 'SG', key: 'primary.start', grade: 'summary', as_of: '2026-11', year: 2002, said: '2002 年在新加坡上小学', basis: '新加坡一般 7 岁那年的 1 月上小学' })]);
    expect(g.evidence).toEqual([expect.objectContaining({ kind: 'episode' })]);
  });

  it('日本 4 月开学：1996 / 1995 两个；和「我今年 30 岁」交叉不到一个就还是两个；新加坡的和岁数交叉到一个：0.85', () => {
    expect(guessBirth([ep('2002年に東京で小学校に入学した')], [], NOW).options.map((o) => [o.value, o.p])).toEqual([['1996', 0.45], ['1995', 0.45]]);
    const jp = guessBirth([ep('2002年に東京で小学校に入学した'), ep('我今年 30 岁', '2026-03-01T00:00:00Z')], [], NOW);
    expect(jp.options.map((o) => o.value)).toEqual(['1996', '1995']);
    const sg = guessBirth([ep('2002 年在新加坡上小学'), ep('我今年 30 岁', '2026-03-01T00:00:00Z')], [], NOW);
    expect(sg.options).toEqual([{ value: '1995', display: '1995', p: GUESS_P_MAX }]);
    expect(bg(sg)).toEqual(['SG:primary.start:summary']);
  });

  it('同一格同一年说两遍只算一票（不靠重复的话交叉到 0.85）', () => {
    const g = guessBirth([ep('2002 年在新加坡上小学'), ep('我 2002 年在新加坡上的小学')], [], NOW);
    expect(g.options).toEqual([{ value: '1995', display: '1995', p: 0.7 }]);
  });

  it('地区：那句话里的地点 → 那一年的住处草稿；认不出、认出两个国家、表里没有的地区都不推', () => {
    expect(guessBirth([ep('2002 年上小学')], [], NOW)).toBeNull();
    expect(guessBirth([ep('2002 年在新加坡上小学，后来搬去了东京')], [], NOW)).toBeNull();
    expect(guessBirth([ep('2002 年在台北上小学')], [], NOW)).toBeNull();
    const drafts = [{ kind: 'residence', status: 'draft', place: { country: 'SG' }, start: { value: '2000' }, end: null }];
    const poly = guessBirth([ep('2010 年进了理工学院，读了三年')], drafts, NOW);
    expect(poly.options).toEqual([{ value: '1993', display: '1993', p: 0.6 }]);
    expect(bg(poly)).toEqual(['SG:post_secondary.start:converted']);
    // 住处草稿那一年还没开始：不算
    expect(guessBirth([ep('2010 年进了理工学院')], [{ ...drafts[0], start: { value: '2015' } }], NOW)).toBeNull();
  });

  it('年份：碎片的 event_time，没有就取句子里唯一的一个年份；两个年份不猜', () => {
    expect(guessBirth([ep('在新加坡上小学了', '2026-01-01T00:00:00Z', { event_time: { value: '2002', precision: 'year' } })], [], NOW).options[0].value).toBe('1995');
    expect(guessBirth([ep('2002 年在新加坡上小学，2008 年毕业')], [], NOW)).toBeNull();
  });

  it('新加坡男生先服役两年：上大学的出生年两个都给（不猜性别）；中国大陆的上大学是估的，把握不过 0.5', () => {
    expect(guessBirth([ep('2013 年在新加坡上大学')], [], NOW).options.map((o) => o.value)).toEqual(['1994', '1992']);
    const cn = guessBirth([ep('2008 年考上了厦门大学')], [], NOW);
    expect(cn.options.map((o) => [o.value, o.p])).toEqual([['1990', 0.45], ['1989', 0.45]]);
    expect(bg(cn)).toEqual(['CN:university.start:estimated']);
  });

  it('说别人的、进大学工作的都不算：「我女儿 2020 年在新加坡上小学」、标了主语的、「进了厦门大学当老师」', () => {
    expect(guessBirth([ep('我女儿 2020 年在新加坡上小学')], [], NOW)).toBeNull();
    expect(guessBirth([ep('My daughter started primary school in Singapore in 2020')], [], NOW)).toBeNull();
    expect(guessBirth([ep('2020 年在新加坡上小学', '2026-01-01T00:00:00Z', { subject: { name: 'Mei' } })], [], NOW)).toBeNull();
    expect(guessBirth([ep('2015 年进了厦门大学当老师')], [], NOW)).toBeNull();
  });

  it('英文也认：started primary school in Singapore in 2002；graduated from high school in Boston in 2012 → 1994 / 1993', () => {
    expect(guessBirth([ep('I started primary school in Singapore in 2002')], [], NOW).options[0].value).toBe('1995');
    expect(guessBirth([ep('I graduated from high school in Boston in 2012')], [], NOW).options.map((o) => o.value)).toEqual(['1994', '1993']);
  });
});

describe('出生年：读第几年（§4.3 ② 的「2010 年大三」）', () => {
  const opts = (g) => g.options.map((o) => [o.value, o.p]);
  const bgs = (g) => (g.background || []).map((b) => `${b.region}:${b.key}:${b.n ?? '-'}:${b.year}`);
  it('中国大陆 9 月开学：「2010 年大三」＝2008 或 2007 年入学 → 1990 / 1989 / 1988；推测带上第几年', () => {
    const g = guessBirth([ep('2010 年在厦门大学读大三')], [], NOW);
    expect(opts(g)).toEqual([['1990', 0.3], ['1989', 0.3], ['1988', 0.3]]);
    expect(g.background).toEqual([expect.objectContaining({ region: 'CN', key: 'university.start', n: 3, year: 2010, grade: 'estimated', said: '2010 年在厦门大学读大三' })]);
    expect(opts(guessBirth([ep('2010 年大三，在厦门')], [], NOW))).toHaveLength(3);
  });

  it('月份知道（event_time 到月）就分清是哪一学年：10 月＝2010 学年 → 1990 / 1989；3 月＝2009 学年 → 1989 / 1988', () => {
    const at = (value) => ({ event_time: { value, precision: 'month' } });
    expect(opts(guessBirth([ep('在厦门读大三', '2026-01-01T00:00:00Z', at('2010-10'))], [], NOW))).toEqual([['1990', 0.45], ['1989', 0.45]]);
    expect(opts(guessBirth([ep('在厦门读大三', '2026-01-01T00:00:00Z', at('2010-03'))], [], NOW))).toEqual([['1989', 0.45], ['1988', 0.45]]);
  });

  it('和「哪年上大学」交叉收窄；同一句说两遍只算一票；和「我今天满 N 岁」交叉到一个：0.85', () => {
    const both = guessBirth([ep('2008 年考上了厦门大学'), ep('2010 年在厦门读大三')], [], NOW);
    expect(opts(both)).toEqual([['1990', 0.45], ['1989', 0.45]]);
    expect(bgs(both)).toEqual(['CN:university.start:-:2008', 'CN:university.start:3:2010']);
    expect(opts(guessBirth([ep('2010 年在厦门读大三'), ep('我 2010 年在厦门读大三')], [], NOW))).toHaveLength(3);
    expect(opts(guessBirth([ep('2010 年在厦门读大三'), ep('我今天满37岁', '2026-04-01T00:00:00Z')], [], NOW))).toEqual([['1989', GUESS_P_MAX]]);
    // 「我今年 37 岁」本身投两个年份（1989 / 1988），交叉完还是两个
    expect(opts(guessBirth([ep('2010 年在厦门读大三'), ep('我今年 37 岁', '2026-04-01T00:00:00Z')], [], NOW)).map(([y]) => y)).toEqual(['1989', '1988']);
  });

  it('英文、日文、新加坡的写法：junior in college、9th grade、大学3年生、Primary 3、Sec 2', () => {
    expect(opts(guessBirth([ep('I was a junior in college in Boston in 2012')], [], NOW)).map(([y]) => y)).toEqual(['1992', '1991', '1990']);
    expect(opts(guessBirth([ep('In 2008 I was in 9th grade in Chicago')], [], NOW)).map(([y]) => y)).toEqual(['1994', '1993', '1992']);
    expect(opts(guessBirth([ep('2012年、東京で大学3年生だった')], [], NOW)).map(([y]) => y)).toEqual(['1992', '1991', '1990']);
    expect(opts(guessBirth([ep('Primary 3 in Singapore in 2004')], [], NOW))).toEqual([['1995', 0.7]]);
    expect(opts(guessBirth([ep('2004 年在新加坡读 Sec 2')], [], NOW))).toEqual([['1990', 0.6]]);
    // 新加坡的写法只在新加坡认；9th grade 在新加坡不认
    expect(guessBirth([ep('Primary 3 in Boston in 2004')], [], NOW)).toBeNull();
    expect(guessBirth([ep('In 2008 I was in 9th grade in Singapore')], [], NOW)).toBeNull();
  });

  it('短写的护栏和不算的：「大一点」「大年初一」「大学四年我都在…」（长度不是第几年）、「高四」、说别人的', () => {
    for (const t of ['2010 年在厦门，房子大一点', '2010 年在厦门过大年初一', '2010 年在厦门，大学四年我都在图书馆', '2010 年在厦门读高四', '我女儿 2020 年在新加坡读小学三年级', '2010 年在厦门，我大一岁']) {
      expect(guessBirth([ep(t)], [], NOW), t).toBeNull();
    }
    expect(guessBirth([ep('2010 年在厦门读大三', '2026-01-01T00:00:00Z', { subject: { name: '小林' } })], [], NOW)).toBeNull();
  });
});

describe('长大的地方', () => {
  it('和「老家 / 小时候 / hometown」一起出现两次以上的城；用你自己的写法（中文原词）', () => {
    const g = guessHometown([ep('过年回老家厦门，见了好多同学'), ep('小时候在厦门的海边长大'), ep('上周去了上海出差')]);
    expect(g.options[0]).toMatchObject({ value: { hometown: '厦门' }, display: '厦门' });
    expect(g.options[0].p).toBeGreaterThanOrEqual(0.7);
    expect(g.evidence).toHaveLength(2);
  });

  it('只提过一次、没有「老家」这类词的：不推', () => {
    expect(guessHometown([ep('过年回老家厦门')])).toBeNull();
    expect(guessHometown([ep('厦门的沙茶面很好吃'), ep('又去厦门了')])).toBeNull();
  });
});

describe('现在住的城、现在在做什么', () => {
  const draft = { id: 'drv_residence_2016_Singapore', kind: 'residence', label: 'Singapore', start: { value: '2016', precision: 'year' }, end: null, place: { name: 'Singapore' }, sources: ['ex'], status: 'draft' };
  it('还开着的住处草稿：城 + 从哪年起（认了就是一段确认过的时期）；最近三个月也最常提它，把握到 0.85', () => {
    expect(guessResidence([], [draft], NOW).options[0]).toEqual({ value: { city: 'Singapore', since: '2016' }, display: 'Singapore', p: 0.75 });
    const recent = [ep('Singapore is hot today', '2026-11-01T00:00:00Z'), ep('新加坡今天下雨', '2026-11-10T00:00:00Z')];
    expect(guessResidence(recent, [draft], NOW).options[0].p).toBe(GUESS_P_MAX);
    // 已经结束的草稿不算现在
    expect(guessResidence([], [{ ...draft, end: { value: '2020' } }], NOW)).toBeNull();
  });

  it('没有搬家草稿：最近三个月反复出现（≥ 3 次、占一大半）的城，把握低一些；三个月以前的不算', () => {
    const recent = [ep('今天在新加坡开会', '2026-11-01T00:00:00Z'), ep('新加坡今天下雨', '2026-11-03T00:00:00Z'), ep('Singapore traffic is fine', '2026-11-05T00:00:00Z')];
    const g = guessResidence(recent, [], NOW);
    expect(g.options[0]).toMatchObject({ value: { city: '新加坡' }, display: '新加坡', p: 0.6 });
    expect(g.evidence).toHaveLength(3);
    expect(guessResidence(recent.map((e) => ({ ...e, created_at: '2026-01-01T00:00:00Z' })), [], NOW)).toBeNull();
  });

  it('现在在做什么：还开着的工作草稿', () => {
    const work = { id: 'drv_work_2024_Acme', kind: 'work', label: 'Acme', start: { value: '2024' }, end: null, sources: ['ey'], status: 'draft' };
    expect(guessStage([work]).options[0]).toEqual({ value: { label: 'Acme', since: '2024', kind: 'work' }, display: 'Acme', p: 0.7 });
    expect(guessStage([{ ...work, end: { value: '2025' } }])).toBeNull();
  });
});

describe('家里有谁', () => {
  it('图鉴里关系是家人的人物卡（三语关系词）；同事、朋友、排除的卡不算', () => {
    const g = guessFamily([
      { id: 'c1', entity_type: 'person', name: 'Mei', relation: '妻子', interaction_count: 5 },
      { id: 'c2', entity_type: 'person', name: 'Tom', relation: 'son', interaction_count: 2 },
      { id: 'c3', entity_type: 'person', name: '老王', relation: '同事' },
      { id: 'c4', entity_type: 'person', name: 'Hana', relation: 'お母さん', ai_excluded: true },
      { id: 'c5', entity_type: 'pet', name: '豆豆', relation: '女儿' },
    ]);
    expect(g.options[0].value).toEqual([{ name: 'Mei', relation: '妻子', entity_id: 'c1' }, { name: 'Tom', relation: 'son', entity_id: 'c2' }]);
    expect(g.options[0].display).toEqual([{ name: 'Mei', relation: '妻子' }, { name: 'Tom', relation: 'son' }]);
    expect(g.evidence.map((e) => e.id)).toEqual(['c1', 'c2']);
    expect(guessFamily([{ id: 'c3', entity_type: 'person', name: '老王', relation: '同事' }])).toBeNull();
  });
});

describe('合起来', () => {
  it('只出白名单里的几项，每项都有依据、把握不过 0.85', () => {
    const g = deriveGuesses({
      now: NOW,
      episodes: [ep('我今年32岁', '2025-06-01T00:00:00Z'), ep('回老家厦门'), ep('小时候在厦门长大')],
      entities: [{ id: 'c1', entity_type: 'person', name: 'Mei', relation: '妻子' }],
      drafts: [{ id: 'drv_work_2024_Acme', kind: 'work', label: 'Acme', start: { value: '2024' }, end: null, sources: ['ey'] }],
    });
    expect(Object.keys(g).sort()).toEqual(['basics.birth', 'basics.family', 'basics.hometown', 'period.stage']);
    for (const v of Object.values(g)) {
      expect(GUESS_TARGETS).toContain(v.target);
      expect(v.evidence.length).toBeGreaterThan(0);
      for (const o of v.options) expect(o.p).toBeLessThanOrEqual(GUESS_P_MAX);
    }
    expect(deriveGuesses({ now: NOW })).toEqual({});
  });
});

describe('住处草稿的段名（derivePeriodDrafts）', () => {
  it('段名取那句话里的写法（上海，不是城表里的 Shanghai）；切段和 id 仍按城——同一座城两种写法不切新段、旧草稿 id 不变；推测的预填跟着是中文', async () => {
    const { derivePeriodDrafts } = await import('../src/memory/memory-file.service.mjs');
    const ep = (id, y, name, city) => ({ id, event_time: { value: y }, life_event: { kind: 'relocation', status: 'happened', place: { name, city, country: 'CN' } } });
    const drafts = derivePeriodDrafts([ep('a', '2014', '厦门', 'Xiamen'), ep('b', '2015', '上海', 'Shanghai'), ep('c', '2016', '上海市', 'Shanghai')]);
    expect(drafts.map((d) => [d.id, d.label, d.place?.name, d.start.value, d.end?.value ?? null])).toEqual([
      ['drv_residence_2014_Xiamen', '厦门', '厦门', '2014', '2015'],
      ['drv_residence_2015_Shanghai', '上海', '上海', '2015', null],
    ]);
    expect(guessResidence([], drafts.map((d) => ({ ...d, status: 'draft' })), new Date('2026-11-27T00:00:00Z')).options[0].display).toBe('上海');
  });
});

