// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 给 Gedo 世界的五个只读口的契约用例：真引擎与假实现跑同一套
 *（由 ./contract-suite.mjs 在它的 describe 里调）。每个口三类：正常、边界、属主隔离；最后一条是出口扫描——
 * 把六个口的返回整份序列化，里面不能有别的账号的 id、正文与证据、名字、称呼、「不让 AI 碰」的卡（G10 起加了 reads.reasons）。
 *
 * ctx()：{ h, api, U }——h 带种子入口（seedEntity / seedEpisode / seedDimensionAssessment / seedIdentity / seedPeriod / seedReasons），
 * 真引擎那边用引擎自己的写入函数种（contract.real.test.mjs），假实现用 __seed。
 */
import { it, expect } from 'vitest';
import { readShare, WORLD_DEFAULT_SHARE } from '../src/lib/share-scope.mjs';

const DIMS = ['health', 'career', 'family', 'finance', 'growth', 'social', 'hobby', 'self_realization'];
const day = (n) => `2026-10-${String(n).padStart(2, '0')}T08:00:00.000Z`;

/** 一份八维评估（dimension-engine 落盘的形状）：事业有分，健康有分，其余证据不足。 */
const assessment = () => ({
  generated_at: '2026-11-20T00:00:00.000Z', version: 3,
  dimensions: {
    career: { status: 'scored', score: 7.1, level: 4, level_key: 'thriving', rule_score: 6.8, confidence: 0.8, insight: '晋升答辩准备得很充分——解读原文', signals: { ep_total: 12, ep_30d: 3 }, evidence_episode_ids: ['ep_evidence_a', 'ep_evidence_b'] },
    health: { status: 'scored', score: 4.2, level: 3, level_key: 'growing', insight: '膝伤复查——解读原文', signals: { ep_total: 5 }, evidence_episode_ids: ['ep_evidence_h'] },
    finance: { status: 'scored', score: 6, level: 4, level_key: 'thriving', signals: { ep_total: 2 }, evidence_episode_ids: [] },
    family: { status: 'insufficient', confidence: 0.1, signals: { ep_total: 1 }, evidence_episode_ids: [] },
  },
});

export function worldReadCases(ctx) {
  // 世界键（world:<id>）的范围：没设过＝世界的默认档；over 是抽屉里调过的几项（纯函数，真假两边同一份）
  const world = (_api, over = {}) => readShare({ ...over }, { defaults: WORLD_DEFAULT_SHARE });

  // ── G1 ──────────────────────────────────────────────────────────────────────
  it('G1 reads.events：带种类、图鉴卡编号、维度、状态、记录时间、来源四等；名字换成关系词，地点到城', async () => {
    const { h, api, U } = ctx();
    const bro = await h.seedEntity(U.u1, { name: '李明', relation: '哥哥' });
    await h.seedEpisode(U.u1, {
      contentRaw: '和李明一起搬到了杭州西湖区文三路。后面还有第二句细节不该出去', entityIds: [bro.id], dimensions: ['family'], authority: 'user_authored', createdAt: day(3),
      eventTime: { value: '2024-06', precision: 'month' },
      lifeEvent: { kind: 'relocation', level: 'major', status: 'happened', provenance: 'user', place: { name: '西湖区文三路 138 号', city: '杭州', country: 'CN' }, transition: { from: '上海', to: '杭州' } },
    });
    const r = api['reads.events'](U.u1, { share: world(api) });
    expect(r.schema).toBe('gedo/v1#events');
    expect(r.source_grades).toEqual(['self_written', 'self_confirmed', 'bulk_accepted', 'auto_or_external']);
    expect(r.count).toBe(1);
    const e = r.items[0];
    expect(e).toMatchObject({
      type: 'key_event', recorded_at: day(3), status: 'active', source_grade: 'self_written', dimensions: ['family'], entity_ids: [bro.id],
      event_time: { value: '2024-06', precision: 'month' },
      life_event: { kind: 'relocation', level: 'major', status: 'happened', place: { city: 'Hangzhou', country: 'CN' } },
    });
    expect(e.summary).toContain('你哥哥');
    const out = JSON.stringify(r);
    expect(out).not.toContain('李明');
    expect(out).not.toContain('文三路 138');   // 地点只到城
    expect(out).not.toContain('第二句');        // 只有第一句
    expect(r.next_cursor).toBeNull();
  });

  it('11-29 出口脱敏：常用词（工作室、城市、小区、超市、办公室）原样过去，门牌、路号、楼号单元照旧遮（World 走查「挡上线」第 1 条）', async () => {
    const { h, api, U } = ctx();
    const plain = ['2021 年 3 月在新加坡开了自己的工作室', '2019 年搬到了一个新的城市', '在公司办公室加班到很晚', '住进了一个老小区', '周末常去楼下的超市'];
    const addr = ['住在阳光小区 3 栋 2 单元', '搬到了杭州西湖区文三路 138 号'];
    let i = 1;
    for (const s of [...plain, ...addr]) await h.seedEpisode(U.u1, { contentRaw: s, authority: 'user_authored', createdAt: day(i++) });
    await h.seedPeriod(U.u1, { kind: 'work', label: '澄工作室', start: '2021' });
    await h.seedPeriod(U.u1, { kind: 'stage', label: '在阳光小区 3 栋 2 单元的那几年', start: '2015', end: '2018' });
    const summaries = api['reads.events'](U.u1, { share: world(api) }).items.map((e) => e.summary);
    for (const s of plain) expect(summaries).toContain(s);
    const masked = summaries.filter((s) => !plain.includes(s));
    expect(masked).toHaveLength(addr.length);
    for (const s of masked) {
      expect(s).toContain('[ADDRESS]');
      expect(s).not.toMatch(/阳光|3 栋|2 单元|文三路|138|西湖区/);
    }
    const labels = api['reads.basics'](U.u1, { share: world(api) }).periods.map((p) => p.label);
    expect(labels).toContain('澄工作室');
    const stage = labels.find((l) => l && l !== '澄工作室');
    expect(stage).toContain('[ADDRESS]');
    expect(stage).not.toMatch(/阳光|3 栋|2 单元/);
  });

  it('G1 这条记忆自己标的地点（12-22）：只到城和国家、带上谁标的；人生大事自己有地点的不另给，认不出城的、带敏感类收起来的不给', async () => {
    const { h, api, U } = ctx();
    const put = (contentRaw, n, place, extra = {}) => h.seedEpisode(U.u1, { contentRaw, authority: 'user_authored', createdAt: day(n), annotations: { place }, ...extra });
    const tokyo = await put('在东京办了一次客户工作坊', 1, { name: '东京涩谷某大厦 3 楼', city: '东京', country: 'JP' });
    const mine = await put('在大阪见了老同学', 2, { name: '大阪', city: '大阪', country: 'JP', by: 'you' });
    const both = await put('搬到了杭州', 3, { name: '上海', city: '上海', country: 'CN' }, { lifeEvent: { kind: 'relocation', provenance: 'user', place: { name: '杭州', city: '杭州', country: 'CN' } } });
    const unknown = await put('在外婆家过年', 4, { name: '外婆家', city: null, country: null });
    const sick = await put('在东京住院做了手术', 5, { name: '东京', city: '东京', country: 'JP' }, { lifeEvent: { kind: 'health', provenance: 'user' } });
    const by = Object.fromEntries(api['reads.events'](U.u1, { share: world(api, { sensitive: 'summary' }) }).items.map((e) => [e.id, e]));
    expect(by[tokyo.id].place).toEqual({ city: 'Tokyo', country: 'JP', by: 'gedo' });
    expect(by[mine.id].place).toEqual({ city: 'Osaka', country: 'JP', by: 'you' });
    expect(by[both.id].place).toBeUndefined();
    expect(by[both.id].life_event.place).toMatchObject({ city: 'Hangzhou' });
    expect(by[unknown.id].place).toBeUndefined();
    expect(by[sick.id]).toMatchObject({ withheld: true });
    expect(by[sick.id].place).toBeUndefined();
    expect(JSON.stringify(by)).not.toMatch(/涩谷|外婆家"|某大厦/);
    // 世界的默认档（敏感类不给）：带敏感类的整条都不出
    expect(api['reads.events'](U.u1, { share: world(api) }).items.map((e) => e.id)).not.toContain(sick.id);
  });

  it('G1 来源四等：七档 authority 各落哪一等（缺的不猜，落最低）', async () => {
    const { h, api, U } = ctx();
    const want = { user_authored: 'self_written', user_confirmed: 'self_confirmed', auto_saved: 'bulk_accepted', ai_adopted: 'bulk_accepted', external: 'auto_or_external' };
    let i = 1;
    for (const authority of Object.keys(want)) await h.seedEpisode(U.u1, { contentRaw: `第 ${i} 条 ${authority}`, authority, createdAt: day(i++) });
    const got = Object.fromEntries(api['reads.events'](U.u1, { share: world(api) }).items.map((e) => [e.summary.split(' ').pop(), e.source_grade]));
    expect(got).toEqual(want);
  });

  it('G1 来源四等 × 收法（G11）：一次收一批的不算本人确认，落 bulk_accepted；单条收下的仍是 self_confirmed', async () => {
    const { h, api, U } = ctx();
    const at = day(9);
    await h.seedEpisode(U.u1, { contentRaw: '一条 single', authority: 'user_confirmed', createdAt: day(1), annotations: { confirmed_via: 'single', confirmed_at: at } });
    await h.seedEpisode(U.u1, { contentRaw: '一条 batch', authority: 'user_confirmed', createdAt: day(2), annotations: { confirmed_via: 'batch', confirmed_at: at } });
    await h.seedEpisode(U.u1, { contentRaw: '一条 old', authority: 'user_confirmed', createdAt: day(3) }); // 11-25 以前收下的：没有 confirmed_via
    const got = Object.fromEntries(api['reads.events'](U.u1, { share: world(api) }).items.map((e) => [e.summary.split(' ').pop(), e.source_grade]));
    expect(got).toEqual({ single: 'self_confirmed', batch: 'bulk_accepted', old: 'self_confirmed' });
  });

  it('G1 边界：只取人生事件、翻页不重不漏、since、坏游标抛 invalid、空账号空集', async () => {
    const { h, api, U } = ctx();
    expect(api['reads.events'](U.u1, { share: world(api) })).toMatchObject({ count: 0, items: [], next_cursor: null });
    for (let i = 1; i <= 5; i++) {
      await h.seedEpisode(U.u1, { contentRaw: `普通第 ${i} 条`, authority: 'user_authored', createdAt: day(i) });
      await h.seedEpisode(U.u1, { contentRaw: `节点第 ${i} 条`, authority: 'user_authored', createdAt: day(i + 10), lifeEvent: { kind: 'career', level: 'minor', provenance: 'user' } });
    }
    const life = api['reads.events'](U.u1, { share: world(api), lifeOnly: true });
    expect(life.count).toBe(5);
    expect(life.items.every((e) => e.life_event?.kind === 'career')).toBe(true);

    const seen = [];
    let cursor = null; let pages = 0;
    do {
      const page = api['reads.events'](U.u1, { share: world(api), limit: 4, cursor });
      seen.push(...page.items.map((e) => e.id));
      cursor = page.next_cursor; pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(10);
    expect(new Set(seen).size).toBe(10);
    const all = api['reads.events'](U.u1, { share: world(api), limit: 200 }).items;
    expect(seen).toEqual(all.map((e) => e.id));
    expect(all.map((e) => e.recorded_at)).toEqual([...all.map((e) => e.recorded_at)].sort().reverse());   // 新的在前

    expect(api['reads.events'](U.u1, { share: world(api), since: day(13) }).count).toBe(3);
    expect(() => api['reads.events'](U.u1, { share: world(api), cursor: 'not-a-cursor' })).toThrow(/cursor/);
    expect(() => api['reads.events'](U.u1, { share: world(api), since: 'yesterday' })).toThrow(/since/);
    expect(() => api['reads.events']('', {})).toThrow(/userId/);
    expect(api['reads.events'](U.u1, { share: world(api), limit: 9999 }).count).toBe(10);
  });

  it('G1 闸：未确认的、虚构的、敏感类、提到「不让 AI 碰」的人的都不出；暂停记忆回空集 + notice', async () => {
    const { h, api, U } = ctx();
    const ex = await h.seedEntity(U.u1, { name: '王芳', relation: '前同事', ai_excluded: true });
    const ok = await h.seedEpisode(U.u1, { contentRaw: '去年换了新工作', authority: 'user_confirmed', createdAt: day(1), lifeEvent: { kind: 'career', provenance: 'user' } });
    await h.seedEpisode(U.u1, { contentRaw: '还没确认的一条', authority: 'provisional', status: 'provisional', createdAt: day(2) });
    await h.seedEpisode(U.u1, { contentRaw: '平行人生里我去了火星', tags: ['parallel_world'], authority: 'user_confirmed', createdAt: day(3) });
    await h.seedEpisode(U.u1, { contentRaw: '上周住院做了手术', authority: 'user_authored', createdAt: day(4), lifeEvent: { kind: 'health', subkind: 'hospital_stay', provenance: 'user' } });
    await h.seedEpisode(U.u1, { contentRaw: '和王芳吃了顿饭', entityIds: [ex.id], authority: 'user_authored', createdAt: day(5) });
    const r = api['reads.events'](U.u1, { share: world(api) });
    expect(r.items.map((e) => e.id)).toEqual([ok.id]);

    // 世界范围把敏感类调到「只给一句概括」：有这么一条，但不带原文、地点与卡
    const s = api['reads.events'](U.u1, { share: world(api, { sensitive: 'summary' }) });
    const held = s.items.find((e) => e.withheld);
    expect(held).toMatchObject({ withheld: true, entity_ids: [], life_event: { kind: 'health' } });
    expect(held.life_event.subkind).toBe('hospital_stay');                   // 11-25：细种类是「种类」的一部分，带敏感类的也给
    expect(held.sensitive_classes).toEqual(['health']);                       // 11-25：给出是哪一类，只有类名
    expect(s.items.filter((e) => !e.withheld).every((e) => e.sensitive_classes === undefined)).toBe(true);
    expect(held.summary).not.toMatch(/住院|手术/);

    h.ports.seed.setSettings(U.u1, { privacy_settings: { pause_memory: true } });
    expect(api['reads.events'](U.u1, { share: world(api) })).toMatchObject({ count: 0, items: [], notice: 'memory_paused_by_owner' });
  });

  it('G9 主语：主角不是你的带 subject（在场 / 听说 / 拿不准，存量没这一项的算拿不准）；名字不出，卡对得上给关系词', async () => {
    const { h, api, U } = ctx();
    const mom = await h.seedEntity(U.u1, { name: '张秀英', relation: '妈妈' });
    const a = await h.seedEpisode(U.u1, { contentRaw: '陪张秀英去逛公园', authority: 'user_authored', createdAt: day(1), annotations: { subject: { name: '张秀英', entity_id: mom.id, role: 'present' } } });
    const b = await h.seedEpisode(U.u1, { contentRaw: '听说老陈换了工作', authority: 'user_authored', createdAt: day(2), annotations: { subject: { name: '老陈', role: 'hearsay' } } });
    const c = await h.seedEpisode(U.u1, { contentRaw: '小美搬去了东京', authority: 'user_authored', createdAt: day(3), annotations: { subject: { name: '小美' } } });
    const d = await h.seedEpisode(U.u1, { contentRaw: '我开始学日语', authority: 'user_authored', createdAt: day(4) });
    const byId = (share) => Object.fromEntries(api['reads.events'](U.u1, { share }).items.map((e) => [e.id, e]));
    const got = byId(world(api));
    expect(got[a.id].subject).toEqual({ role: 'present', relation: '妈妈', entity_id: mom.id });
    expect(got[b.id].subject).toEqual({ role: 'hearsay' });
    expect(got[c.id].subject).toEqual({ role: 'unsure' });
    expect(got[d.id]).not.toHaveProperty('subject');
    expect(JSON.stringify(Object.values(got).map((e) => e.subject ?? null))).not.toMatch(/张秀英|老陈|小美/);
    // 人一律隐去的范围：只给 role
    expect(byId(world(api, { people: 'hide' }))[a.id].subject).toEqual({ role: 'present' });
  });

  it('G9 reads.conflicts：同一类、说的像是同一件事、年份差 1–3 年的成对给出；只出 id 与类目；出不去的那条不成对', async () => {
    const { h, api, U } = ctx();
    const moved = (year, extra = {}) => h.seedEpisode(U.u1, {
      contentRaw: `${year} 年搬到新加坡`, authority: 'user_authored', createdAt: day(Number(year) - 2000),
      eventTime: { value: String(year), precision: 'year' }, lifeEvent: { kind: 'relocation', provenance: 'user' }, ...extra,
    });
    const a = await moved(2019);
    const b = await moved(2020);
    await moved(2010);                                                     // 差得太远：两件事
    await moved(2021, { authority: 'provisional', status: 'provisional' }); // 出不去：不成对
    await h.seedEpisode(U.u1, { contentRaw: '2020 年在新加坡换了工作', authority: 'user_authored', createdAt: day(30), eventTime: { value: '2021', precision: 'year' }, lifeEvent: { kind: 'career', provenance: 'user' } });
    const r = api['reads.conflicts'](U.u1, { share: world(api) });
    expect(r.schema).toBe('gedo/v1#conflicts');
    expect(r.count).toBe(1);
    expect(r.items.map((x) => [[x.a, x.b].sort(), x.kind])).toEqual([[[a.id, b.id].sort(), 'relocation']]);
    expect(Object.keys(r.items[0]).sort()).toEqual(['a', 'b', 'kind']);
    expect(api['reads.conflicts'](U.u2, { share: world(api) })).toMatchObject({ count: 0, items: [] });
    expect(() => api['reads.conflicts']('')).toThrow(/userId/);
    // 「关系和婚育」一类（G15）同 reads.events：敏感类不给时那几条不进对，只给一句概括时才成对
    const wed = (year) => h.seedEpisode(U.u2, {
      contentRaw: `${year} 年和小周结婚了`, authority: 'user_authored', createdAt: day(Number(year) - 2000),
      eventTime: { value: String(year), precision: 'year' }, lifeEvent: { kind: 'relationship', provenance: 'user' },
    });
    await wed(2018); await wed(2019);
    expect(api['reads.conflicts'](U.u2, { share: world(api) }).items).toEqual([]);
    expect(api['reads.conflicts'](U.u2, { share: world(api, { sensitive: 'summary' }) }).count).toBe(1);
    h.ports.seed.setSettings(U.u1, { privacy_settings: { pause_memory: true } });
    expect(api['reads.conflicts'](U.u1, { share: world(api) })).toMatchObject({ count: 0, items: [], notice: 'memory_paused_by_owner' });
  });

  it('G1 属主隔离：别人的事件读不到', async () => {
    const { h, api, U } = ctx();
    await h.seedEpisode(U.u1, { contentRaw: '只属于 u1', authority: 'user_authored', lifeEvent: { kind: 'career', provenance: 'user' } });
    expect(api['reads.events'](U.u2, { share: world(api) }).items).toEqual([]);
  });

  it('G1 整理时从正文里推的时间（12-22）：带 guessed；你自己写的、写明了的不带', async () => {
    const { h, api, U } = ctx();
    const guess = await h.seedEpisode(U.u1, { contentRaw: '上周五去了杭州', authority: 'user_authored', createdAt: day(5), eventTime: { value: '2026-10-09', precision: 'day', label: '上周五', approximate: true, guessed: true } });
    const own = await h.seedEpisode(U.u1, { contentRaw: '2007 年学会了游泳', authority: 'user_authored', createdAt: day(6), eventTime: { value: '2007', precision: 'year' } });
    const timeOf = (id) => api['reads.events'](U.u1, { share: world(api) }).items.find((x) => x.id === id)?.event_time ?? null;
    expect(timeOf(guess.id)).toEqual({ value: '2026-10-09', precision: 'day', approximate: true, guessed: true });
    expect(timeOf(own.id)).toEqual({ value: '2007', precision: 'year', approximate: true });
  });

  // §9「P3 续二」②：没写年份的「大学毕业那年」「大二那年」按你给的锚点算出的那一段，锚点世界本来就看得到才给
  it('G1 算出的时间：出生年在基础事实里才给（带 inferred）；旧问卷的生日不给；碎片自己有年份的不动；关了推测不给', async () => {
    const { h, api, U } = ctx();
    const job = await h.seedEpisode(U.u1, { contentRaw: '大学毕业那年在杭州找到了第一份工作', authority: 'user_authored', createdAt: day(5), lifeEvent: { kind: 'career', provenance: 'user' } });
    const own = await h.seedEpisode(U.u1, { contentRaw: '高三那年在杭州学会了游泳', authority: 'user_authored', createdAt: day(6), eventTime: { value: '2007', precision: 'year' } });
    const timeOf = (id) => api['reads.events'](U.u1, { share: world(api) }).items.find((x) => x.id === id)?.event_time ?? null;
    expect(timeOf(job.id)).toBeNull();
    api['profile.update'](U.u1, { core_identity: { birthday: '1990-05-01' } });
    expect(timeOf(job.id)).toBeNull();   // 旧问卷的生日世界看不到，由它算出的不给
    api['profile.update'](U.u1, { core_identity: { basics: { birth: { value: '1990-05', precision: 'month' } } } });
    expect(timeOf(job.id)).toEqual({ value: '2012', precision: 'year', approximate: true, inferred: true });
    expect(timeOf(own.id)).toEqual({ value: '2007', precision: 'year', approximate: true });
    expect(JSON.stringify(api['reads.events'](U.u1, { share: world(api) }))).not.toMatch(/1990|basis|一般/);   // 依据那一行不给
    h.ports.seed.setSettings(U.u1, { privacy_settings: { allow_guess: false } });
    expect(timeOf(job.id)).toBeNull();
  });

  it('G1 算出的时间：锚点是你说的入学年时，那一句在范围里才给；跨年的带 end', async () => {
    const { h, api, U } = ctx();
    const said = await h.seedEpisode(U.u1, { contentRaw: '2008 年考上了浙江大学', authority: 'user_authored', createdAt: day(4), dimensions: ['growth'] });
    const swim = await h.seedEpisode(U.u1, { contentRaw: '大二那年在杭州学会了游泳', authority: 'user_authored', createdAt: day(5), dimensions: ['health'] });
    const timeOf = (share) => api['reads.events'](U.u1, { share }).items.find((x) => x.id === swim.id)?.event_time ?? null;
    expect(timeOf(world(api))).toEqual({ value: '2009-09', end: { value: '2010-08', precision: 'month' }, precision: 'month', approximate: true, inferred: true });
    const narrow = world(api, { exclude_dims: ['growth'] });
    expect(api['reads.events'](U.u1, { share: narrow }).items.map((x) => x.id)).not.toContain(said.id);
    expect(timeOf(narrow)).toBeNull();   // 锚点那一句不在这一次的范围里
  });

  it('G1 算出的时间：time.inferredTimes 给分身页的是同一份（带依据一行，不带锚点）；不是这个人的拿不到', async () => {
    const { h, api, U } = ctx();
    const job = await h.seedEpisode(U.u1, { contentRaw: '大学毕业那年在杭州找到了第一份工作', authority: 'user_authored', createdAt: day(5), lifeEvent: { kind: 'career', provenance: 'user' } });
    api['profile.update'](U.u1, { core_identity: { basics: { birth: { value: '1990-05', precision: 'month' } } } });
    const all = api['time.inferredTimes'](U.u1, { lang: 'zh' });
    expect(all[job.id]).toEqual({ value: '2012', precision: 'year', approximate: true, basis: ['你 1990 年出生；中国大陆一般 22 岁大学毕业'] });
    expect(api['time.inferredTimes'](U.u2)).toEqual({});
    expect(() => api['time.inferredTimes']()).toThrow(/userId/);
  });

  // ── G2 ──────────────────────────────────────────────────────────────────────
  it('G2 reads.entities：人只给关系词，地点到城，别的类型给名字；能按类型筛', async () => {
    const { h, api, U } = ctx();
    const mom = await h.seedEntity(U.u1, { name: '张秀英', aliases: ['老妈'], relation: '妈妈', facts: [{ k: 'birthday', v: '1962-03-08' }], note: '住在老家', dimensions: ['family'] });
    const home = await h.seedEntity(U.u1, { type: 'place', name: '外婆家的院子', facts: [{ k: 'city', v: '成都' }, { k: 'meaning', v: '童年' }] });
    const org = await h.seedEntity(U.u1, { type: 'org', name: '星河科技' });
    const r = api['reads.entities'](U.u1, { share: world(api) });
    expect(r.schema).toBe('gedo/v1#entities');
    expect(r.count).toBe(3);
    const by = Object.fromEntries(r.items.map((e) => [e.id, e]));
    expect(by[mom.id]).toEqual({ id: mom.id, type: 'person', dimensions: ['family'], relation: '妈妈' });
    expect(by[home.id]).toEqual({ id: home.id, type: 'place', dimensions: [], city: 'Chengdu', country: 'CN' });
    expect(by[org.id]).toEqual({ id: org.id, type: 'org', dimensions: [], name: '星河科技' });
    const out = JSON.stringify(r);
    for (const leak of ['张秀英', '老妈', '1962-03-08', '住在老家', '外婆家的院子', '童年']) expect(out).not.toContain(leak);
    expect(api['reads.entities'](U.u1, { share: world(api), types: ['place'] }).items.map((e) => e.id)).toEqual([home.id]);
  });

  it('G2 边界：「不让 AI 碰」的卡、范围里点名排除的人、带勾掉维度的卡不出；people=hide 时关系词也不给；空账号空集', async () => {
    const { h, api, U } = ctx();
    expect(api['reads.entities'](U.u1, { share: world(api) })).toMatchObject({ count: 0, items: [] });
    const keep = await h.seedEntity(U.u1, { name: '陈晨', relation: '朋友' });
    await h.seedEntity(U.u1, { name: '赵四', relation: '房东', ai_excluded: true });
    const named = await h.seedEntity(U.u1, { name: '孙七', relation: '同事' });
    await h.seedEntity(U.u1, { type: 'object', name: '理财账户的 U 盾', dimensions: ['finance'] });
    const r = api['reads.entities'](U.u1, { share: world(api, { exclude_people: [named.id], exclude_dims: ['finance'] }) });
    expect(r.items.map((e) => e.id)).toEqual([keep.id]);
    const hidden = api['reads.entities'](U.u1, { share: world(api, { people: 'hide' }) });
    expect(hidden.items.find((e) => e.id === keep.id)).toMatchObject({ type: 'person', relation: null });
    expect(() => api['reads.entities'](null)).toThrow(/userId/);
  });

  it('12-25 不给的那个人没了人物卡（删了、改成了别的类型）：写着他名字的事、家里点到他的那一位照样不给', async () => {
    const { h, api, U } = ctx();
    const shop = await h.seedEntity(U.u1, { type: 'org', name: '孙七小馆' });
    for (const [n, contentRaw] of ['和孙七去了海边', '老孙搬来同住', '在孙七小馆吃了饭', '周末去爬山'].entries()) {
      await h.seedEpisode(U.u1, { contentRaw, authority: 'user_authored', createdAt: day(n + 1) });
    }
    api['profile.update'](U.u1, { core_identity: { basics: { family: [{ name: '孙七', relation: '表哥', entity_id: 'gone-card' }, { name: '李小妹', relation: '妹妹' }] } } });
    const read = (share) => [
      api['reads.events'](U.u1, { share }).items.map((e) => e.summary),
      api['reads.basics'](U.u1, { share }).basics.family,
      api['reads.entities'](U.u1, { share }).items.map((e) => e.id),
    ];
    expect(read(world(api))).toEqual([['周末去爬山', '在孙七小馆吃了饭', '老孙搬来同住', '和孙七去了海边'], [{ relation: '表哥' }, { relation: '妹妹' }], [shop.id]]);
    const kept = { exclude_people: ['gone-card'], people_names: [{ id: 'gone-card', name: '孙七', aliases: ['老孙'] }] };
    expect(read(world(api, kept))).toEqual([['周末去爬山'], [{ relation: '妹妹' }], [shop.id]]);
    // 名字没留下的只有编号认得出；从名单里拿掉的，留着的名字不算数
    expect(read(world(api, { exclude_people: ['gone-card'] }))[1]).toEqual([{ relation: '妹妹' }]);
    expect(read(world(api, { ...kept, exclude_people: [] }))[0]).toHaveLength(4);
    // 名单里的那张卡不是人：它的名字也算
    expect(read(world(api, { exclude_people: [shop.id] }))).toEqual([['周末去爬山', '老孙搬来同住', '和孙七去了海边'], [{ relation: '表哥' }, { relation: '妹妹' }], []]);
  });

  it('G2 属主隔离：别人的卡读不到', async () => {
    const { h, api, U } = ctx();
    await h.seedEntity(U.u1, { name: '陈晨', relation: '朋友' });
    expect(api['reads.entities'](U.u2, { share: world(api) }).items).toEqual([]);
  });

  // ── G3 ──────────────────────────────────────────────────────────────────────
  it('G3 reads.dimensions：分、档、状态、证据条数；健康与财务不带授权就是 not_shared', async () => {
    const { h, api, U } = ctx();
    await h.seedDimensionAssessment(U.u1, assessment());
    const r = api['reads.dimensions'](U.u1, { share: world(api) });
    expect(r.schema).toBe('gedo/v1#dimensions');
    expect(r.generated_at).toBe('2026-11-20T00:00:00.000Z');
    expect(Object.keys(r.dimensions).sort()).toEqual([...DIMS].sort());
    expect(r.dimensions.career).toEqual({ status: 'scored', score: 7.1, level: 4, level_key: 'thriving', evidence_count: 12 });
    expect(r.dimensions.family).toEqual({ status: 'insufficient', evidence_count: 1 });
    expect(r.dimensions.growth).toEqual({ status: 'insufficient', evidence_count: 0 });
    expect(r.dimensions.health).toEqual({ status: 'not_shared' });
    expect(r.dimensions.finance).toEqual({ status: 'not_shared' });
    const out = JSON.stringify(r);
    for (const leak of ['解读原文', 'ep_evidence', 'rule_score', 'signals', 'insight']) expect(out).not.toContain(leak);
  });

  it('你确认过的档：确认以后读口多带一格；撤掉就没有；评不出档的维确认不了；别人的不受影响', async () => {
    const { h, api, U } = ctx();
    await h.seedDimensionAssessment(U.u1, assessment());
    await h.seedDimensionAssessment(U.u2, assessment());
    const done = api['dimensions.confirmLevel'](U.u1, 'career', { at: '2026-11-25T01:00:00.000Z' });
    expect(done).toEqual({ dimension: 'career', level: 4, confirmed: true, confirmed_at: '2026-11-25T01:00:00.000Z' });
    const r = api['reads.dimensions'](U.u1, { share: world(api) });
    expect(r.dimensions.career).toEqual({ status: 'scored', score: 7.1, level: 4, level_key: 'thriving', evidence_count: 12, owner_confirmed: true });
    expect(JSON.stringify(r)).not.toContain('2026-11-25T01:00');                 // 哪一刻确认的不出去
    expect(api['reads.dimensions'](U.u2, { share: world(api) }).dimensions.career.owner_confirmed).toBeUndefined();
    expect(api['dimensions.confirmLevel'](U.u1, 'career', { confirmed: false })).toMatchObject({ confirmed: false, confirmed_at: null });
    expect(api['reads.dimensions'](U.u1, { share: world(api) }).dimensions.career.owner_confirmed).toBeUndefined();
    expect(() => api['dimensions.confirmLevel'](U.u1, 'family')).toThrow(/no level/);
    expect(() => api['dimensions.confirmLevel'](U.u1, 'everything')).toThrow(/unknown dimension/);
    expect(() => api['dimensions.confirmLevel'](undefined, 'career')).toThrow(/userId/);
  });

  it('G3 边界：明确授权才给健康 / 财务（各授各的，认不出的授权不算）；勾掉的维度授权了也不给；没评过全是证据不足', async () => {
    const { h, api, U } = ctx();
    const empty = api['reads.dimensions'](U.u1, { share: world(api) });
    expect(empty.generated_at).toBeNull();
    expect(empty.dimensions.career).toEqual({ status: 'insufficient', evidence_count: 0 });
    expect(empty.dimensions.health).toEqual({ status: 'not_shared' });

    await h.seedDimensionAssessment(U.u1, assessment());
    const onlyHealth = api['reads.dimensions'](U.u1, { share: world(api), sensitiveDims: ['health', 'everything'] });
    expect(onlyHealth.dimensions.health).toEqual({ status: 'scored', score: 4.2, level: 3, level_key: 'growing', evidence_count: 5 });
    expect(onlyHealth.dimensions.finance).toEqual({ status: 'not_shared' });
    const both = api['reads.dimensions'](U.u1, { share: world(api, { exclude_dims: ['finance', 'career'] }), sensitiveDims: ['health', 'finance'] });
    expect(both.dimensions.finance).toEqual({ status: 'not_shared' });
    expect(both.dimensions.career).toEqual({ status: 'not_shared' });
    expect(both.dimensions.health.status).toBe('scored');
    expect(() => api['reads.dimensions'](undefined)).toThrow(/userId/);
  });

  it('G3 属主隔离：别人的评估读不到', async () => {
    const { h, api, U } = ctx();
    await h.seedDimensionAssessment(U.u1, assessment());
    const other = api['reads.dimensions'](U.u2, { share: world(api), sensitiveDims: ['health', 'finance'] });
    expect(other.generated_at).toBeNull();
    expect(Object.values(other.dimensions).every((d) => d.status === 'insufficient')).toBe(true);
  });

  // ── G4 ──────────────────────────────────────────────────────────────────────
  const identity = () => ({
    version: 2, computed_at: '2026-11-19T00:00:00.000Z', method: 'rule',
    model: { risk_tendency: 'bold', risk_tendency_label: '敢闯', decision_style: 'deliberate', decision_style_label: '想清楚再动', growth_stage: 'building', growth_stage_label: '积累期', north_star: '身份模型里的原话' },
    confidence: { risk_tendency: 0.5, decision_style: 0.45, growth_stage: 0.5 },
    changes: ['风险倾向：稳健→敢闯'], evidence: { risk_tendency: ['证据原文一句'] }, evidence_episode_ids: ['ep_evidence_i'],
  });

  it('G4 reads.identityModel：风险倾向、决策风格与各自的可信度', async () => {
    const { h, api, U } = ctx();
    await h.seedIdentity(U.u1, identity());
    const r = api['reads.identityModel'](U.u1);
    expect(r).toEqual({
      schema: 'gedo/v1#identity_model', computed_at: '2026-11-19T00:00:00.000Z',
      model: { risk_tendency: { value: 'bold', confidence: 0.5 }, decision_style: { value: 'deliberate', confidence: 0.45 } },
    });
  });

  it('G4 边界：没算过回 model:null；缺一项只给有的那项；可信度缺失是 null、越界钳到 0–1', async () => {
    const { h, api, U } = ctx();
    expect(api['reads.identityModel'](U.u1)).toEqual({ schema: 'gedo/v1#identity_model', computed_at: null, model: null });
    await h.seedIdentity(U.u1, { computed_at: '2026-11-01T00:00:00.000Z', model: { risk_tendency: 'cautious' }, confidence: { risk_tendency: 7 } });
    expect(api['reads.identityModel'](U.u1).model).toEqual({ risk_tendency: { value: 'cautious', confidence: 1 } });
    await h.seedIdentity(U.u3, { computed_at: '2026-11-01T00:00:00.000Z', model: { decision_style: 'balanced' } });
    expect(api['reads.identityModel'](U.u3).model).toEqual({ decision_style: { value: 'balanced', confidence: null } });
    expect(() => api['reads.identityModel']()).toThrow(/userId/);
  });

  it('G4 属主隔离：别人的身份模型读不到', async () => {
    const { h, api, U } = ctx();
    await h.seedIdentity(U.u1, identity());
    expect(api['reads.identityModel'](U.u2).model).toBeNull();
  });

  // ── G5 ──────────────────────────────────────────────────────────────────────
  it('G16 reads.entities：人物卡带起止、住在一起的几段（取自点名了这张卡的同住时期，只有日子），地点卡带公开 / 个人与写到哪一档；没填的不出这几格', async () => {
    const { h, api, U } = ctx();
    const a = await h.seedEntity(U.u1, { name: '阿杰', relation: '老同学', span: { from: '2012', to: '2019-03', end: 'lost_touch' } });
    const b = await h.seedEntity(U.u1, { name: '老周', relation: '同事' });
    await h.seedPeriod(U.u1, { kind: 'cohabit', label: '和阿杰合租', start: '2012', end: '2014', entity_ids: [a.id] });
    await h.seedPeriod(U.u1, { kind: 'residence', label: '杭州', start: '2015', place: '杭州' });
    const home = await h.seedEntity(U.u1, { type: 'place', entity_type: 'place', name: '家', place_kind: 'personal', place_precision: 'block', facts: [{ k: 'city', v: '杭州' }] });
    const r = api['reads.entities'](U.u1, { share: world(api) });
    const by = Object.fromEntries(r.items.map((x) => [x.id, x]));
    expect(by[a.id]).toMatchObject({ relation: '老同学', span: { from: '2012', to: '2019-03', end: 'lost_touch' }, lived_together: [{ from: '2012', to: '2014' }] });
    expect(by[b.id]).not.toHaveProperty('span');
    expect(by[b.id]).not.toHaveProperty('lived_together');
    expect(by[home.id]).toMatchObject({ type: 'place', city: 'Hangzhou', place_kind: 'personal', precision: 'block' });
    expect(JSON.stringify(r)).not.toMatch(/阿杰|老周/);
    // basics 的同住时期也点名那张卡（只给卡号）；人一律隐去时不给
    const per = api['reads.basics'](U.u1, { share: world(api) }).periods.find((p) => p.kind === 'cohabit');
    expect(per.entity_ids).toEqual([a.id]);
    expect(per).not.toHaveProperty('label');
    expect(api['reads.basics'](U.u1, { share: world(api, { people: 'hide' }) }).periods.find((p) => p.kind === 'cohabit')).not.toHaveProperty('entity_ids');
  });

  it('11-26 reads.entities：关系怎么变过（只有关系词和日子，哪一段是配偶就算「关系和婚育」）；公开地点给名字，个人地点、带敏感类的不给', async () => {
    const { h, api, U } = ctx();
    const boss = await h.seedEntity(U.u1, { name: '王总', relation: '老板', relations: [{ relation: '大学同学', from: '2010', to: '2018' }, { relation: '老板', from: '2018', to: null }] });
    const wen = await h.seedEntity(U.u1, { name: '周晓雯', relation: '朋友', relations: [{ relation: '女朋友', from: '2016', to: '2019' }, { relation: '朋友', from: '2019', to: null }] });
    const school = await h.seedEntity(U.u1, { type: 'place', entity_type: 'place', name: '浙江大学紫金港校区', place_kind: 'public', place_precision: 'district', facts: [{ k: 'city', v: '杭州' }] });
    const office = await h.seedEntity(U.u1, { type: 'place', entity_type: 'place', name: '王总的公司', place_kind: 'public', facts: [{ k: 'city', v: '杭州' }] });
    const clinic = await h.seedEntity(U.u1, { type: 'place', entity_type: 'place', name: '市第一人民医院肿瘤科', place_kind: 'public', facts: [{ k: 'city', v: '杭州' }] });
    const flat = await h.seedEntity(U.u1, { type: 'place', entity_type: 'place', name: '文三路的出租屋', place_kind: 'personal', facts: [{ k: 'city', v: '杭州' }] });
    const shop = await h.seedEntity(U.u1, { type: 'place', entity_type: 'place', name: '文三路 138 号的咖啡馆', place_kind: 'public', facts: [{ k: 'city', v: '杭州' }] });

    const d = api['reads.entities'](U.u1, { share: world(api) });
    const by = Object.fromEntries(d.items.map((x) => [x.id, x]));
    expect(by[boss.id].relation_history).toEqual([{ relation: '大学同学', from: '2010', to: '2018' }, { relation: '老板', from: '2018', to: null }]);
    expect(by[wen.id]).toBeUndefined();                                        // 有一段是女朋友：属「关系和婚育」，默认档不出
    expect(by[school.id]).toMatchObject({ name: '浙江大学紫金港校区', place_kind: 'public', precision: 'district', city: 'Hangzhou' });
    expect(by[office.id].name).toBe('你老板的公司');                            // 名字里的人名换成关系词
    expect(by[clinic.id]).not.toHaveProperty('name');                           // 名字本身带健康：不给
    expect(by[flat.id]).not.toHaveProperty('name');                             // 个人地点：卡名照旧不出
    expect(by[shop.id]).not.toHaveProperty('name');                             // 门牌到号：不给
    expect(JSON.stringify(d)).not.toMatch(/王总|周晓雯|文三路/);

    const s = api['reads.entities'](U.u1, { share: world(api, { sensitive: 'summary' }) });
    expect(s.items.find((x) => x.id === wen.id)).toMatchObject({ relation: '朋友', sensitive_classes: ['relationship'], relation_history: [{ relation: '女朋友', from: '2016', to: '2019' }, { relation: '朋友', from: '2019', to: null }] });
    expect(api['reads.entities'](U.u1, { share: world(api, { people: 'hide' }) }).items.find((x) => x.id === boss.id)).not.toHaveProperty('relation_history');
  });

  it('G5 reads.basics：出生到月、出生地与长大的地方到城、家里人只给关系词、时期；称呼不出', async () => {
    const { h, api, U } = ctx();
    const mom = await h.seedEntity(U.u1, { name: '张秀英', relation: '妈妈' });
    api['profile.update'](U.u1, { core_identity: { basics: {
      birth: { value: '1990-05', precision: 'month' }, birthplace: { name: '成都' }, hometown: { name: '青杠树村三组' }, call_me: '阿哲',
      family: [{ name: '张秀英', relation: '妈妈', entity_id: mom.id }, { name: '刘建国', relation: '爸爸' }],
    } } });
    await h.seedPeriod(U.u1, { kind: 'residence', label: '杭州', start: '2019', place: '杭州' });
    await h.seedPeriod(U.u1, { kind: 'work', label: '星河科技', start: '2019-07', end: '2023-02' });
    await h.seedPeriod(U.u1, { kind: 'partner', label: '和周晓雯在一起', start: '2021' });
    const r = api['reads.basics'](U.u1, { share: world(api) });
    expect(r.schema).toBe('gedo/v1#basics');
    expect(r.basics.birth).toEqual({ value: '1990-05', precision: 'month' });
    expect(r.basics.birthplace).toEqual({ city: 'Chengdu', country: 'CN' });
    expect(r.basics.hometown).toBeNull();   // 词表没收的地名不原样给
    expect(r.basics.family).toEqual([{ relation: '妈妈', entity_id: mom.id }, { relation: '爸爸' }]);
    expect(r.basics).not.toHaveProperty('call_me');
    const by = Object.fromEntries(r.periods.map((p) => [p.kind, p]));
    expect(by.residence).toMatchObject({ kind: 'residence', start: { value: '2019', precision: 'year' }, end: null, status: 'confirmed', place: { city: 'Hangzhou', country: 'CN' } });
    expect(by.residence).not.toHaveProperty('label');
    expect(by.work).toMatchObject({ label: '星河科技', start: { value: '2019-07', precision: 'month' }, end: { value: '2023-02', precision: 'month' } });
    expect(by.partner).toBeUndefined();   // G15：伴侣那一段属「关系和婚育」，世界的默认档（敏感类不给）不出
    const held = api['reads.basics'](U.u1, { share: world(api, { sensitive: 'summary' }) }).periods.find((p) => p.kind === 'partner');
    expect(held).toMatchObject({ kind: 'partner', start: { value: '2021', precision: 'year' }, sensitive_classes: ['relationship'] });
    expect(held).not.toHaveProperty('label');   // 伴侣这一段的标签是人名
    const out = JSON.stringify(r);
    for (const leak of ['张秀英', '刘建国', '阿哲', '周晓雯', '青杠树村']) expect(out).not.toContain(leak);
  });

  it('G5 边界：空账号是空形状；带门牌的地名不出；家里指着「不让 AI 碰」的卡的那一位整条不给', async () => {
    const { h, api, U } = ctx();
    expect(api['reads.basics'](U.u1, { share: world(api) })).toEqual({
      // 11-25 G14：补了性别、兄弟姐妹、父母住哪与每项的来源等级；婚姻状况（G15）只在有、而且范围不是「敏感类不给」时才有这一格
      schema: 'gedo/v1#basics', basics: { birth: null, birthplace: null, hometown: null, family: [], gender: null, siblings: [], parents_city: null }, confirmed_at: {}, source: {}, periods: [],
    });
    const ex = await h.seedEntity(U.u1, { name: '李强', relation: '继父', ai_excluded: true });
    api['profile.update'](U.u1, { core_identity: { basics: {
      birthplace: { name: '人民路 12 号 3 单元' }, family: [{ name: '李强', relation: '继父', entity_id: ex.id }, { name: '李小妹', relation: '妹妹' }],
    } } });
    const r = api['reads.basics'](U.u1, { share: world(api) });
    expect(r.basics.birthplace).toBeNull();
    expect(r.basics.family).toEqual([{ relation: '妹妹' }]);
    expect(api['reads.basics'](U.u1, { share: world(api, { people: 'hide' }) }).basics.family).toEqual([]);
    expect(() => api['reads.basics']('')).toThrow(/userId/);
  });

  it('G5 属主隔离：别人的基础事实与时期读不到', async () => {
    const { h, api, U } = ctx();
    api['profile.update'](U.u1, { core_identity: { basics: { birth: { value: '1990', precision: 'year' } } } });
    await h.seedPeriod(U.u1, { kind: 'school', label: '浙江大学', start: '2008', end: '2012' });
    const other = api['reads.basics'](U.u2, { share: world(api) });
    expect(other.basics.birth).toBeNull();
    expect(other.periods).toEqual([]);
  });

  // ── 决定（MEMORY_LIFE_REDESIGN §3.7，11-26）──────────────────────────────────────
  it('11-26 reads.decisions：问题、选了什么、没选的（名字换关系词）、时间、维度、来源；带来的事只留够得着的；晚的在前', async () => {
    const { h, api, U } = ctx();
    const boss = await h.seedEntity(U.u1, { name: '王总', relation: '老板' });
    const ep = await h.seedEpisode(U.u1, { contentRaw: '辞职去了深圳', authority: 'user_authored', createdAt: day(1) });
    const hidden = await h.seedEpisode(U.u1, { contentRaw: '平行人生里我去了火星', tags: ['parallel_world'], authority: 'user_confirmed', createdAt: day(2) });
    const per = await h.seedPeriod(U.u1, { kind: 'residence', label: '深圳', start: '2019', place: '深圳' });
    await h.seedDecision(U.u1, { question: '去不去深圳', chosen: '跟王总去深圳', alternatives: ['留在杭州', '跟王总去深圳'], decided_at: '2019-03', dimensions: ['career'],
      leads_to: [{ kind: 'episode', id: ep.id }, { kind: 'episode', id: hidden.id }, { kind: 'period', id: per.id }, { kind: 'goal', id: 'goal_1' }], source: 'user' });
    await h.seedDecision(U.u1, { chosen: '报了夜校学设计', decided_at: '2021', dimensions: ['growth'], source: 'chat' });
    const r = api['reads.decisions'](U.u1, { share: world(api) });
    expect(r.schema).toBe('gedo/v1#decisions');
    expect(r.items.map((d) => d.chosen)).toEqual(['报了夜校学设计', '跟你老板去深圳']);
    expect(r.items[1]).toMatchObject({ question: '去不去深圳', alternatives: ['留在杭州'], decided_at: { value: '2019-03' }, dimensions: ['career'], source: 'user',
      leads_to: [{ kind: 'episode', id: ep.id }, { kind: 'period', id: per.id }, { kind: 'goal', id: 'goal_1' }] });
    expect(JSON.stringify(r)).not.toContain('王总');
    expect(api['reads.decisions'](U.u2, { share: world(api) }).items).toEqual([]);
  });

  it('11-26 reads.decisions 边界：带敏感类的默认档不出、只给概括时只有时间维度和类名；勾掉的维不出；暂停记忆为空', async () => {
    const { h, api, U } = ctx();
    await h.seedDecision(U.u1, { question: '要不要离婚', chosen: '先分居一年', decided_at: '2024', dimensions: ['family'] });
    await h.seedDecision(U.u1, { chosen: '换到产品岗', decided_at: '2023', dimensions: ['career'] });
    await h.seedDecision(U.u1, { chosen: '换了一家理财顾问', decided_at: '2023-05', dimensions: ['finance'] });   // 正文带财务：默认档不出
    await h.seedDecision(U.u1, { chosen: '周末不加班', decided_at: '2022', dimensions: ['self_realization'] });
    const d = api['reads.decisions'](U.u1, { share: world(api) });
    expect(d.items.map((x) => x.chosen)).toEqual(['换到产品岗', '周末不加班']);
    const s = api['reads.decisions'](U.u1, { share: world(api, { sensitive: 'summary' }) });
    const split = s.items.find((x) => x.decided_at?.value === '2024');
    expect(s.items.find((x) => x.decided_at?.value === '2023-05')).toMatchObject({ withheld: true, sensitive_classes: ['finance'] });
    expect(split).toMatchObject({ withheld: true, dimensions: ['family'], sensitive_classes: ['relationship'] });
    expect(split).not.toHaveProperty('chosen');
    expect(JSON.stringify(s)).not.toMatch(/离婚|分居/);
    expect(api['reads.decisions'](U.u1, { share: world(api, { exclude_dims: ['self_realization'] }) }).items.map((x) => x.chosen)).toEqual(['换到产品岗']);
    h.ports.seed.setSettings(U.u1, { privacy_settings: { pause_memory: true } });
    expect(api['reads.decisions'](U.u1, { share: world(api) })).toMatchObject({ count: 0, items: [], notice: 'memory_paused_by_owner' });
  });

  it('11-26 decisions.propose：进待确认、同一条回原回执、已经有的回 already、缺选了什么抛 invalid', async () => {
    const { h, api, U } = ctx();
    const a = api['decisions.propose'](U.u1, { question: '要不要读研', chosen: '先工作两年再说', decided_at: '2020', dimensions: ['growth', 'nonsense'], origin: 'world', ref: 'w1' });
    expect(a.status).toBe('pending');
    expect(api['decisions.propose'](U.u1, { chosen: '先工作两年再说', decided_at: '2020-06' })).toEqual({ status: 'pending', receipt_id: a.receipt_id });
    expect(api['inbox.receipt'](U.u1, a.receipt_id)).toMatchObject({ receipt_id: a.receipt_id, kind: 'decision_suggest', status: 'pending', ref: 'w1' });
    const mine = await h.seedDecision(U.u1, { chosen: '搬去新加坡', decided_at: '2022' });
    expect(api['decisions.propose'](U.u1, { chosen: '搬去新加坡', decided_at: '2022-09' })).toEqual({ status: 'already', receipt_id: null, decision_id: mine.id });
    expect(() => api['decisions.propose'](U.u1, { question: '只有问题' })).toThrow(/chosen/);
    expect(() => api['decisions.propose'](undefined, { chosen: 'x' })).toThrow(/userId/);
  });

  it('12-23 decisions.add：你点出来的直接写下，带回看日期与来自哪条发现；拿掉只认这个人的', async () => {
    const { api, U } = ctx();
    const d = api['decisions.add'](U.u1, { question: '家里的事老改期', chosen: '家里的事只排周末', decided_at: '2026-12-23', dimensions: ['family'], review_at: '2027-01-22', from_finding: { key: 'gap:family', kind: 'dim_gap' } });
    expect(d).toMatchObject({ chosen: '家里的事只排周末', source: 'user', review_at: '2027-01-22', from_finding: { key: 'gap:family', kind: 'dim_gap' }, decided_at: { value: '2026-12-23', precision: 'day' } });
    const read = api['reads.decisions'](U.u1, { share: world(api) });
    expect(read.items.map((x) => x.chosen)).toEqual(['家里的事只排周末']);
    expect(JSON.stringify(read)).not.toMatch(/gap:family|review_at/); // 给世界的读口不带这两样
    expect(() => api['decisions.add'](U.u1, { question: '只有问题' })).toThrow(/chosen/);
    expect(api['decisions.get'](U.u1, d.id)).toMatchObject({ id: d.id, chosen: '家里的事只排周末', question: '家里的事老改期' });
    expect(api['decisions.get'](U.u2, d.id)).toBe(null);
    expect(api['decisions.remove'](U.u2, d.id)).toBe(false);
    expect(api['decisions.remove'](U.u1, d.id)).toBe(true);
    expect(api['decisions.remove'](U.u1, d.id)).toBe(false);
    expect(api['decisions.get'](U.u1, d.id)).toBe(null);
  });

  it('11-26 计划闭合：过了日子的计划你说了做没做的带 plan_outcome；没说的不带', async () => {
    const { h, api, U } = ctx();
    const went = await h.seedEpisode(U.u1, { contentRaw: '打算 10 月去东京', authority: 'user_authored', createdAt: day(1), eventTime: { value: '2026-10', precision: 'month' }, lifeEvent: { kind: 'journey', level: 'minor', status: 'upcoming', provenance: 'user' } });
    const skipped = await h.seedEpisode(U.u1, { contentRaw: '打算 9 月考雅思', authority: 'user_authored', createdAt: day(2), eventTime: { value: '2026-09', precision: 'month' }, lifeEvent: { kind: 'education', level: 'minor', status: 'upcoming', provenance: 'user' } });
    const open = await h.seedEpisode(U.u1, { contentRaw: '打算 8 月搬家', authority: 'user_authored', createdAt: day(3), eventTime: { value: '2026-08', precision: 'month' }, lifeEvent: { kind: 'relocation', level: 'minor', status: 'upcoming', provenance: 'user' } });
    await h.seedPlanOutcome(U.u1, went.id, 'done');
    await h.seedPlanOutcome(U.u1, skipped.id, 'missed');
    const by = Object.fromEntries(api['reads.events'](U.u1, { share: world(api), lifeOnly: true }).items.map((e) => [e.id, e]));
    expect(by[went.id].plan_outcome).toBe('done');
    expect(by[skipped.id].plan_outcome).toBe('missed');
    expect(by[open.id]).not.toHaveProperty('plan_outcome');
  });

  // ── G9 拿不准 ──────────────────────────────────────────────────────────────────
  it('G9 拿不准：模型把握不住的人生节点带 life_event.unsure（算不算一件事 / 种类）；你标过的、认不得的不带', async () => {
    const { h, api, U } = ctx();
    const trip = await h.seedEpisode(U.u1, { contentRaw: '上周在东京待了五天，顺便见了客户', authority: 'user_confirmed', createdAt: day(1), lifeEvent: { kind: 'journey', level: 'minor', status: 'happened', provenance: 'extracted', unsure: 'kind' } });
    const vague = await h.seedEpisode(U.u1, { contentRaw: '最近在考虑要不要换工作', authority: 'user_confirmed', createdAt: day(2), lifeEvent: { kind: 'career', level: 'minor', status: 'happened', provenance: 'extracted', unsure: 'is_event' } });
    const mine = await h.seedEpisode(U.u1, { contentRaw: '去年秋天换到了新团队', authority: 'user_authored', createdAt: day(3), lifeEvent: { kind: 'career', level: 'minor', status: 'happened', provenance: 'user', unsure: 'kind' } });
    const odd = await h.seedEpisode(U.u1, { contentRaw: '搬到了新的公寓', authority: 'user_confirmed', createdAt: day(4), lifeEvent: { kind: 'relocation', level: 'minor', status: 'happened', provenance: 'extracted', unsure: 'maybe' } });
    const by = Object.fromEntries(api['reads.events'](U.u1, { share: world(api), lifeOnly: true }).items.map((e) => [e.id, e]));
    expect(by[trip.id].life_event).toMatchObject({ kind: 'journey', unsure: 'kind' });
    expect(by[vague.id].life_event).toMatchObject({ kind: 'career', unsure: 'is_event' });
    expect(by[mine.id].life_event).not.toHaveProperty('unsure');
    expect(by[odd.id].life_event).not.toHaveProperty('unsure');
  });

  // ── G15 关系和婚育 ─────────────────────────────────────────────────────────────
  it('G15 关系和婚育：默认档（敏感类不给）整条不出；「只给一句概括」时只有时间和种类、标 relationship', async () => {
    const { h, api, U } = ctx();
    const wife = await h.seedEntity(U.u1, { name: '周晓雯', relation: '妻子' });
    const girl = await h.seedEntity(U.u1, { name: '周小满', relation: '女儿' });
    const bro = await h.seedEntity(U.u1, { name: '李明', relation: '哥哥' });
    const trip = await h.seedEpisode(U.u1, { contentRaw: '和周晓雯去了京都看红叶', entityIds: [wife.id], authority: 'user_authored', createdAt: day(1), lifeEvent: { kind: 'journey', subkind: 'trip', provenance: 'user' } });
    const wed = await h.seedEpisode(U.u1, { contentRaw: '今天领了证', authority: 'user_authored', createdAt: day(2), lifeEvent: { kind: 'family', subkind: 'marriage', provenance: 'user' } });
    const split = await h.seedEpisode(U.u1, { contentRaw: '前年离婚了，现在一个人住', authority: 'user_authored', createdAt: day(3) });
    const court = await h.seedEpisode(U.u1, { contentRaw: '离婚官司请了律师', authority: 'user_authored', createdAt: day(4) });
    const baby = await h.seedEpisode(U.u1, { contentRaw: '怀孕三个月了', authority: 'user_authored', createdAt: day(5) });
    const job = await h.seedEpisode(U.u1, { contentRaw: '和李明一起换了新工作', entityIds: [bro.id], authority: 'user_authored', createdAt: day(6), lifeEvent: { kind: 'career', provenance: 'user' } });

    // 默认档：这一类整条不出（离婚、怀孕本来就因法律、健康不出）；不是这一类的照常出
    const d = api['reads.events'](U.u1, { share: world(api) });
    expect(d.items.map((e) => e.id)).toEqual([job.id]);
    expect(d.items[0].sensitive_classes).toBeUndefined();

    // 只给一句概括：有这么一条，带类名；只因离婚 / 怀孕几个词才算法律 / 健康的改记这一类，还有律师的两类都留
    const s = api['reads.events'](U.u1, { share: world(api, { sensitive: 'summary' }) });
    const by = Object.fromEntries(s.items.map((e) => [e.id, e]));
    expect(by[trip.id]).toMatchObject({ withheld: true, entity_ids: [], sensitive_classes: ['relationship'], life_event: { kind: 'journey', subkind: 'trip' } });
    expect(by[wed.id]).toMatchObject({ withheld: true, sensitive_classes: ['relationship'], life_event: { kind: 'family', subkind: 'marriage' } });
    expect(by[split.id].sensitive_classes).toEqual(['relationship']);
    expect(by[court.id].sensitive_classes).toEqual(['legal', 'relationship']);
    expect(by[baby.id].sensitive_classes).toEqual(['relationship']);
    expect(by[job.id].withheld).toBeUndefined();
    const out = JSON.stringify(s);
    for (const leak of ['京都', '周晓雯', '妻子', '领了证', '离婚', '怀孕']) expect(out).not.toContain(leak);

    // 「敏感类：给」、你确认过的：不收起来，但照样带类名（11-26：不带的话世界的闸认不出，没勾的照样进去）
    const f = api['reads.events'](U.u1, { share: { ...WORLD_DEFAULT_SHARE, sensitive: 'full' } });
    const open = Object.fromEntries(f.items.map((e) => [e.id, e]));
    expect(open[trip.id].withheld).toBeUndefined();
    expect(open[trip.id].sensitive_classes).toEqual(['relationship']);
    expect(open[court.id].sensitive_classes).toEqual(['legal', 'relationship']);
    expect(open[job.id].sensitive_classes).toBeUndefined();

    // 图鉴：配偶、孩子的卡默认不出；只给概括时出关系词、标这一类
    expect(api['reads.entities'](U.u1, { share: world(api) }).items.map((e) => e.id)).toEqual([bro.id]);
    const ents = Object.fromEntries(api['reads.entities'](U.u1, { share: world(api, { sensitive: 'summary' }) }).items.map((e) => [e.id, e]));
    expect(ents[wife.id]).toMatchObject({ relation: '妻子', sensitive_classes: ['relationship'] });
    expect(ents[girl.id]).toMatchObject({ relation: '女儿', sensitive_classes: ['relationship'] });
    expect(ents[bro.id].sensitive_classes).toBeUndefined();
  });

  it('G15 基础事实：婚姻状况、家里的配偶和孩子默认不出；只给概括时出、标 relationship', async () => {
    const { h, api, U } = ctx();
    const wife = await h.seedEntity(U.u1, { name: '周晓雯', relation: '爱人' });
    api['profile.update'](U.u1, { core_identity: { basics: {
      marital: 'married',
      family: [{ name: '周晓雯', relation: '爱人', entity_id: wife.id }, { name: '小满', relation: 'daughter' }, { name: '刘建国', relation: '爸爸' }],
    } } });
    const d = api['reads.basics'](U.u1, { share: world(api) });
    expect(d.basics.family).toEqual([{ relation: '爸爸' }]);
    expect(d.basics).not.toHaveProperty('marital');
    expect(d).not.toHaveProperty('sensitive_classes');
    expect(d.source).not.toHaveProperty('marital');

    const s = api['reads.basics'](U.u1, { share: world(api, { sensitive: 'summary' }) });
    expect(s.basics.marital).toBe('married');
    expect(s.sensitive_classes).toEqual({ marital: ['relationship'] });
    expect(s.basics.family).toEqual([
      { relation: '爱人', entity_id: wife.id, sensitive_classes: ['relationship'] },
      { relation: 'daughter', sensitive_classes: ['relationship'] },
      { relation: '爸爸' },
    ]);
    expect(JSON.stringify(s)).not.toMatch(/周晓雯|小满|刘建国/);
  });

  // ── G10 找原因的证据 ───────────────────────────────────────────────────────────
  const NOW = '2026-11-20T00:00:00.000Z';
  const daysBefore = (n) => new Date(Date.parse(NOW) - n * 86400000).toISOString();
  /** 种一条情节，再种上判好的证据（真引擎：setEpisodeReasons；假实现：__seed.reasons）。 */
  const judged = async (h, userId, contentRaw, createdAt, reasons, extra = {}) => {
    const ep = await h.seedEpisode(userId, { contentRaw, authority: 'user_authored', createdAt, ...extra });
    if (reasons) await h.seedReasons(userId, [{ id: ep.id, reasons, reasons_at: NOW }]);
    return ep;
  };

  it('G10 reads.reasons：判好的证据给编号、几周前、来源；相反的标 against，大事不设窗标 big；不出正文与编号', async () => {
    const { h, api, U } = ctx();
    const late = await judged(h, U.u1, '这周又加班到凌晨赶方案', daysBefore(8), [{ id: 'health.late_overtime', stance: 'for' }, { id: 'career.long_hours_flat_output', stance: 'for' }]);
    await judged(h, U.u1, '我一般一个月才见一次朋友', daysBefore(23), [{ id: 'social.no_regular_people', stance: 'for', said: true }]);
    await judged(h, U.u1, '最近每周和大学同学聚一次', daysBefore(2), [{ id: 'social.no_regular_people', stance: 'against' }]);
    await judged(h, U.u1, '搬到新加坡以后和以前的朋友都断了联系', daysBefore(300), [{ id: 'social.ties_broken_after_move', stance: 'for' }],
      { eventTime: { value: '2024-03', precision: 'month' }, lifeEvent: { kind: 'relocation', subkind: 'move_city', level: 'major', status: 'happened', provenance: 'user' } });
    await judged(h, U.u1, '报了个吉他班，没坚持下来', daysBefore(500), [{ id: 'hobby.started_not_continued', stance: 'for' }], { eventTime: { value: '2023', precision: 'year' } });
    await judged(h, U.u1, '今天天气不错', daysBefore(1), []);
    await judged(h, U.u1, '刚开始学日语', daysBefore(1), null);                               // 还没判
    await judged(h, U.u1, '清单外的编号不认', daysBefore(4), [{ id: 'career.made_up', stance: 'for' }, { id: 'growth.goals_scattered', stance: 'maybe' }]);

    const r = api['reads.reasons'](U.u1, { share: world(api), now: NOW });
    expect(r).toMatchObject({ schema: 'gedo/v1#reasons', window_weeks: 52, summaries: [], pending: 1 });
    const big = Math.floor((Date.parse(NOW) - Date.UTC(2024, 2, 15)) / (7 * 86400000));
    expect(r.evidence).toEqual([
      { reason: 'social.no_regular_people', weeks_ago: 0, source: 'record', against: true },
      { reason: 'career.long_hours_flat_output', weeks_ago: 1, source: 'record' },
      { reason: 'social.no_regular_people', weeks_ago: 3, source: 'said' },
      { reason: 'social.ties_broken_after_move', weeks_ago: big, source: 'record', big: true },
    ]);
    expect(big).toBeGreaterThan(52);
    const out = JSON.stringify(r);
    for (const leak of ['加班', '新加坡', '吉他', late.id, 'health.late_overtime']) expect(out).not.toContain(leak);   // 健康那一条只走概括
    // 没给 now 用墙钟；now 认不出抛 invalid
    expect(api['reads.reasons'](U.u1, { share: world(api) }).schema).toBe('gedo/v1#reasons');
    expect(() => api['reads.reasons'](U.u1, { share: world(api), now: 'not a date' })).toThrow(/now/);
    expect(() => api['reads.reasons'](undefined)).toThrow(/userId/);
  });

  it('G10 健康、财务：只给 Gedo 这边挑好的一句概括（不带数）；要 sensitiveDims；习惯类要 4 个不同的周，之后有相反的不给', async () => {
    const { h, api, U } = ctx();
    for (const d of [7, 14, 21, 35]) await judged(h, U.u1, '昨晚又只睡了四个小时', daysBefore(d), [{ id: 'health.sleep_short', stance: 'for' }]);
    for (const d of [70, 77, 84, 91]) await judged(h, U.u1, '一整天坐着没动', daysBefore(d), [{ id: 'health.sedentary', stance: 'for' }]);
    await judged(h, U.u1, '重新开始每周去健身房三次', daysBefore(14), [{ id: 'health.sedentary', stance: 'against' }]);
    await judged(h, U.u1, '体检说要复查甲状腺，一直没去', daysBefore(140), [{ id: 'health.checkup_not_followed', stance: 'for' }]);
    for (const d of [7, 14]) await judged(h, U.u1, '手里一点存款都没有', daysBefore(d), [{ id: 'finance.no_reserve', stance: 'for' }]);
    // 「不让 AI 碰」的不算：四个周也凑不出来
    for (const d of [7, 14, 21, 28]) await judged(h, U.u1, '又抽了一包烟', daysBefore(d), [{ id: 'health.smoking_drinking', stance: 'for' }], { aiExcluded: true });

    const none = api['reads.reasons'](U.u1, { share: world(api), now: NOW });
    expect(none.summaries).toEqual([]);
    expect(none.evidence).toEqual([]);                                            // 健康、财务从不给证据点
    const zh = api['reads.reasons'](U.u1, { share: world(api), sensitiveDims: ['health', 'finance', 'everything'], now: NOW, lang: 'zh' });
    expect(zh.summaries).toEqual([
      { reason: 'health.sleep_short', text: '近来睡得少或不规律', sensitive_classes: ['health'] },
      { reason: 'health.checkup_not_followed', text: '体检提示的问题没有跟进', sensitive_classes: ['health'] },
    ]);
    for (const s of zh.summaries) expect(s.text).not.toMatch(/[0-9０-９]/);
    const en = api['reads.reasons'](U.u1, { share: world(api), sensitiveDims: ['health'], now: NOW, lang: 'en' });
    expect(en.summaries.map((s) => s.text)).toEqual(['Sleeping too little or at irregular hours lately', 'A checkup finding was not followed up']);
    // 勾掉的维授权了也不给
    expect(api['reads.reasons'](U.u1, { share: world(api, { exclude_dims: ['health'] }), sensitiveDims: ['health'], now: NOW }).summaries).toEqual([]);
    const out = JSON.stringify(zh);
    for (const leak of ['四个小时', '甲状腺', '存款', '抽了']) expect(out).not.toContain(leak);
    expect(zh.pending).toBe(0);
  });

  it('G10 边界：「敏感类不给」时关系和婚育那一类整条不出，只给概括时标类；勾掉的维不出；暂停记忆为空；别人的读不到', async () => {
    const { h, api, U } = ctx();
    await judged(h, U.u1, '和老婆吵了一架，最近在家说话越来越少', daysBefore(10), [{ id: 'family.only_logistics_talk', stance: 'for' }]);
    await judged(h, U.u1, '周末一个人去爬了山', daysBefore(3), [{ id: 'self.no_time_alone', stance: 'against' }]);
    await judged(h, U.u1, '好久没认识新朋友了', daysBefore(5), [{ id: 'social.no_new_people', stance: 'for' }]);
    await judged(h, U.u1, '还没判的一条', daysBefore(2), null, { aiExcluded: true });   // 被挡下的不数进 pending

    const d = api['reads.reasons'](U.u1, { share: world(api), now: NOW });
    expect(d.evidence.map((e) => e.reason)).toEqual(['self.no_time_alone', 'social.no_new_people']);
    expect(d.pending).toBe(0);
    const s = api['reads.reasons'](U.u1, { share: world(api, { sensitive: 'summary' }), now: NOW });
    expect(s.evidence.find((e) => e.reason === 'family.only_logistics_talk')).toEqual({ reason: 'family.only_logistics_talk', weeks_ago: 1, source: 'record', sensitive_classes: ['relationship'] });
    expect(JSON.stringify(s)).not.toContain('老婆');
    expect(api['reads.reasons'](U.u1, { share: world(api, { exclude_dims: ['social'] }), now: NOW }).evidence.map((e) => e.reason)).toEqual(['self.no_time_alone']);

    expect(api['reads.reasons'](U.u2, { share: world(api), sensitiveDims: ['health', 'finance'], now: NOW })).toMatchObject({ evidence: [], summaries: [], pending: 0 });
    h.ports.seed.setSettings(U.u1, { privacy_settings: { pause_memory: true } });
    expect(api['reads.reasons'](U.u1, { share: world(api), now: NOW })).toMatchObject({ evidence: [], summaries: [], pending: 0, notice: 'memory_paused_by_owner' });
  });

  // ── 出口扫描 ─────────────────────────────────────────────────────────────────
  it('出口：六个口的返回里没有别的账号的 id、没有正文与证据原文、没有名字与称呼、没有「不让 AI 碰」的卡', async () => {
    const { h, api, U } = ctx();
    const OTHER = U.u2;                      // 另一个账号的 id：只该留在行上，不该出现在任何返回里
    await h.seedEntity(U.u2, { name: '别人家的卡', relation: '路人' });
    const friend = await h.seedEntity(U.u1, { name: '周晓雯', aliases: ['小雯'], relation: '女朋友', contributed_by: OTHER, note: `她的账号是 ${OTHER}`, facts: [{ k: 'how_we_met', v: '大学社团认识的' }] });
    const secret = await h.seedEntity(U.u1, { name: '钱老板', relation: '债主', ai_excluded: true, contributed_by: OTHER });
    const secretPlace = await h.seedEntity(U.u1, { type: 'place', name: '秘密基地', facts: [{ k: 'city', v: '深圳' }], ai_excluded: true });
    await h.seedEpisode(U.u1, {
      contentRaw: '和周晓雯在大阪求婚成功。当晚的细节是只有我们知道的原话', entityIds: [friend.id, secretPlace.id], dimensions: ['family'], authority: 'user_authored', createdAt: day(7),
      eventTime: { value: '2025-04-05', precision: 'day', label: '樱花季和周晓雯' },
      lifeEvent: { kind: 'family', level: 'major', provenance: 'user', place: { name: '大阪城公园西之丸庭园', city: '大阪', country: 'JP', entity_id: secretPlace.id } },
    });
    const debt = await h.seedEpisode(U.u1, { contentRaw: '欠钱老板的钱还清了', entityIds: [secret.id], authority: 'user_authored', createdAt: day(8), lifeEvent: { kind: 'finance', provenance: 'user' } });
    await h.seedReasons(U.u1, [{ id: debt.id, reasons: [{ id: 'finance.payment_share_high', stance: 'against' }], reasons_at: NOW }]);
    await h.seedDimensionAssessment(U.u1, assessment());
    await h.seedIdentity(U.u1, identity());
    api['profile.update'](U.u1, { core_identity: { basics: {
      birth: { value: '1991-02', precision: 'month' }, birthplace: { name: '新加坡' }, call_me: '阿哲',
      family: [{ name: '周晓雯', relation: '女朋友', entity_id: friend.id }, { name: '钱老板', relation: '债主', entity_id: secret.id }],
    } } });
    await h.seedPeriod(U.u1, { kind: 'cohabit', label: '和周晓雯同住', start: '2024' });

    const share = world(api, { sensitive: 'summary' });   // 世界范围能调到的最松一档
    const all = {
      events: api['reads.events'](U.u1, { share, limit: 200 }),
      entities: api['reads.entities'](U.u1, { share }),
      dimensions: api['reads.dimensions'](U.u1, { share, sensitiveDims: ['health', 'finance'] }),
      identity: api['reads.identityModel'](U.u1),
      basics: api['reads.basics'](U.u1, { share }),
      reasons: api['reads.reasons'](U.u1, { share, sensitiveDims: ['health', 'finance'], now: NOW }),
    };
    const out = JSON.stringify(all);
    expect(all.events.count).toBeGreaterThan(0);
    expect(all.entities.items.map((e) => e.id)).toEqual([friend.id]);
    // 别的账号的 id、本人的账号 id 都不在
    expect(out).not.toContain(OTHER);
    expect(out).not.toContain(U.u1);
    for (const key of ['user_id', 'contributed_by', 'invite_token', 'evidence_episode_ids', 'content_raw', 'note', 'facts', 'aliases']) expect(out).not.toContain(`"${key}"`);
    // 「不让 AI 碰」的卡：卡不出，引用它的编号也不出，提到它的事件不出
    for (const id of [secret.id, secretPlace.id]) expect(out).not.toContain(id);
    for (const leak of ['钱老板', '债主', '秘密基地']) expect(out).not.toContain(leak);
    // 名字、称呼、正文的第二句、时间标签、事实、精确地点、证据与解读原文
    for (const leak of ['周晓雯', '小雯', '阿哲', '只有我们知道', '樱花季', '大学社团', '西之丸', '解读原文', '证据原文', 'ep_evidence', '身份模型里的原话', '敢闯']) expect(out).not.toContain(leak);
    // 该在的还在：关系词（女朋友的卡属「关系和婚育」，G15 起标上这一类）
    expect(all.entities.items[0]).toMatchObject({ relation: '女朋友', sensitive_classes: ['relationship'] });
    // 求婚那一条属「关系和婚育」（G15）：只有时间和种类，地点也不出
    const proposal = all.events.items.find((e) => e.life_event?.kind === 'family');
    expect(proposal).toMatchObject({ withheld: true, sensitive_classes: ['relationship'] });
    expect(proposal.life_event).not.toHaveProperty('place');
  });
}
