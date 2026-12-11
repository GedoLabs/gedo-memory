// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 夜里读懂（MEMORY_UNDERSTANDING_LOOP_2026-11 §4.5，P1b 第 2、3 步；src/memory/guess-night.mjs）。模型一律打桩。
 * 纯函数一段：模型交回来的怎么收拾（白名单、依据编号、禁区、把握）、怎么分批。
 * 真引擎一段：开关、「让 Gedo 推测」关了删文件、暂停记忆不跑、导入后那一晚只读新导入的那几包、预算。
 * Run: npx vitest run test/guess-night.test.mjs
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createRealTestHost } from './helpers/real-host.mjs';
import { createApi } from '../api.mjs';
import { normalizeModelGuesses, batchEpisodes, pickEpisodes, understandMessages, runGuessNight, GUESS_BUDGET, MODEL_GUESS_TARGETS } from '../src/memory/guess-night.mjs';
import { readStoredGuesses, writeStoredGuesses, readGuessMeta } from '../src/memory/guess-store.mjs';
import { openGuesses } from '../src/memory/asks.service.mjs';
import * as SourceStore from '../src/memory/source-store.mjs';

const NOW = new Date('2026-11-27T00:00:00Z');
const ON = { MEMORY_GUESS: 'on' };
const ep = (id, text, extra = {}) => ({ id, content_raw: text, created_at: '2026-11-20T00:00:00Z', ...extra });

describe('模型交回来的怎么收拾', () => {
  const batch = [ep('e-a', '2010 年进了理工学院，读了三年'), ep('e-b', '2014 年还在服役')];

  it('只留白名单里的项、依据是这一批的编号（换回碎片 id、带原话头几个字）；值的形状对；把握截到上限、加起来超过 1 的按比例缩', () => {
    const out = normalizeModelGuesses({ guesses: [
      { target: 'basics.birth', options: [{ value: '1994', display: '1994', p: 0.9 }, { value: '1993', display: '1993', p: 0.6 }], evidence: ['r1', 'r2', 'r9'] },
      { target: 'basics.family', options: [{ value: 'x', display: 'x', p: 0.5 }], evidence: ['r1'] },
      { target: 'period.stage', options: [{ value: { label: '一家设计公司', kind: 'work' }, display: '一家设计公司', p: 0.7 }], evidence: ['r7'] },
      { target: 'basics.hometown', options: [{ value: { hometown: '厦门' }, display: '厦门', p: 0.4 }], evidence: ['r1'] },
    ] }, batch, { now: NOW });
    expect(out.map((g) => g.target)).toEqual(['basics.birth', 'basics.hometown']);
    expect(out[0].evidence).toEqual([{ kind: 'episode', id: 'e-a', excerpt: '2010 年进了理工学院，读了三年' }, { kind: 'episode', id: 'e-b', excerpt: '2014 年还在服役' }]);
    expect(out[0].options.map((o) => [o.value, o.p])).toEqual([['1994', 0.59], ['1993', 0.41]]);
    expect(out[1].options[0]).toMatchObject({ value: { hometown: '厦门' }, display: '厦门', p: 0.4 });
    expect(MODEL_GUESS_TARGETS).not.toContain('basics.family');
  });

  it('禁区（健康、离婚、失业、收入……）出了也整条丢；年份不对、空候选、没有依据的丢', () => {
    const out = normalizeModelGuesses({ guesses: [
      { target: 'period.stage', options: [{ value: { label: '失业在家', kind: 'other' }, display: '失业在家', p: 0.6 }], evidence: ['r1'] },
      { target: 'period.stage', options: [{ value: { label: 'between jobs after being laid off', kind: 'other' }, display: 'laid off', p: 0.6 }], evidence: ['r1'] },
      { target: 'basics.birth', options: [{ value: '2099', display: '2099', p: 0.6 }], evidence: ['r1'] },
      { target: 'basics.birth', options: [], evidence: ['r1'] },
      { target: 'period.residence', options: [{ value: { city: '新加坡' }, display: '新加坡', p: 0.6 }], evidence: [] },
    ] }, batch, { now: NOW });
    expect(out).toEqual([]);
    expect(normalizeModelGuesses(null, batch)).toEqual([]);
  });

  it('分批：按条数和字数切；交给模型的只有关于你本人的、看得见的、不是密封占位的；给模型的话里有编号和白名单', () => {
    const many = Array.from({ length: GUESS_BUDGET.perCall.episodes + 5 }, (_, i) => ep(`e${i}`, `第 ${i} 条`));
    expect(batchEpisodes(many).map((b) => b.length)).toEqual([GUESS_BUDGET.perCall.episodes, 5]);
    const picked = pickEpisodes([ep('mine', '我 2014 年搬到新加坡'), ep('other', '我妈 1960 年生', { subject: { name: '妈妈', role: 'hearsay' } }), ep('old', '很久以前', { created_at: '2020-01-01T00:00:00Z' })], { since: '2026-01-01T00:00:00Z' });
    expect(picked.map((e) => e.id)).toEqual(['mine']);
    const [sys, user] = understandMessages([ep('mine', '我 2014 年搬到新加坡')], { today: '2026-11-27' });
    expect(sys.content).toContain('basics.birth');
    expect(sys.content).toContain('失业');
    expect(user.content).toContain('[r1]');
    expect(user.content).toContain('今天是 2026-11-27');
  });
});

describe('真引擎：夜里那一趟', () => {
  let t; let api;
  beforeAll(async () => { t = await createRealTestHost(); api = createApi(t.host); });
  const stub = (guesses) => { const calls = []; const fn = async (messages) => { calls.push(messages); return { guesses: guesses(messages) }; }; fn.calls = calls; return fn; };
  const birthFrom = () => [{ target: 'basics.birth', options: [{ value: '1994', display: '1994', p: 0.6 }], evidence: ['r1'] }];

  it('开关不是 on 不调模型；开着：读新记录、存下推测、记下这一趟；推测那一栏里出现', async () => {
    const u = 'guess-night-u1';
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: '2010 年进了理工学院，读了三年', writeOrigin: 'test' });
    const run = stub(birthFrom);
    expect(await runGuessNight(u, { env: {}, runTaskFn: run, now: NOW })).toMatchObject({ ran: false, reason: 'switch_off' });
    expect(run.calls).toHaveLength(0);
    const at = new Date();   // 记录的记下时间是真钟，这一段也用真钟
    const r = await runGuessNight(u, { env: ON, runTaskFn: run, now: at });
    expect(r).toMatchObject({ ran: true, calls: 1, added: 1 });
    expect(readStoredGuesses(u)).toEqual([expect.objectContaining({ target: 'basics.birth', method: 'model', status: 'open' })]);
    expect(readGuessMeta(u)).toEqual({ ran_at: at.toISOString(), trigger: 'weekly' });
    expect(openGuesses(u).items.find((g) => g.question_id === 'Q-B-02')?.options[0]).toMatchObject({ display: '1994' });
    // 下一趟只看上一次以后的新记录：没有新的就不调模型
    const again = stub(birthFrom);
    await runGuessNight(u, { env: ON, runTaskFn: again, now: new Date(at.getTime() + 7 * 86_400_000) });
    expect(again.calls).toHaveLength(0);
  });

  it('「让 Gedo 推测」关了：不调模型，存下的推测删掉；暂停记忆：不跑、不删', async () => {
    const u = 'guess-night-u2';
    writeStoredGuesses(u, [{ target: 'basics.birth', options: [{ value: '1994', display: '1994', p: 0.6 }], evidence: [{ kind: 'episode', id: 'x' }] }]);
    t.ports.seed.setSettings(u, { privacy_settings: { pause_memory: true } });
    expect(await runGuessNight(u, { env: ON, runTaskFn: stub(birthFrom), now: NOW })).toMatchObject({ ran: false, reason: 'paused' });
    expect(readStoredGuesses(u)).toHaveLength(1);
    t.ports.seed.setSettings(u, { privacy_settings: { allow_guess: false } });
    const run = stub(birthFrom);
    expect(await runGuessNight(u, { env: ON, runTaskFn: run, now: NOW })).toMatchObject({ ran: false, reason: 'guess_off' });
    expect(run.calls).toHaveLength(0);
    expect(readStoredGuesses(u)).toEqual([]);
  });

  it('导入后那一晚：只读上一次以后导入完的那几包里的记录；没有新导入的不跑；导完那一刻盖 ingested_at；预算按次数截', async () => {
    const u = 'guess-night-u3';
    const src = SourceStore.createSource(u, { type: 'text', title: '简历摘录.txt' });
    expect(src.ingested_at).toBeUndefined();
    SourceStore.updateSource(u, src.id, { status: 'done' });
    const stamped = SourceStore.getSource(u, src.id).ingested_at;
    expect(typeof stamped).toBe('string');
    SourceStore.updateSource(u, src.id, { status: 'review' });
    expect(SourceStore.getSource(u, src.id).ingested_at).toBe(stamped);
    for (let i = 0; i < GUESS_BUDGET.perCall.episodes * (GUESS_BUDGET.import.calls + 1); i++) {
      api['capture.write']({ userId: u, type: 'important_info', contentRaw: `简历第 ${i} 行：2010–2013 理工学院`, writeOrigin: 'test', sourceId: src.id });
    }
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: '对话里说的：今天下雨', writeOrigin: 'test' });
    const run = stub(birthFrom);
    const r = await runGuessNight(u, { trigger: 'import', env: ON, runTaskFn: run, now: new Date() });
    expect(r.ran).toBe(true);
    expect(run.calls.length).toBe(GUESS_BUDGET.import.calls);
    expect(run.calls.every((m) => !m[1].content.includes('今天下雨'))).toBe(true);
    const later = stub(birthFrom);
    expect(await runGuessNight(u, { trigger: 'import', env: ON, runTaskFn: later, now: new Date(Date.now() + 1000) })).toMatchObject({ ran: false, reason: 'no_new_import' });
    expect(later.calls).toHaveLength(0);
  });
});
