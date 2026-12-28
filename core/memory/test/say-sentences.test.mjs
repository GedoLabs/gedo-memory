// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 给真模型试的那些句子（fixtures/say-sentences.mjs）：照对的听一遍，「该是什么」对得上、交得进去。真模型那遍在。*/
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { PORTRAITS, fits, rightAnswer, seed, sentences } from './fixtures/say-sentences.mjs';
import { sayBench } from './support/say-bench.mjs';

const TODAY = '2026-12-25';
let x;
beforeAll(async () => {
  vi.stubEnv('ENABLE_LLM', 'true'); vi.stubEnv('FEATURE_TASK_COMMAND', 'true');
  vi.useFakeTimers({ now: new Date(`${TODAY}T02:00:00Z`), toFake: ['Date'] });
  x = await sayBench('say-sentences');
});
afterAll(() => { x.done(); vi.useRealTimers(); vi.unstubAllEnvs(); });

it('每一句都摆得出来，照对的听得出该是什么，要改的都交得进去', async () => {
  const u = x.newUser();
  const all = sentences(TODAY, await seed(x, u, TODAY));
  for (const s of all) {
    x.model((prompt) => rightAnswer(s, prompt));
    const r = await x.call(u, 'POST', '/v1/memory/command', { text: s.text, ...s.at });
    expect(fits(r, s.want), `${s.text}\n${JSON.stringify(r)}`).toBe(true);
    if (r.kind === 'ops') expect(await x.call(u, 'POST', '/v1/memory/command/apply', { ops: r.ops, check: true }), s.text).toEqual({ status: 200, ok: true });
  }
  expect(all.length).toBeGreaterThan(35);
});

it('对不上的看得出来', () => {
  expect([fits({ a: '8 公里', b: 1 }, { a: /8/ }), fits({ a: [1, 2] }, { a: [2, 1] }), fits({}, { a: null })]).toEqual([true, true, true]);
  expect([fits({ a: '5 公里' }, { a: /8/ }), fits({ a: [1, 2] }, { a: [1] }), fits(null, { a: 1 }), fits({ a: 1 }, { a: null })]).toEqual([false, false, false, false]);
  expect(PORTRAITS.map((p) => [p.good(p.right), p.good(p.was)])).toEqual(PORTRAITS.map(() => [true, false]));
});
