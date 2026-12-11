// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 存下来的推测（MEMORY_UNDERSTANDING_LOOP_2026-11 §4.4，P1b 第 1 步；src/memory/guess-store.mjs）。
 * 纯函数一段：收拾、合并、过期降档、读时对依据、和规则推测并成一份。真引擎一段：存下的推测出现在推测那一栏、
 * 依据删了就不出、「让 Gedo 推测」关了不出、认了那一条记成 confirmed。
 * Run: npx vitest run test/guess-store.test.mjs
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createRealTestHost } from './helpers/real-host.mjs';
import { createApi } from '../api.mjs';
import {
  normalizeStoredGuess, mergeIncomingGuesses, ageStoredGuesses, liveStoredGuesses, combineGuesses,
  readStoredGuesses, writeStoredGuesses, deleteStoredGuesses, GUESS_STALE_DAYS,
} from '../src/memory/guess-store.mjs';
import { openGuesses, answerAsk } from '../src/memory/asks.service.mjs';
import { deleteEpisodeWithHistory } from '../src/memory/capture.mjs';
import { Store } from '../src/lib/store.mjs';

const NOW = new Date('2026-11-27T00:00:00Z');
const DAY = 86_400_000;
const birth = (over = {}) => ({ target: 'basics.birth', options: [{ value: '1993', display: '1993', p: 0.6 }, { value: '1994', display: '1994', p: 0.25 }], evidence: [{ kind: 'episode', id: 'ep1' }], method: 'model', ...over });

describe('收拾、合并、过期', () => {
  it('收拾：白名单外的项、没有候选、没有依据都不要；把握截到上限、候选至多 3 个按把握排', () => {
    expect(normalizeStoredGuess({ ...birth(), target: 'health.diagnosis' })).toBeNull();
    expect(normalizeStoredGuess({ ...birth(), evidence: [] })).toBeNull();
    expect(normalizeStoredGuess({ ...birth(), options: [] })).toBeNull();
    const g = normalizeStoredGuess(birth({ options: [{ value: 'a', display: 'a', p: 0.1 }, { value: 'b', display: 'b', p: 0.99 }, { value: 'c', display: 'c', p: 0.5 }, { value: 'd', display: 'd', p: 0.4 }] }), { now: NOW });
    expect(g.options.map((o) => [o.value, o.p])).toEqual([['b', 0.85], ['c', 0.5], ['d', 0.4]]);
    expect(g).toMatchObject({ status: 'open', method: 'model', created_at: NOW.toISOString() });
  });

  it('合并：同一项还开着的那条候选按值合、把握取高的、依据并起来；认过的不再推测，说过不对的 180 天里不再推测', () => {
    let list = mergeIncomingGuesses([], [birth()], { now: NOW });
    expect(list).toHaveLength(1);
    list = mergeIncomingGuesses(list, [birth({ options: [{ value: '1993', display: '1993', p: 0.7 }], evidence: [{ kind: 'source', id: 'src1' }] })], { now: NOW });
    expect(list).toHaveLength(1);
    expect(list[0].options[0]).toMatchObject({ value: '1993', p: 0.7 });
    expect(list[0].evidence.map((e) => e.kind)).toEqual(['source', 'episode']);
    const confirmed = list.map((g) => ({ ...g, status: 'confirmed' }));
    expect(mergeIncomingGuesses(confirmed, [birth()], { now: NOW })).toHaveLength(1);
    const rejected = list.map((g) => ({ ...g, status: 'rejected', updated_at: NOW.toISOString() }));
    expect(mergeIncomingGuesses(rejected, [birth()], { now: new Date(NOW.getTime() + 30 * DAY) }).filter((g) => g.status === 'open')).toHaveLength(0);
    expect(mergeIncomingGuesses(rejected, [birth()], { now: new Date(NOW.getTime() + 200 * DAY) }).filter((g) => g.status === 'open')).toHaveLength(1);
  });

  it('过期：90 天没有新依据降一档（× 0.8），同一档不连着降；最高的低于 0.3 作废', () => {
    const list = mergeIncomingGuesses([], [birth()], { now: NOW });
    const later = new Date(NOW.getTime() + (GUESS_STALE_DAYS + 1) * DAY);
    const once = ageStoredGuesses(list, { now: later });
    expect(once[0].options.map((o) => o.p)).toEqual([0.48, 0.2]);
    expect(ageStoredGuesses(once, { now: new Date(later.getTime() + DAY) })[0].options[0].p).toBe(0.48);
    let g = once;
    for (let i = 1; i <= 3; i++) g = ageStoredGuesses(g, { now: new Date(later.getTime() + i * (GUESS_STALE_DAYS + 1) * DAY) });
    expect(g[0].status).toBe('expired');
  });

  it('读时：依据对一遍还在不在，一条都不剩的不出；只出还开着的；和规则推测并成一份（候选取高、依据并起来）', () => {
    const list = mergeIncomingGuesses([], [birth(), { target: 'basics.hometown', options: [{ value: { name: '厦门' }, display: '厦门', p: 0.7 }], evidence: [{ kind: 'episode', id: 'gone' }] }], { now: NOW });
    const live = liveStoredGuesses(list, { alive: { episode: new Set(['ep1']) } });
    expect(Object.keys(live)).toEqual(['basics.birth']);
    expect(liveStoredGuesses(list.map((g) => ({ ...g, status: 'rejected' })), { alive: {} })).toEqual({});
    const rules = { 'basics.birth': { target: 'basics.birth', options: [{ value: '1993', display: '1993', p: 0.5 }, { value: '1992', display: '1992', p: 0.3 }], evidence: [{ kind: 'episode', id: 'ep2' }] } };
    const both = combineGuesses(rules, live);
    expect(both['basics.birth'].options.map((o) => [o.value, o.p])).toEqual([['1993', 0.6], ['1992', 0.3], ['1994', 0.25]]);
    expect(both['basics.birth'].evidence.map((e) => e.id)).toEqual(['ep2', 'ep1']);
    expect(both['basics.birth']).not.toHaveProperty('background');
    // 规则推测用到的学制（P3）：并进来不丢
    const school = { region: 'SG', key: 'primary.start', grade: 'summary', year: 2002 };
    const withBg = combineGuesses({ 'basics.birth': { ...rules['basics.birth'], background: [school] } }, live);
    expect(withBg['basics.birth'].background).toEqual([school]);
  });
});

describe('真引擎：存下的推测出现在推测那一栏', () => {
  let t; let api;
  beforeAll(async () => { t = await createRealTestHost(); api = createApi(t.host); });

  it('出现在 openGuesses；依据那条碎片删了就不出；「让 Gedo 推测」关了不出；认了那一条记成 confirmed；删文件干净', () => {
    const u = 'guess-store-u1';
    const { episode } = api['capture.write']({ userId: u, type: 'important_info', contentRaw: '2010 年进了理工学院，2013 年毕业', writeOrigin: 'test' });
    writeStoredGuesses(u, mergeIncomingGuesses([], [birth({ evidence: [{ kind: 'episode', id: episode.id, excerpt: '2010 年进了理工学院' }] })], { now: NOW }));
    expect(readStoredGuesses(u)).toHaveLength(1);
    const items = openGuesses(u, { lang: 'zh' }).items;
    // 低于 0.3 的候选不拿来问（GUESS_MIN_P）：1994（0.25）不出
    expect(items.find((g) => g.question_id === 'Q-B-02')).toMatchObject({ options: [{ display: '1993', p: 0.6 }] });

    t.ports.seed.setSettings(u, { privacy_settings: { allow_guess: false } });
    expect(openGuesses(u)).toEqual({ enabled: false, items: [] });
    t.ports.seed.setSettings(u, { privacy_settings: { allow_guess: true } });

    answerAsk(u, 'Q-B-02', { action: 'confirm', option: 0, where: 'card' });
    expect(readStoredGuesses(u)[0].status).toBe('confirmed');

    const v = 'guess-store-u2';
    const { episode: e2 } = api['capture.write']({ userId: v, type: 'important_info', contentRaw: '理工学院那三年', writeOrigin: 'test' });
    writeStoredGuesses(v, mergeIncomingGuesses([], [birth({ evidence: [{ kind: 'episode', id: e2.id }] })], { now: NOW }));
    expect(openGuesses(v).items.some((g) => g.question_id === 'Q-B-02')).toBe(true);
    deleteEpisodeWithHistory({ store: Store(), userId: v, episodeId: e2.id });
    expect(openGuesses(v).items.some((g) => g.question_id === 'Q-B-02')).toBe(false);
    expect(deleteStoredGuesses(v)).toBe(true);
    expect(readStoredGuesses(v)).toEqual([]);
  });
});
