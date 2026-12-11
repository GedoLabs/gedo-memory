// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 问句里的时间 → 日历窗口。「今天」钉在 2026-10-13（周二），用户在新加坡。
 */
import { describe, it, expect } from 'vitest';
import { parseTimeIntent, episodeSpan, timeFit } from '../../src/memory/time-intent.mjs';

const now = new Date('2026-10-13T04:00:00Z');
const p = (q) => { const r = parseTimeIntent(q, { now, tz: 'Asia/Singapore' }); return r && [r.from, r.to, r.precision]; };

describe('parseTimeIntent', () => {
  it('年 / 月：去年、前年、去年三月、2024年3月、March 2024、last March、in March', () => {
    expect(p('去年我都去了哪些地方')).toEqual(['2025-01-01', '2025-12-31', 'year']);
    expect(p('前年那次搬家')).toEqual(['2024-01-01', '2024-12-31', 'year']);
    expect(p('今年做成了什么')).toEqual(['2026-01-01', '2026-10-13', 'year']);
    expect(p('去年三月我做了什么')).toEqual(['2025-03-01', '2025-03-31', 'month']);
    expect(p('去年の3月は何をしていた？')).toEqual(['2025-03-01', '2025-03-31', 'month']);
    expect(p('2024年3月的那个项目')).toEqual(['2024-03-01', '2024-03-31', 'month']);
    expect(p('what happened in March 2024')).toEqual(['2024-03-01', '2024-03-31', 'month']);
    expect(p('what did I do last March')).toEqual(['2026-03-01', '2026-03-31', 'month']);
    expect(p('三月去哪儿玩了')).toEqual(['2026-03-01', '2026-03-31', 'month']);
    expect(p('12月有什么安排过')).toEqual(['2025-12-01', '2025-12-31', 'month']);
    expect(p('in 2023 I moved')).toEqual(['2023-01-01', '2023-12-31', 'year']);
  });

  it('季节：去年冬天＝去年 12 月到今年 2 月；last summer＝今年夏天（已过完）', () => {
    expect(p('去年冬天去了冰岛')).toEqual(['2025-12-01', '2026-02-28', 'season']);
    expect(p('last summer trip')).toEqual(['2026-06-01', '2026-08-31', 'season']);
    expect(p('last winter')).toEqual(['2025-12-01', '2026-02-28', 'season']);
  });

  it('相对：上个月、上周（周一到周日）、昨天、三个月前、2 weeks ago', () => {
    expect(p('上个月花了多少')).toEqual(['2026-09-01', '2026-09-30', 'month']);
    expect(p('上周跑了几次')).toEqual(['2026-10-05', '2026-10-11', 'week']);
    expect(p('先週の会議')).toEqual(['2026-10-05', '2026-10-11', 'week']);
    expect(p('昨天说的那件事')).toEqual(['2026-10-12', '2026-10-12', 'day']);
    expect(p('三个月前开始学游泳')).toEqual(['2026-07-01', '2026-07-31', 'month']);
    expect(p('2 weeks ago')).toEqual(['2026-09-26', '2026-10-02', 'week']);
    expect(p('两年前')).toEqual(['2024-01-01', '2024-12-31', 'year']);
    expect(p('半年前体检结果')).toEqual(['2026-03-01', '2026-05-31', 'season']);
  });

  it('认不出就是 null：不凭「以前」「最近」改排序', () => {
    for (const q of ['我以前喜欢什么', '最近怎么样', '每个月都去', '帮我写个周报', '', null]) expect(p(q)).toBeNull();
  });
});

describe('episodeSpan / timeFit', () => {
  it('有 event_time 按精度展开，没有就用记下那天', () => {
    expect(episodeSpan({ event_time: { value: '2025-12', precision: 'month' } })).toMatchObject({ basis: 'event', from: Date.UTC(2025, 11, 1), to: Date.UTC(2025, 11, 31) });
    expect(episodeSpan({ event_time: { value: '2025-Q1' } })).toMatchObject({ from: Date.UTC(2025, 0, 1), to: Date.UTC(2025, 2, 31) });
    expect(episodeSpan({ created_at: '2026-10-01T09:30:00Z' })).toMatchObject({ basis: 'recorded', from: Date.UTC(2026, 9, 1) });
  });

  it('落在窗口里＝1；隔得越远越低；记下时间新、事情旧的按事情算', () => {
    const w = { from: '2025-03-01', to: '2025-03-31', precision: 'month' };
    expect(timeFit({ event_time: { value: '2025-03-15' }, created_at: '2026-10-01T00:00:00Z' }, w)).toBe(1);
    const near = timeFit({ event_time: { value: '2025-04-10' } }, w);
    const far = timeFit({ event_time: { value: '2025-09-10' } }, w);
    expect(near).toBeGreaterThan(far);
    expect(far).toBeLessThan(0.1);
    expect(timeFit({ created_at: '2026-10-01T00:00:00Z' }, w)).toBeLessThan(0.01);
    expect(timeFit({}, null)).toBeNull();
  });
});
