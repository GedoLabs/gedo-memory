// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 去重按值不按字面（evals/memory-bench/ASSESSMENT.md §2 A5 / §6.5 P2）。
 *
 * 要防的故障：用户改口——「My favorite color is blue」之后说「…is green」——两句的字面
 * 近重复分数很高，单轮（Dice ≥ 0.82）或复盘（≥ 0.66）把新值当成旧值的复述丢掉，
 * 于是「现在是什么」永远答成旧值。LongMemEval 的 knowledge-update 78 题全是这一类。
 *
 * 三层断言：
 *   ① 纯函数：值不同（颜色 / 体重 / 公司 / 否定 / 中文替换）不判重，措辞变体仍判重；
 *   ② store.findDuplicateCapture（单轮抽取与 createCapture 共用的那道闸）；
 *   ③ 复盘路（review-extract 的 0.66 与既有碎片比对）；
 *   ④ 值冲突（分级存储路由「近重复但值不同 → 待确认」）用更严的 factValuesConflict：换说法、词形变化、
 *      缩写、只多出细节都不算冲突——factValuesDiffer 把这些都算「值不同」，对去重是对的，对「要不要问用户」太松。
 *
 * Run: npx vitest run test/ported/dedup-fact-values.test.mjs
 *
 * ../helpers/ported-host.mjs（建账号落在假端口种子上）；③ 复盘路两条（reviewConversationWindow 与既有碎片比对，会话经
 * store.addConversationMessage 种）不搬——会话级复盘归 tasks（ingestHooks.afterSession），会话归 chat；随之去掉只给 ③ 用的
 * reviewConversationWindow import。① 前两组与 ④「去重那条判据不动」跳过（待修（适配器）：dedup 适配器没导出 factValuesDiffer / isSameFact）。
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';

const nextJson = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    chatToText: async () => ({ content: '' }),
    runTask: async () => ({ json: nextJson.shift() ?? { should_extract: false, extractions: [] } }),
  }),
}));

const { isSameFact, factValuesDiffer, factValuesConflict, numbersOrDatesDiffer, isNearDuplicate } = await import('../../src/lib/dedup.mjs');
const { looksSuperseded, findValueConflicts } = await import('../../src/memory/supersede.mjs');
const { Store } = await import('../helpers/ported-host.mjs');
const { captureMemory } = await import('../../src/memory/capture.mjs');

const store = Store();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `dedupval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'Asia/Singapore' });
  users.push(u);
  return u;
}
beforeEach(() => { nextJson.length = 0; vi.stubEnv('ENABLE_LLM', 'true'); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { for (const u of users) await store.wipeUser(u.id); });

describe('① 值不同的近重复不是重复', () => {
  const changed = [
    ['My favorite color is blue', 'My favorite color is green'],
    ['I weigh 78 kg', 'I weigh 71 kg'],
    ['我现在体重 78 公斤', '我现在体重 71 公斤'],
    ['I work at Acme as a product manager', 'I work at Globex as a product manager'],
    ['我最喜欢的颜色是蓝色', '我最喜欢的颜色是绿色'],
    ['I like spicy food', "I don't like spicy food"],
    ['The lease ends on 2026-03-01', 'The lease ends on 2026-04-01'],
  ];
  for (const [a, b] of changed) {
    it(`「${a}」→「${b}」`, () => { // 待修（适配器）：src/lib/dedup.mjs 没导出 factValuesDiffer / isSameFact（只在 store.slice.mjs 里私有一份）
      expect(factValuesDiffer(a, b)).toBe(true);
      // 复盘那条最松的线都不得判重
      expect(isSameFact(a, b, 0.66)).toBe(false);
      expect(isSameFact(a, b)).toBe(false);
    });
  }

  it('这几对按字面本来是会被吞的（否则这组测试证明不了什么）', () => {
    expect(isNearDuplicate('My favorite color is blue', 'My favorite color is green', 0.66)).toBe(true);
    expect(isNearDuplicate('I weigh 78 kg', 'I weigh 71 kg', 0.66)).toBe(true);
    expect(isNearDuplicate('我最喜欢的颜色是蓝色', '我最喜欢的颜色是绿色', 0.66)).toBe(true);
  });
});

describe('① 措辞变体仍判重', () => {
  const variants = [
    ['完成90天英语目标', '完成 90 天英语目标'],
    ['I live in Singapore', 'I live in Singapore now'],
    ['I go running every morning', 'I go running every mornings'],
    ['I run 3 times a week', 'I run 3 times a week.'],
    ['Paid 1,200 for the visa', 'Paid 1200 for the visa'],
    ['我每周跑三次步', '我每周跑步三次'],
  ];
  for (const [a, b] of variants) {
    it(`「${a}」≡「${b}」`, () => { // 待修（适配器）：src/lib/dedup.mjs 没导出 factValuesDiffer / isSameFact（只在 store.slice.mjs 里私有一份）
      expect(factValuesDiffer(a, b)).toBe(false);
      expect(isSameFact(a, b, 0.66)).toBe(true);
    });
  }
});

describe('① 纠正取代用的是同一条数字 / 日期判据', () => {
  it('numbersOrDatesDiffer：只有一边带数字不算不同', () => {
    expect(numbersOrDatesDiffer('跑了 5 公里', '跑了 10 公里')).toBe(true);
    expect(numbersOrDatesDiffer('跑了五公里', '跑了 5 公里')).toBe(false);
  });
  it('looksSuperseded 行为不变：措辞相近、换了城市＝取代；数字不同＝交给用户', () => {
    expect(looksSuperseded('我住在北京', '我住在上海')).toBe(true);
    expect(looksSuperseded('跑了 5 公里', '跑了 10 公里')).toBe(false);
  });
});

describe('② findDuplicateCapture：改口不被当成重复', () => {
  it('已存「最喜欢蓝色」，再来「最喜欢绿色」不命中；原话复述仍命中', () => {
    const u = freshUser();
    store.createCapture(u.id, { kind: 'memory', status: 'saved', payload: { type: 'important_info', content: 'My favorite color is blue' } });
    expect(store.findDuplicateCapture(u.id, { kind: 'memory', payload: { content: 'My favorite color is green' } })).toBeNull();
    expect(store.findDuplicateCapture(u.id, { kind: 'memory', payload: { content: 'My favorite color is blue.' } })).toBeTruthy();
  });

  it('体重 78 → 71：createCapture 自己那道防线也放行，库里两条都在', () => {
    const u = freshUser();
    const a = store.createCapture(u.id, { kind: 'memory', status: 'pending', payload: { content: 'I weigh 78 kg' } });
    const b = store.createCapture(u.id, { kind: 'memory', status: 'pending', payload: { content: 'I weigh 71 kg' } });
    expect(b.id).not.toBe(a.id);
    expect(store.listCaptures(u.id, { status: 'pending' }).map((c) => c.payload.content).sort())
      .toEqual(['I weigh 71 kg', 'I weigh 78 kg']);
  });

  it('换了公司：Acme → Globex 不命中', () => {
    const u = freshUser();
    store.createCapture(u.id, { kind: 'memory', status: 'saved', payload: { content: 'I work at Acme as a product manager' } });
    expect(store.findDuplicateCapture(u.id, { kind: 'memory', payload: { content: 'I work at Globex as a product manager' } })).toBeNull();
  });
});

describe('④ 值冲突只认真的「值换了」', () => {
  const conflicts = [
    ['My favorite color is blue', 'My favorite color is green'],
    ['I weigh 78 kg', 'I weigh 71 kg'],
    ['我现在体重 78 公斤', '我现在体重 71 公斤'],
    ['I work at Acme as a product manager', 'I work at Globex as a product manager'],
    ['我最喜欢的颜色是蓝色', '我最喜欢的颜色是绿色'],
    ['I like spicy food', "I don't like spicy food"],
    ['The lease ends on 2026-03-01', 'The lease ends on 2026-04-01'],
    ['I moved to Denver for the new job last spring', 'I moved to Austin for the new job last spring'],
    ['My library card lets me borrow 12 books at a time, not 8', 'My library card lets me borrow 10 books at a time, not 6'],
    ['我住在北京', '我住在上海'],
    ['I got my sister a pair of earrings', 'I got my mom a pair of earrings'],
    ['I work at a bank', 'I work at a startup'],
    ['I no longer live in Boston', 'I live in Boston'],
    ['我喜欢吃辣', '我不喜欢吃辣'],
  ];
  for (const [a, b] of conflicts) {
    it(`冲突：「${a}」↔「${b}」`, () => {
      expect(factValuesConflict(a, b)).toBe(true);
      expect(factValuesConflict(b, a)).toBe(true);
    });
  }

  // 开发集两跑里旧判据标出的「冲突」几乎全是这几种形状（例句是自拟的，不取自数据集）
  const sameThing = [
    ["I've been thinking about learning the cello", "I'm thinking about learning the cello"],
    ['I finished my first half marathon at the riverside park', 'I completed my first half marathon at the riverside park'],
    ['I have been using the loyalty app at the bakery near my office', 'I use the loyalty app at the bakery near my office'],
    ["I've been tracking my car's fuel use and getting around 30 miles per gallon", "I've been tracking my car's fuel use and averaging 30 miles per gallon"],
    ["I'm planning to visit my aunt next month", 'I plan to visit my aunt next month'],
    ["I'm not sure which laptop to buy", "I'm still unsure which laptop to buy"],
    ['The best part of the NYC trip was the jazz bar', 'The best part of the New York City trip was the jazz bar'],
    ['I fixed my bike on May 3rd', 'I fixed my bike on May 3rd and the new chain cost 25'],
    // 10-22 开发集重跑里剩下的 6 条误报的形状（例句自拟）：动词换词、引号粘在专名上、否定换说法、复合词
    ['I have a factory in Poland that produces wooden climbing holds', 'I have a factory in Poland that makes wooden climbing holds'],
    ['I got my standing desk from the furniture store on May 2nd', 'I bought my standing desk from the furniture store on May 2nd.'],
    ['I use chamomile tea to help me relax before bed', 'I use chamomile tea to help me unwind before bed.'],
    ['I plan to start with The Republic and The Art of War', 'I might start with "The Republic" and "The Art of War".'],
    ['I met Sam at a wedding and we have been hanging out, but I am not sure where it is going', 'I met Sam at a wedding and we have been hanging out, where it is going is unclear'],
    ['My main skincare concern is dryness around my nose', 'My main skin concern is dryness around my nose.'],
    // 10-22 最后复测剩下的两条误报的形状（例句自拟）：所有格、否定被改写掉
    ['I upgraded my phone storage from 128GB to 256GB', "I upgraded my phone's storage from 128GB to 256GB."],
    ['I started painting again after not touching a brush for years', 'I started painting again after years'],
  ];
  for (const [a, b] of sameThing) {
    it(`不冲突：「${a}」↔「${b}」`, () => {
      expect(factValuesConflict(a, b)).toBe(false);
      expect(factValuesConflict(b, a)).toBe(false);
    });
  }

  it('已知局限：值的位置上换一个同义词（my head → my mind）、或同一件事前后两个日期（看房 22 日 / 出价 25 日）仍按冲突问', () => {
    // 开发集近重复 144 + 185 对里各出现 0 次与 1 次；真遇到了，代价是多问一句，不是丢一条
    expect(factValuesConflict('I go running in the mornings to clear my head', 'I go running in the mornings to clear my mind')).toBe(true);
    expect(factValuesConflict('I put in an offer on a townhouse in the Elm neighborhood on March 25th', 'I saw a townhouse in the Elm neighborhood on March 22')).toBe(true);
  });

  it('去重那条判据不动：这些换说法对去重仍算「值不同」（宁可多存一条）', () => { // 待修（适配器）：src/lib/dedup.mjs 没导出 factValuesDiffer / isSameFact（只在 store.slice.mjs 里私有一份）
    expect(factValuesDiffer(...sameThing[0])).toBe(true);
    expect(factValuesDiffer(...sameThing[3])).toBe(true);
  });

  it('findValueConflicts：库里那条换个说法再说一遍不算冲突，数字换了才算', () => {
    const u = freshUser();
    captureMemory({
      store, userId: u.id, type: 'important_info', contentRaw: "I've been tracking my car's fuel use and getting around 30 miles per gallon",
      source: 'auto_extract', writeOrigin: 'chat_auto', embed: false,
    });
    expect(findValueConflicts(u.id, { content: "I've been tracking my car's fuel use and averaging 30 miles per gallon" })).toEqual([]);
    const hit = findValueConflicts(u.id, { content: "I've been tracking my car's fuel use and getting around 34 miles per gallon" });
    expect(hit).toHaveLength(1);
    expect(hit[0].content).toContain('around 30 miles');
  });
});
