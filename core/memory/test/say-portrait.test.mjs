// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「说一句就改」画像那段话：说的那句记成一条「你说的」，
 * 当晚（他自己那边的夜里）照着重写，没写成不落空的一版。模型是假的。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import * as Mem from '../src/memory/memory-file.service.mjs';
import { computeIdentity } from '../src/memory/engines/identity-engine.mjs';
import { runPortraitForAll } from '../src/memory/engines/scheduled-jobs.mjs';
import { sayBench } from './support/say-bench.mjs';

let x;
/** 这一条测试里的人：夜里那趟只看得到他们。 */
let mine = [];
beforeAll(async () => { x = await sayBench('say-portrait'); x.t.ports.users.listAll = () => mine.map((id) => ({ id })); });
afterAll(() => x.done());
const at = (iso) => vi.setSystemTime(new Date(iso));
beforeEach(() => { mine = []; vi.stubEnv('ENABLE_LLM', 'true'); vi.stubEnv('FEATURE_TASK_COMMAND', 'true'); vi.useFakeTimers({ now: new Date('2026-12-25T02:00:00Z'), toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

const SAID = '不是少接单，是这个季度只接一家。';
const WAS = '在小工作室主导产品设计。宁可少接几单，也要把一件事讲清楚。';
const NEW = '在小工作室主导产品设计。这个季度只接一家，把一件事讲清楚。';
/** 上海的夜里 3 点 20、4 点 20。 */
const NIGHT = '2026-12-25T19:20:00Z';
const LATER = '2026-12-25T20:20:00Z';

const hear = (userId, text, more = {}) => x.call(userId, 'POST', '/v1/memory/command', { text, page: 'portrait', ...more });
const apply = (userId, ops) => x.call(userId, 'POST', '/v1/memory/command/apply', { ops });
const say = async (userId, text = SAID) => { const r = await apply(userId, [{ op: 'portrait.say', text }]); expect(r).toMatchObject({ status: 200, ok: true }); return r; };
const page = (userId) => x.call(userId, 'GET', '/v1/memory/identity');
const versions = (userId) => Mem.getIdentityVersions(userId);

/** 重写那段话的模型这次怎么答（写成函数的，每次现算）；回它看到的几份。 */
function writer(answer) {
  const seen = [];
  x.t.kernel.llm.answers.set('memory.chat', async ({ messages }) => {
    seen.push({ rules: messages[0].content, draft: JSON.parse(messages[1].content) });
    return { text: JSON.stringify(typeof answer === 'function' ? await answer() : answer) };
  });
  return seen;
}
/** 一个已经有那段话的人。 */
async function someone(settings) {
  const u = x.newUser(settings);
  mine.push(u);
  writer({ summary: WAS, strengths: ['讲清楚一件事'] });
  await computeIdentity(u, { useLLM: true, trigger: 'weekly' });
  expect((await page(u)).model.summary).toBe(WAS);
  return u;
}

describe('听懂一句', () => {
  it('说那段话哪里不对：存的是他整句原话，不是模型抄的那几个字；一处、撤得回，直接改', async () => {
    const u = await someone();
    Mem.savePeriod(u, { kind: 'residence', label: '无锡', start: '2020' });
    const prompt = x.model({ ops: [['m1', 'portrait', '这个季度只接一家']] });
    expect(await hear(u, SAID)).toEqual({ status: 200, kind: 'ops', ops: [{ op: 'portrait.say', text: SAID }], confirm: false, source: 'model', today: '2026-12-25' });
    // 给它看的：那段话、基础事实，别的没有
    expect(prompt()).toContain(JSON.stringify([{ a: 'm1', portrait: WAS, location: '无锡', location_since: '2020' }]));
  });

  it('一句话里还说了基础事实：两样都写，先给他看；只说了基础事实，和那一页上一样', async () => {
    const u = await someone();
    const text = '我九月搬到上海了，那段话里还写着无锡';
    x.model({ ops: [['m1', 'portrait', '那段话里还写着无锡'], ['m1', 'location', '上海'], ['m1', 'location_since', '2026-09']] });
    const both = await hear(u, text);
    expect(both).toMatchObject({ kind: 'ops', confirm: true, ops: [{ op: 'portrait.say', text }, { op: 'period.put', field: 'location', set: { kind: 'residence', label: '上海', start: { value: '2026-09' } } }] });
    expect(await apply(u, both.ops)).toMatchObject({ ok: true, applied: 2 });

    x.model({ ops: [['m1', 'call_me', '阿远']] });
    expect(await hear(u, '叫我阿远就行')).toMatchObject({ kind: 'ops', confirm: true, ops: [{ op: 'basics.set', field: 'call_me', value: '阿远' }] });
  });

  it('前面说过一句、这一句是在回答问他的：存说那段话的那一句，问他的那句不算他说的', async () => {
    const u = await someone();
    Mem.savePeriod(u, { kind: 'residence', label: '无锡', start: '2020' });
    const first = `我搬到上海了。${SAID}`;
    x.model({ ops: [['m1', 'portrait', '这个季度只接一家'], ['m1', 'location', '上海'], ['m1', 'location_since', '2026-09']] });
    expect((await hear(u, '九月', { before: ['Gedo：这个季度只接一家，对吗？', first, 'Gedo：什么时候搬到上海的？'] })).ops[0]).toEqual({ op: 'portrait.say', text: first });
    // 模型没照抄：用这一句
    x.model({ ops: [['m1', 'portrait', '只接一家客户']] });
    expect((await hear(u, SAID)).ops).toEqual([{ op: 'portrait.say', text: SAID }]);
  });

  it('在问、只说了不对：不记', async () => {
    const u = await someone();
    x.model({ kind: 'ask' });
    expect(await hear(u, '这段是怎么来的？')).toMatchObject({ kind: 'ask' });
    x.model({ kind: 'unclear' });
    expect(await hear(u, '这段不对')).toMatchObject({ kind: 'unclear' });
    expect(Mem.countEpisodes(u)).toBe(0);
  });
});

describe('记成一条「你说的」', () => {
  it('是一条他自己写的记忆；页面上多一格，写着刚说的和今晚会不会重写；撤掉就都没了', async () => {
    const u = await someone();
    const before = await page(u);
    expect(before).not.toHaveProperty('said');
    const r = await say(u);
    const [ep] = Mem.listEpisodes(u);
    expect(ep).toMatchObject({ content_raw: SAID, provenance: { kind: 'user_stated' }, type: 'important_info' });
    const said = { tonight: true, items: [{ episode_id: ep.id, text: SAID, at: '2026-12-25T02:00:00.000Z' }] };
    expect(r.done).toEqual([{ index: 0, op: 'portrait.say', id: ep.id, row: said }]);
    // 只多这一格，别的一个字不动；总览里的那一份也一样
    expect(await page(u)).toEqual({ ...before, said });
    const { status: _, said: __, ...identity } = await page(u);
    expect((await x.call(u, 'GET', '/v1/memory/overview')).identity).toEqual({ ...identity, said });

    at('2026-12-25T03:00:00Z');
    await say(u, '我也不是「宁可」，是没时间。');
    expect((await page(u)).said.items.map((i) => i.text)).toEqual(['我也不是「宁可」，是没时间。', SAID]);

    expect(await apply(u, r.undo)).toMatchObject({ ok: true });
    expect((await page(u)).said.items.map((i) => i.text)).toEqual(['我也不是「宁可」，是没时间。']);
    expect(Mem.listEpisodes(u).map((e) => e.content_raw)).toEqual(['我也不是「宁可」，是没时间。']);
  });

  it('那一条后来改了，照改过的；删了、标了不让 AI 提起，就不算了', async () => {
    const u = await someone();
    const { done: [{ id }] } = await say(u);
    const r = await apply(u, [{ op: 'memory.edit', episode_id: id, set: { content_raw: '这个季度只接两家。' } }]);
    expect((await page(u)).said.items).toMatchObject([{ episode_id: r.done[0].id, text: '这个季度只接两家。' }]);
    expect(await x.call(u, 'PATCH', '/v1/me/episodes/:id', { ai_excluded: true }, { id: r.done[0].id })).toMatchObject({ ai_excluded: true });
    expect(await page(u)).not.toHaveProperty('said');
    const [{ id: other }] = (await say(u)).done;
    expect(await x.call(u, 'DELETE', '/v1/me/episodes/:id', undefined, { id: other })).toMatchObject({ status: 200 });
    expect(await page(u)).not.toHaveProperty('said');
  });

  it('今晚写不了的说清楚：模型没开、他不让 AI 处理、记忆暂停着。照样记下', async () => {
    const u = await someone();
    expect((await say(u)).done[0].row.tonight).toBe(true);
    vi.stubEnv('ENABLE_LLM', 'false');
    expect((await page(u)).said.tonight).toBe(false);
    vi.stubEnv('ENABLE_LLM', 'true');
    x.t.ports.identity.patchSettings(u, { privacy_settings: { pause_memory: true } });
    expect((await say(u, '再说一句')).done[0].row).toMatchObject({ tonight: false, items: [{ text: '再说一句' }, { text: SAID }] });
    x.t.ports.identity.patchSettings(u, { privacy_settings: { pause_memory: false }, ai_consent: { status: 'declined' } });
    expect((await page(u)).said.tonight).toBe(false);
  });

  it('空的、太长的不收', async () => {
    const u = x.newUser();
    for (const text of ['', '  ', null, '字'.repeat(4001)]) expect(await apply(u, [{ op: 'portrait.say', text }])).toEqual({ status: 400, error: 'invalid_op', index: 0 });
  });
});

describe('当晚照着重写', () => {
  it('到了他自己那边的夜里才写，写一次；写进去的是他说的，那一格收掉', async () => {
    const [u, far] = [await someone(), await someone({ timezone: 'America/New_York' })];
    await say(u); await say(far);
    const seen = writer({ summary: NEW });
    await runPortraitForAll();   // 上海上午 10 点，纽约晚上 9 点
    at('2026-12-25T18:20:00Z');  // 上海夜里 2 点 20
    await runPortraitForAll();
    expect(seen).toEqual([]);

    at(NIGHT);
    await runPortraitForAll();
    expect(seen).toHaveLength(1);
    expect(seen[0].draft).toMatchObject({ last_summary: WAS, said: [{ on: '2026-12-25', text: SAID }] });
    expect(seen[0].rules).toContain('以他说的为准');
    const now = await page(u);
    expect(now).toMatchObject({ version: 2, trigger: 'said', method: 'llm', model: { summary: NEW } });
    expect(now).not.toHaveProperty('said');
    expect(await page(far)).toMatchObject({ version: 1, said: { tonight: true } });

    at(LATER);
    await runPortraitForAll();
    expect(seen).toHaveLength(1);
    at('2026-12-26T08:20:00Z');  // 纽约夜里 3 点 20
    await runPortraitForAll();
    expect(seen).toHaveLength(2);
    expect((await page(far)).model.summary).toBe(NEW);
  });

  it('没写成：不落空的一版，下一个钟点再试', async () => {
    const u = await someone();
    await say(u);
    at(NIGHT);
    for (const answer of [() => { throw new Error('down'); }, { strengths: ['手艺'] }, { summary: '' }]) {
      writer(answer);
      await runPortraitForAll();
      expect(versions(u)).toHaveLength(1);
      expect(await page(u)).toMatchObject({ model: { summary: WAS }, said: { tonight: true } });
    }
    at(LATER);
    writer({ summary: NEW });
    await runPortraitForAll();
    expect(await page(u)).toMatchObject({ version: 2, model: { summary: NEW } });
  });

  it('那一条已经删了、他不让 AI 处理、记忆暂停着、模型关着：不叫模型', async () => {
    const [gone, declined, paused, off] = [await someone(), await someone(), await someone(), await someone()];
    const { undo } = await say(gone);
    await apply(gone, undo);
    await say(declined); x.t.ports.identity.patchSettings(declined, { ai_consent: { status: 'declined' } });
    await say(paused); x.t.ports.identity.patchSettings(paused, { privacy_settings: { pause_memory: true } });
    const seen = writer({ summary: NEW });
    at(NIGHT);
    await runPortraitForAll();
    await say(off);
    vi.stubEnv('ENABLE_LLM', 'false');
    await runPortraitForAll();
    expect(seen).toEqual([]);
  });

  it('一晚说了七句：七句都带上，一句不漏；以后每次重写只带最近五句', async () => {
    const u = await someone();
    for (let i = 1; i <= 7; i += 1) { at(`2026-12-25T02:0${i}:00Z`); await say(u, `第 ${i} 句`); }
    const seen = writer({ summary: NEW });
    at(NIGHT);
    await runPortraitForAll();
    expect(seen[0].draft.said.map((s) => s.text)).toEqual([7, 6, 5, 4, 3, 2, 1].map((i) => `第 ${i} 句`));
    expect(await page(u)).not.toHaveProperty('said');
    at('2026-12-28T04:00:00Z');
    await computeIdentity(u, { useLLM: true, trigger: 'weekly' });
    expect(seen[1].draft.said.map((s) => s.text)).toEqual([7, 6, 5, 4, 3].map((i) => `第 ${i} 句`));
    // 又说一句：没写过的那句，加上写过的最近五句
    const { undo } = await say(u, '第 8 句');
    await computeIdentity(u, { useLLM: true, trigger: 'weekly' });
    expect(seen[2].draft.said.map((s) => s.text)).toEqual([8, 7, 6, 5, 4, 3].map((i) => `第 ${i} 句`));
    // 撤掉一句，上一版不给看了：前面说过的都得带上
    await apply(u, undo);
    await computeIdentity(u, { useLLM: true, trigger: 'weekly' });
    expect(seen[3].draft.said.map((s) => s.text)).toEqual([7, 6, 5, 4, 3, 2, 1].map((i) => `第 ${i} 句`));
  });

  it('写进去以后又撤了：说的那一格当场收掉，当晚再写一次，上一版不给它看；写完就不再写了', async () => {
    const u = await someone();
    await say(u, '也不是主导，是两个人一起。');
    at('2026-12-25T03:00:00Z');
    const { undo } = await say(u);
    writer({ summary: NEW });
    at(NIGHT);
    await runPortraitForAll();
    expect((await page(u)).model.summary).toBe(NEW);

    at('2026-12-26T02:00:00Z');
    expect(await apply(u, undo)).toMatchObject({ ok: true });
    expect(await page(u)).not.toHaveProperty('said');
    const seen = writer({ summary: '两个人一起做产品设计。' });
    at('2026-12-26T19:20:00Z');
    await runPortraitForAll();
    expect(seen).toHaveLength(1);
    expect(seen[0].draft.said.map((s) => s.text)).toEqual(['也不是主导，是两个人一起。']);
    expect(seen[0].draft).not.toHaveProperty('last_summary');
    expect(seen[0].rules).toContain('- said 是本人看过上一版以后说的，新的在前');
    expect(await page(u)).toMatchObject({ version: 3, model: { summary: '两个人一起做产品设计。' } });
    at('2026-12-26T20:20:00Z');
    await runPortraitForAll();
    expect(seen).toHaveLength(1);
  });

  it('撤掉的是仅有的那一句：给模型的和从没说过的人一样；还没写进去就撤的，不用再写', async () => {
    const [u, early] = [await someone(), await someone()];
    const { undo } = await say(u);
    await apply(early, (await say(early)).undo);
    const seen = writer({ summary: NEW });
    at(NIGHT);
    await runPortraitForAll();
    expect(seen).toHaveLength(1);
    await apply(u, undo);
    at(LATER);
    await runPortraitForAll();
    expect(seen).toHaveLength(2);
    expect(Object.keys(seen[1].draft)).not.toEqual(expect.arrayContaining(['said']));
    expect([Object.keys(seen[1].draft).filter((k) => ['said', 'last_summary'].includes(k)), seen[1].rules.includes('said')]).toEqual([[], false]);
  });

  it('写进去以后标了不让 AI 提起，也算撤了；又放开，再照着写', async () => {
    const u = await someone();
    const { done: [{ id }] } = await say(u);
    writer({ summary: NEW });
    at(NIGHT);
    await runPortraitForAll();
    const flagged = (on) => x.call(u, 'PATCH', '/v1/me/episodes/:id', { ai_excluded: on }, { id });
    await flagged(true);
    const seen = writer({ summary: WAS });
    at(LATER);
    await runPortraitForAll();
    expect([seen.length, seen[0].draft.said]).toEqual([1, undefined]);
    await flagged(false);
    expect((await page(u)).said.items).toMatchObject([{ text: SAID }]);
  });

  it('写进去以后又改了那句：照改过的再写；改的是别的几格不算', async () => {
    const u = await someone();
    const { done: [{ id }] } = await say(u);
    writer({ summary: NEW });
    at(NIGHT);
    await runPortraitForAll();
    await apply(u, [{ op: 'memory.edit', episode_id: id, set: { dimensions: ['career'], nature: 'view' } }]);
    expect(await page(u)).not.toHaveProperty('said');
    await apply(u, [{ op: 'memory.edit', episode_id: id, set: { content_raw: '这个季度只接两家。' } }]);
    expect((await page(u)).said.items).toMatchObject([{ text: '这个季度只接两家。' }]);
    const seen = writer({ summary: '这个季度只接两家。' });
    at(LATER);
    await runPortraitForAll();
    expect(seen[0].draft.said.map((s) => s.text)).toEqual(['这个季度只接两家。']);
    expect(await page(u)).not.toHaveProperty('said');
  });

  it('正在写的时候撤了：写出来的还带着它，下一个钟点再写一次', async () => {
    const u = await someone();
    const { undo } = await say(u);
    at(NIGHT);
    writer(async () => { await apply(u, undo); return { summary: NEW }; });
    await runPortraitForAll();
    expect(await page(u)).toMatchObject({ version: 2, model: { summary: NEW } });
    const seen = writer({ summary: WAS });
    at(LATER);
    await runPortraitForAll();
    expect([seen.length, (await page(u)).model.summary]).toEqual([1, WAS]);
  });

  it('正在写的那一会儿登记着：注销时等得到它', async () => {
    const [u, quiet] = [await someone(), await someone()];
    await say(u);
    const works = [];
    const seen = writer({ summary: NEW });
    at(NIGHT);
    await runPortraitForAll({ track: (userId, work) => { works.push([userId, typeof work.then, seen.length]); return work; } });
    expect(works).toEqual([[u, 'function', expect.any(Number)]]);
    expect([versions(u).length, versions(quiet).length]).toEqual([2, 1]);
  });

  it('正在写的时候又说了一句：那一句留着，下一次写', async () => {
    const u = await someone();
    await say(u);
    at(NIGHT);
    writer(async () => { at('2026-12-25T19:20:05Z'); await say(u, '也不是主导，是两个人一起。'); at('2026-12-25T19:20:09Z'); return { summary: NEW }; });
    await runPortraitForAll();
    expect(await page(u)).toMatchObject({ version: 2, said: { items: [{ text: '也不是主导，是两个人一起。' }] } });
    const seen = writer({ summary: '两个人一起做产品设计。' });
    at(LATER);
    await runPortraitForAll();
    // 前面那句也还带着：不然又写回去了
    expect(seen.at(-1).draft.said.map((s) => s.text)).toEqual(['也不是主导，是两个人一起。', SAID]);
  });
});

describe('平时每周那次重写', () => {
  it('他说过的一直照着：当晚没写成，每周那次也会带上，写成了就算写进去了', async () => {
    const u = await someone();
    await say(u);
    const seen = writer({ summary: NEW });
    at('2026-12-28T04:00:00Z');
    for (let i = 0; i < 2; i += 1) await computeIdentity(u, { useLLM: true, trigger: 'weekly' });
    expect(seen.map((s) => [s.draft.last_summary, s.draft.said.map((r) => r.text)])).toEqual([[WAS, [SAID]], [NEW, [SAID]]]);
    expect(await page(u)).not.toHaveProperty('said');
  });

  it('没说过什么的人：给模型的一个字不变，也不多留文件', async () => {
    const u = x.newUser();
    const seen = writer({ summary: WAS });
    await computeIdentity(u, { useLLM: true, trigger: 'weekly' });
    expect(Object.keys(seen[0].draft)).toEqual(['growth_stage', 'decision_style', 'risk_tendency', 'strengths', 'weaknesses', 'goal_preferences', 'dimensions', 'momentum']);
    expect(seen[0].rules).toMatch(/^你是一个用户人格建模助手。基于给定的"规则草稿"和用户的语义记忆，输出对用户的精炼理解。\n要求：\n- 不要编造证据之外的结论；\n- strengths\/weaknesses 用更自然、具体的措辞（各 ≤5 条）；\n- summary：2-3 句话，描述"这个人是谁、正在成为什么样的人"，温和、具体、不夸张。\n只输出 JSON：/);
    expect(await page(u)).not.toHaveProperty('said');
  });

  it('模型没答上来：原来那段留着，不换成空的', async () => {
    const u = await someone();
    await say(u);
    at('2026-12-28T04:00:00Z');
    writer(() => { throw new Error('down'); });
    expect(await computeIdentity(u, { useLLM: true, trigger: 'weekly' })).toMatchObject({ version: 2, method: 'rule', model: { summary: WAS } });
    writer({ strengths: ['手艺'] });
    expect(await computeIdentity(u, { useLLM: true, trigger: 'weekly' })).toMatchObject({ version: 3, method: 'llm', model: { summary: WAS } });
    // 说的那句还没写进去，照样等着
    expect((await page(u)).said.items).toMatchObject([{ text: SAID }]);
  });
});
