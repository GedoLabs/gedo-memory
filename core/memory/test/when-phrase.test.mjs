// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 说时间的那几个字 → 日期：40 句中英日，和换不得的几种。不调模型。*/
import { describe, it, expect } from 'vitest';
import { dateFromPhrase } from '../src/memory/when-phrase.mjs';
import { SENTENCES, RECORDED, TZ, brief } from './fixtures/when-sentences.mjs';

const at = (phrase, text, o = {}) => brief(dateFromPhrase(phrase, { text, recordedAt: RECORDED, tz: TZ, ...o }));

describe('40 句', () => {
  it('正好 40 句，中英日都有，该认的和不该认的都有', () => {
    expect(SENTENCES).toHaveLength(40);
    expect(new Set(SENTENCES.map((s) => s.text)).size).toBe(40);
    expect(SENTENCES.filter((s) => s.want == null).length).toBeGreaterThanOrEqual(15);
    for (const s of SENTENCES) for (const p of [s.say, s.tempt ?? '', ...(s.also ?? [])]) expect(s.text, p).toContain(p);
  });
  for (const s of SENTENCES) {
    it(`${s.text} → ${s.want ?? '没有'}`, () => {
      // 抄长一点、短一点都换成同一个日期；不该认的，模型就算把那几个字抄了来也不认
      for (const p of [s.say, ...(s.also ?? []), ...(s.tempt ? [s.tempt] : [])].filter(Boolean)) expect(at(p, s.text), p).toBe(s.want);
    });
  }
});

describe('换不得的', () => {
  it('那几个字在正文里找不到：是模型自己写的，不要', () => {
    expect(at('2026-10-09', '上周五和老陈吃饭')).toBeNull();
    expect(at('上周五', '和老陈吃饭')).toBeNull();
    expect(at('', '上周五和老陈吃饭')).toBeNull();
  });
  it('换出来比记下那天还晚：不要', () => {
    expect(at('2027 年', '2027 年去了冰岛')).toBeNull();
    expect(at('2026 年 12 月', '2026 年 12 月办的手续')).toBeNull();
  });
  it('relative: false（导入的旧资料）：只认写明了年份的', () => {
    expect(at('去年夏天', '去年夏天在大阪', { relative: false })).toBeNull();
    expect(at('2019 年 5 月', '2019 年 5 月离职', { relative: false })).toBe('2019-05/month');
  });
  it('记下的那天照你的时区：新加坡已经是 14 号，伦敦还是 13 号', () => {
    const o = { text: '昨天把简历投出去了', recordedAt: '2026-10-13T17:00:00.000Z' };
    expect(dateFromPhrase('昨天', { ...o, tz: 'Asia/Singapore' }).value).toBe('2026-10-13');
    expect(dateFromPhrase('昨天', { ...o, tz: 'Europe/London' }).value).toBe('2026-10-12');
  });
  it('没有记下的日子、时区认不出：不抛', () => {
    expect(dateFromPhrase('昨天', { text: '昨天', recordedAt: null })).toBeNull();
    expect(dateFromPhrase('2019 年', { text: '2019 年搬的家', recordedAt: RECORDED, tz: 'Nowhere/Nope' })).toMatchObject({ value: '2019' });
  });
  it('换出来的都标着是推的、带着原话', () => {
    expect(dateFromPhrase('上周五', { text: '上周五吃饭', recordedAt: RECORDED, tz: TZ })).toEqual({ value: '2026-10-09', precision: 'day', label: '上周五', approximate: true, guessed: true });
  });
});
