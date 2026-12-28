// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「等你确认」里记忆这一块（1.0 界面第 1 批后 3）：真引擎与假实现同一套用例，由 contract-suite.mjs 带着跑。
 * 只断言归哪一组、写成什么、能不能改和撤；画像变更、复盘、夜里合掉的、推测只有真引擎有，在 waiting.test.mjs。
 * ctx()：{ h, api, U }，同 world-reads-cases.mjs；多用一个 h.decide（一条一条收、不要，两端现在用的那个口）。
 */
import { describe, it, expect } from 'vitest';

export function waitingCases(ctx) {
  const api = () => ctx().api; const h = () => ctx().h;
  const U = { get u1() { return ctx().U.u1; }, get u2() { return ctx().U.u2; } };
  const put = (over) => api()['inbox.propose'](U.u1, { kind: 'memory', status: 'pending', source: 'auto_extract', ...over }).id;
  const list = (o = { lang: 'zh' }) => api()['waiting.list'](U.u1, o);
  const text = (over, lang = 'zh') => { const id = put(over); const l = list({ lang }); return [...l.heard, ...l.batches.flatMap((b) => b.preview)].find((r) => r.id === id)?.text; };

  describe('「等你确认」里记忆这一块（12-24）', () => {
    it('什么都没有：每一组都在、都空着', () => {
      expect(list()).toEqual({ heard: [], changes: [], batches: [], years: [], unsure: [], plans: [], more: {}, guesses: [], kept: [] });
    });

    it('对话里听到的一条一行：正文、几时过期、能改哪一格；办完的目标留下的单独标着', () => {
      const a = put({ payload: { type: 'personal_trait', content: '早上喝手冲咖啡，不加糖' }, evidence: [{ excerpt: '我每天早上都要手冲一杯' }] });
      const g = put({ payload: { type: 'milestone', content: '跑完了第一个半马' }, source: 'goal' });
      const l = list();
      expect(l.batches).toEqual([]);
      const byId = Object.fromEntries(l.heard.map((r) => [r.id, r]));
      expect(byId[a]).toMatchObject({ kind: 'memory', text: '早上喝手冲咖啡，不加糖', quote: '我每天早上都要手冲一杯', from: 'chat', edit: { field: 'content', max: 2000, type: 'personal_trait', dimensions: [] } });
      expect(byId[a]).not.toHaveProperty('conversation_id');
      expect(Math.round((Date.parse(byId[a].expires_at) - Date.now()) / 86_400_000)).toBe(14);
      expect(byId[g].from).toBe('goal');
    });

    it('听你说的带着是哪段对话、哪一轮的：好在那段对话里就地问；成批的不带', () => {
      const a = put({ payload: { content: '周末想去爬山' }, conversation_id: 'conv_1', turn_id: 'turn_1' });
      put({ payload: { content: '昨晚说起想换工作' }, source: 'review', conversation_id: 'conv_2', turn_id: 'rv1' });
      const l = list();
      expect(l.heard).toEqual([expect.objectContaining({ id: a, conversation_id: 'conv_1', turn_id: 'turn_1' })]);
      expect(l.batches[0].preview[0]).not.toHaveProperty('conversation_id');
    });

    it('各种候选写成一句：关系、事实、建卡、待办，三种语言；不带中间点', () => {
      expect(text({ kind: 'entity_fact', payload: { entity_name: '小雨', k: 'relationship', v: '我的妻子', content: '小雨·关系' } })).toBe('小雨是你的妻子');
      expect(text({ kind: 'entity_fact', payload: { entity_name: '小雨', k: 'birthday', v: '5 月 3 日', content: '小雨·生日' } })).toBe('小雨的生日：5 月 3 日');
      expect(text({ kind: 'entity_fact', payload: { entity_name: 'Wei', k: 'birthday', v: 'May 3', content: 'Wei birthday' } }, 'en')).toBe('Wei, birthday: May 3');
      expect(text({ kind: 'entity_fact', payload: { entity_name: '健太', k: 'relation', v: '私の弟', content: '健太の関係' } }, 'ja')).toBe('健太はあなたの弟');
      expect(text({ kind: 'entity_suggest', payload: { name: '阿杰', content: '建议为「阿杰」建一张图鉴卡' } })).toBe('给「阿杰」建一张卡');
      expect(text({ kind: 'record_suggest', payload: { title: '晨跑 5 公里', content: 'x' } }, 'en')).toBe('Keep “晨跑 5 公里” as a life record');
      expect(text({ kind: 'basics_suggest', payload: { field: 'birthplace', value: { name: '厦门' }, content: '基础事实 · 出生地：厦门' } }, 'en')).toBe('Birthplace: 厦门');
      expect(text({ kind: 'preference_suggest', payload: { pref_key: 'never', pref_value: '不住青旅', quote: '青旅我是不住的' } })).toMatch(/不住青旅$/);
      const l = list();
      expect(JSON.stringify(l.heard.map((r) => r.text))).not.toContain(' · ');
    });

    it('收下会顺带做的、会并掉的，都写在那一行上：记到谁的卡片、要不要先立一张卡、合成一条时并掉的是哪几条', () => {
      put({ payload: { content: '林芳是大学同学', category: 'person', person: { name: '林芳' } }, source: 'import', source_id: 'src_p' });
      put({ kind: 'entity_fact', payload: { entity_name: '小雨', k: 'city', v: '杭州', content: '小雨·城市' }, source: 'import', source_id: 'src_p' });
      put({ kind: 'entity_fact', payload: { entity_name: '阿杰', entity_id: 'ent_1', k: 'city', v: '苏州', content: '阿杰·城市' }, source: 'import', source_id: 'src_p' });
      put({ kind: 'organize_merge', payload: { keep: { id: 'e1', content: '住在上海' }, drops: [{ id: 'e2', content: '现在在上海住' }, { id: 'e3', content: '上海是我住的地方' }] }, source: 'organizer', turn_id: 'run1' });
      const rows = (key) => api()['waiting.batch'](U.u1, key, { lang: 'zh' }).groups.flatMap((g) => g.items);
      const by = (list, word) => list.find((r) => r.text.includes(word));
      expect(by(rows('import.src_p'), '林芳').person).toBe('林芳');
      expect(by(rows('import.src_p'), '小雨').new_card).toBe('小雨');
      expect(by(rows('import.src_p'), '阿杰')).not.toHaveProperty('new_card');
      expect(rows('organize')[0]).toMatchObject({ text: '3 条说的是同一件事，合成一条：住在上海', folds: ['现在在上海住', '上海是我住的地方'] });
    });

    it('一条说得出是谁的卡：记着编号的照编号，只有名字的找现有的卡；还没有卡的不说；一批另给每张卡几条', () => {
      const lin = api()['entities.upsert'](U.u1, { entity_type: 'person', name: '林芳' }).id;
      const heard = {
        named: put({ kind: 'entity_fact', payload: { entity_name: '林芳', k: 'city', v: '杭州', content: '第 1 条' } }),
        numbered: put({ kind: 'entity_fact', payload: { entity_name: '阿杰', entity_id: 'ent_1', k: 'city', v: '苏州', content: '第 2 条' } }),
        several: put({ payload: { content: '和林芳、阿杰去爬山', entity_ids: ['ent_1', lin, 'ent_1'] } }),
        unknown: put({ kind: 'entity_fact', payload: { entity_name: '周到', k: 'city', v: '苏州', content: '第 3 条' } }),
        plain: put({ payload: { content: '早上喝手冲咖啡' } }),
      };
      put({ payload: { content: '林芳是大学同学', category: 'person', person: { name: '林芳' } }, source: 'import', source_id: 'src_p' });
      put({ kind: 'entity_fact', payload: { entity_name: '林芳', k: 'birthday', v: '5 月 3 日', content: '第 4 条' }, source: 'import', source_id: 'src_p' });
      put({ payload: { content: '在读 MBA' }, source: 'import', source_id: 'src_p' });
      const l = list();
      const by = Object.fromEntries(l.heard.map((r) => [r.id, r]));
      expect(by[heard.named].entity_ids).toEqual([lin]);
      expect(by[heard.named]).not.toHaveProperty('new_card'); // 收下就挂到现有的那张上，不会另立
      expect(by[heard.numbered].entity_ids).toEqual(['ent_1']);
      expect(by[heard.several].entity_ids).toEqual(['ent_1', lin]);
      expect(by[heard.unknown]).toMatchObject({ new_card: '周到' });
      for (const k of ['unknown', 'plain']) expect(by[heard[k]]).not.toHaveProperty('entity_ids');
      expect(l.batches[0].by_entity).toEqual({ [lin]: 2 });
      const rows = api()['waiting.batch'](U.u1, 'import.src_p', { lang: 'zh' }).groups.flatMap((g) => g.items);
      expect(rows.map((r) => r.entity_ids || []).sort((a, b) => a.length - b.length)).toEqual([[], [lin], [lin]]);
    });

    it('成批的按来路分：每份导入一批、每个别的 AI 一批，世界、复盘、整理各一批；没确认就在用的一批不过期、不给整批撤', () => {
      put({ payload: { content: '住在西二旗' }, source: 'import', source_id: 'src_a' });
      put({ payload: { content: '在读 MBA' }, source: 'import', source_id: 'src_b' });
      put({ payload: { content: '喜欢爬山' }, source: 'mcp', gate: { source: { type: 'mcp', label: 'Claude' }, risk: { promo_like: true } } });
      put({ kind: 'task', payload: { title: '给妈妈打电话' }, source: 'a2a', gate: { source: { type: 'a2a', label: 'Kimi' } } });
      put({ payload: { content: '在世界里去过冰岛' }, source: 'world' });
      put({ payload: { content: '昨晚说起想换工作' }, source: 'review', turn_id: 'rv1' });
      put({ kind: 'organize_archive', payload: { episode: { id: 'e1', content: '旧手机号' } }, source: 'organizer', turn_id: 'run1' });
      put({ payload: { content: '包里带来的' }, source: 'gmp_import', status: 'provisional' });
      put({ kind: 'preference_suggest', payload: { pref_key: 'never', pref_value: '不吃香菜' }, source: 'gmp_import' });
      const l = list();
      expect(l.heard).toEqual([]);
      const by = Object.fromEntries(l.batches.map((b) => [b.kind === 'agent' ? `agent:${b.name}` : b.key, b]));
      expect(Object.keys(by).sort()).toEqual(['agent:Claude', 'agent:Kimi', 'import.gmp', 'import.src_a', 'import.src_b', 'organize', 'provisional', 'review', 'world']);
      expect(by['agent:Claude']).toMatchObject({ count: 1, risky: 1, can_undo: true });
      expect(by['agent:Claude'].key).not.toBe(by['agent:Kimi'].key);
      expect(by.provisional).toMatchObject({ count: 1, can_undo: false });
      expect(by.provisional.expires_at).toBeUndefined();
      expect(Math.round((Date.parse(by['import.src_a'].expires_at) - Date.now()) / 86_400_000)).toBe(90);
    });

    it('搬来的按那十二类分节，别的按种类；头三条先露，点开给全；一批没有了回 null', () => {
      const cats = ['work', 'identity', 'preference', 'work', 'instruction'];
      cats.forEach((category, i) => put({ kind: category === 'instruction' ? 'reply_preference_suggest' : 'memory', payload: { content: `第 ${i} 条`, category, platform: 'chatgpt' }, source: 'import', source_id: 'src_m' }));
      const b = list().batches[0];
      expect(b).toMatchObject({ key: 'import.src_m', kind: 'import', moved: true, platform: 'chatgpt', count: 5 });
      expect(b.groups).toEqual([{ id: 'identity', count: 1 }, { id: 'preference', count: 1 }, { id: 'work', count: 2 }, { id: 'instruction', count: 1 }]);
      expect(b.preview).toHaveLength(3);
      const d = api()['waiting.batch'](U.u1, 'import.src_m', { lang: 'zh' });
      expect(d.groups.flatMap((g) => g.items)).toHaveLength(5);
      expect(d.preview).toBeUndefined();
      expect(api()['waiting.batch'](U.u1, 'import.nope')).toBeNull();
    });

    it('收一批：去掉几条、改一条、收下其余的，没提到的留着；再点一次说已经处理过；整批撤，收下的和去掉的都退回原处', async () => {
      const ids = Array.from({ length: 6 }, (_, i) => put({ payload: { type: 'important_info', content: `搬来的第 ${i} 条，内容各不一样 ${'甲乙丙丁戊己'[i]}` }, source: 'import', source_id: 'src_u' }));
      const r = await api()['waiting.decide'](U.u1, { batch: 'import.src_u', accept: ids.slice(0, 4), drop: [ids[4]], edits: { [ids[1]]: { content: '改过的字' } } });
      expect(r).toMatchObject({ accepted: 4, dropped: 1, failed: [], left: 0, batch_id: expect.stringMatching(/^wb_/) });
      expect(list().batches[0]).toMatchObject({ key: 'import.src_u', count: 1 });
      expect(api()['inbox.get'](U.u1, ids[1]).payload.content).toBe('改过的字');
      const again = await api()['waiting.decide'](U.u1, { batch: 'import.src_u', accept: [ids[0], 'nope'] });
      expect(again).toMatchObject({ accepted: 0, failed: [{ id: ids[0], error: 'already_decided' }, { id: 'nope', error: 'not_found' }], batch_id: null });
      expect(list().kept).toEqual([expect.objectContaining({ kind: 'accepted', key: r.batch_id, batch: 'import.src_u', count: 4 })]);
      expect(await api()['waiting.undo'](U.u1, { kind: 'accepted', key: r.batch_id })).toEqual({ undone: 5, restored: 5, failed: 0 });
      expect(list().kept).toEqual([]);
      expect(list().batches[0].count).toBe(6);
      // 连字也是收下之前的
      expect(api()['waiting.batch'](U.u1, 'import.src_u', { lang: 'zh' }).groups[0].items.find((x) => x.id === ids[1]).text).toBe('搬来的第 1 条，内容各不一样 乙');
      expect(await api()['waiting.undo'](U.u1, { kind: 'accepted', key: r.batch_id })).toEqual({ undone: 0, restored: 0, failed: 0 });
      // 退回来的可以再收一遍
      expect(await api()['waiting.decide'](U.u1, { batch: 'import.src_u', accept: ids })).toMatchObject({ accepted: 6, failed: [] });
    });

    it('只去掉、没收下的也能撤：整批都不要也有批号；去掉的那几条单独放回来，收下的不动', async () => {
      const ids = ['一', '二', '三', '四'].map((x) => put({ payload: { type: 'important_info', content: `第${x}件不一样的事` }, source: 'import', source_id: 'src_d' }));
      const none = await api()['waiting.decide'](U.u1, { batch: 'import.src_d', drop: ids });
      expect(none).toMatchObject({ accepted: 0, dropped: 4, batch_id: expect.stringMatching(/^wb_/) });
      expect([list().batches, list().kept]).toEqual([[], []]);
      expect(api()['waiting.handled'](U.u1, { lang: 'zh' })).toEqual([{ id: none.batch_id, kind: 'batch', count: 4, batch: 'import.src_d', at: expect.any(String), outcome: 'dropped', can_undo: true }]);
      expect(await api()['waiting.undo'](U.u1, { kind: 'accepted', key: none.batch_id })).toEqual({ undone: 4, restored: 4, failed: 0 });
      const some = await api()['waiting.decide'](U.u1, { batch: 'import.src_d', accept: ids.slice(0, 2), drop: ids.slice(2) });
      expect(await api()['waiting.undo'](U.u1, { kind: 'dropped', key: some.batch_id })).toEqual({ undone: 2, restored: 2, failed: 0 });
      expect([list().batches[0].count, list().kept[0].count, api()['waiting.handled'](U.u1, { lang: 'zh' })]).toEqual([2, 2, []]);
    });

    it('点名撤几条：收下的、不要的都退回原处；别人的、没处理过的、撤过的不动；一次撤不完的说还剩哪几条', async () => {
      const [a, b, c] = ['一', '二', '三'].map((x) => put({ payload: { type: 'important_info', content: `听你说的第${x}件事` } }));
      await h().decide(U.u1, [{ id: a, decision: 'approve' }]);
      await h().decide(U.u1, [{ id: b, decision: 'reject' }]);
      expect(list().heard.map((x) => x.id)).toEqual([c]);
      expect(await api()['waiting.undo'](U.u2, { ids: [a, b, c] })).toEqual({ undone: 0, restored: 0, failed: 0 });
      expect(await api()['waiting.undo'](U.u1, { ids: [a, b, c, 'nope'] })).toEqual({ undone: 2, restored: 2, failed: 0 });
      expect(list().heard.map((x) => x.id).sort()).toEqual([a, b, c].sort());
      expect(await api()['waiting.undo'](U.u1, { ids: [a, b, c] })).toEqual({ undone: 0, restored: 0, failed: 0 });
      const many = Array.from({ length: 40 }, (_, i) => put({ payload: { type: 'important_info', content: `第 ${i} 件不一样的事 ${i * 7919}` } }));
      await h().decide(U.u1, many.map((id) => ({ id, decision: 'approve' })));
      const some = await api()['waiting.undo'](U.u1, { ids: many, max: 25 });
      expect([some.undone, some.left.length]).toEqual([25, 15]);
      expect(await api()['waiting.undo'](U.u1, { ids: some.left, max: 25 })).toEqual({ undone: 15, restored: 15, failed: 0 });
      expect(list().heard).toHaveLength(43);
    });

    it('接着发的一段带同一个批号，撤的时候一起撤；乱写的批号不认', async () => {
      const ids = ['一', '二', '三'].map((x) => put({ payload: { type: 'important_info', content: `第${x}件不一样的事` }, source: 'import', source_id: 'src_c' }));
      const one = await api()['waiting.decide'](U.u1, { batch: 'import.src_c', accept: ids.slice(0, 1) });
      const two = await api()['waiting.decide'](U.u1, { batch: 'import.src_c', accept: ids.slice(1, 2), batch_id: one.batch_id });
      expect(two.batch_id).toBe(one.batch_id);
      const three = await api()['waiting.decide'](U.u1, { batch: 'import.src_c', accept: ids.slice(2), batch_id: '../../x' });
      expect(three.batch_id).toMatch(/^wb_/);
      expect(three.batch_id).not.toBe(one.batch_id);
      expect(await api()['waiting.undo'](U.u1, { kind: 'accepted', key: one.batch_id })).toEqual({ undone: 2, restored: 2, failed: 0 });
    });

    it('撤得多的时候可以一段一段撤：说撤够几条先回来，没轮到的几条在 left 里，拿它再叫一次；系统替你收下的回 more，照原样再叫', async () => {
      const ids = Array.from({ length: 60 }, (_, i) => put({ payload: { type: 'important_info', content: `第 ${i} 件不一样的事 ${i * 7919}` }, source: 'import', source_id: 'src_many' }));
      const { batch_id: key } = await api()['waiting.decide'](U.u1, { batch: 'import.src_many', accept: ids });
      const some = await api()['waiting.undo'](U.u1, { kind: 'accepted', key, max: 30 });
      expect(some).toEqual({ undone: 50, restored: 50, failed: 0, left: expect.any(Array) }); // 25 条一段
      expect(await api()['waiting.undo'](U.u1, { ids: some.left, max: 60 })).toEqual({ undone: 10, restored: 10, failed: 0 });
      expect([list().kept, list().batches[0].count]).toEqual([[], 60]);

      for (let i = 0; i < 60; i++) put({ kind: 'organize_merge', payload: { key: `k${i}`, content: `第 ${i} 组 ${i * 7919}`, keep: { id: `a${i}`, content: `甲${i}` }, drops: [{ id: `b${i}`, content: `甲${i}` }], auto: true }, status: 'saved', source: 'organizer', turn_id: 'orgauto_1' });
      const auto = await api()['waiting.undo'](U.u1, { kind: 'auto_merged', key: 'orgauto_1', max: 30 });
      expect(auto).toEqual({ undone: 50, restored: 0, failed: 0, more: true });
      expect(await api()['waiting.undo'](U.u1, { kind: 'auto_merged', key: 'orgauto_1', max: 30 })).toEqual({ undone: 10, restored: 0, failed: 0 });
      expect([list().kept, list().batches.map((b) => b.count)]).toEqual([[], [60]]);
    });

    it('记忆包带来、还没用上的：整批收下撤得回；单独点过头的分不清当时在没在用，不给撤', async () => {
      const [a, b] = ['甲', '乙'].map((x) => put({ payload: { type: 'important_info', content: `包里的${x}` }, source: 'gmp_import' }));
      const r = await api()['waiting.decide'](U.u1, { batch: 'import.gmp', accept: [a] });
      expect(await api()['waiting.undo'](U.u1, { kind: 'accepted', key: r.batch_id })).toEqual({ undone: 1, restored: 1, failed: 0 });
      await h().decide(U.u1, [{ id: b, decision: 'approve' }]);
      expect(api()['waiting.handled'](U.u1, { lang: 'zh' })).toEqual([expect.not.objectContaining({ can_undo: true })]);
      expect(await api()['waiting.undo'](U.u1, { ids: [b] })).toEqual({ undone: 0, restored: 0, failed: 0 });
    });

    it('改字只收能改的那一格：写空、改别的格、待办的日子写错都退回，那一条不动', async () => {
      const m = put({ payload: { content: '甲' }, source: 'mcp', gate: { source: { label: 'Claude' } } });
      const f = put({ kind: 'entity_fact', payload: { entity_name: '小雨', k: 'city', v: '杭州' }, source: 'mcp', gate: { source: { label: 'Claude' } } });
      const t = put({ kind: 'task', payload: { title: '订票' }, source: 'mcp', gate: { source: { label: 'Claude' } } });
      const key = list().batches[0].key;
      const r = await api()['waiting.decide'](U.u1, { batch: key, accept: [m, f, t], edits: { [m]: { content: '  ' }, [f]: { content: '杭州人' }, [t]: { due_date: '明天' } } });
      expect(r.accepted).toBe(0);
      expect(r.failed).toEqual([{ id: m, error: 'bad_edit' }, { id: f, error: 'not_editable' }, { id: t, error: 'bad_edit' }]);
      expect(list().batches[0].count).toBe(3);
      const ok = await api()['waiting.decide'](U.u1, { batch: key, accept: [t], edits: { [t]: { title: '订高铁票', due_date: '2026-12-30' } } });
      expect(ok).toMatchObject({ accepted: 1, failed: [] });
      expect(api()['inbox.get'](U.u1, t).payload).toMatchObject({ title: '订高铁票', due_date: '2026-12-30' });
      // 撤了退回原文：标题是原来那个，原来没有日子的还是没有
      expect(await api()['waiting.undo'](U.u1, { ids: [t] })).toEqual({ undone: 1, restored: 1, failed: 0 });
      expect(api()['inbox.get'](U.u1, t)).toMatchObject({ status: 'pending', payload: { title: '订票' } });
      expect(api()['inbox.get'](U.u1, t).payload).toEqual({ title: '订票' });
    });

    it('记忆另能改类型、归哪几类：带着现在的值，改完照新的落；不认识的退回，一类都不选也行；别的种类没有这两格', async () => {
      const m = put({ payload: { type: 'key_event', content: '甲', dimensions: ['career', 'growth'] }, source: 'mcp', gate: { source: { label: 'Claude' } } });
      const n = put({ payload: { type: 'preference', content: '乙' }, source: 'mcp', gate: { source: { label: 'Claude' } } });
      const t = put({ kind: 'task', payload: { title: '订票' }, source: 'mcp', gate: { source: { label: 'Claude' } } });
      const key = list().batches[0].key;
      const edit = Object.fromEntries(api()['waiting.batch'](U.u1, key, { lang: 'zh' }).groups.flatMap((g) => g.items).map((x) => [x.id, x.edit]));
      expect(edit[m]).toEqual({ field: 'content', max: 2000, type: 'key_event', dimensions: ['career', 'growth'] });
      expect(edit[n]).toMatchObject({ type: 'important_info', dimensions: [] }); // 认不出的类型按「重要信息」起手，和两端现在一样
      expect(edit[t]).toEqual({ field: 'title', max: 120 });
      const bad = (id, edits) => api()['waiting.decide'](U.u1, { batch: key, accept: [id], edits: { [id]: edits } }).then((r) => r.failed[0]?.error);
      expect(await bad(m, { type: 'nope' })).toBe('bad_edit');
      expect(await bad(m, { dimensions: ['career', 'nope'] })).toBe('bad_edit');
      expect(await bad(m, { dimensions: 'career' })).toBe('bad_edit');
      expect(await bad(t, { type: 'key_event' })).toBe('not_editable');
      const r = await api()['waiting.decide'](U.u1, { batch: key, accept: [m, n], edits: { [m]: { type: 'personal_trait', dimensions: ['health', 'health'] }, [n]: { type: 'personal_trait', dimensions: [] } } });
      expect(r).toMatchObject({ accepted: 2, failed: [] });
      expect(api()['inbox.get'](U.u1, m).payload).toMatchObject({ type: 'personal_trait', dimensions: ['health'], content: '甲' });
      expect(api()['inbox.get'](U.u1, n).payload).toMatchObject({ type: 'personal_trait', dimensions: [] });
      await api()['waiting.undo'](U.u1, { kind: 'accepted', key: r.batch_id });
      expect([m, n].map((id) => api()['inbox.get'](U.u1, id).payload)).toEqual([{ type: 'key_event', content: '甲', dimensions: ['career', 'growth'] }, { type: 'preference', content: '乙' }]);
    });

    it('别的批里的编号混进来不会被收；没有这一批回 null', async () => {
      const a = put({ payload: { content: '甲的' }, source: 'import', source_id: 'src_1' });
      const b = put({ payload: { content: '乙的' }, source: 'import', source_id: 'src_2' });
      const r = await api()['waiting.decide'](U.u1, { batch: 'import.src_1', accept: [a, b] });
      expect(r).toMatchObject({ accepted: 1, failed: [{ id: b, error: 'already_decided' }] });
      expect(api()['inbox.get'](U.u1, b).status).toBe('pending');
      expect(await api()['waiting.decide'](U.u1, { batch: 'import.gone', accept: [a] })).toBeNull();
    });

    it('年份对不上的、拿不准的合起来一次三条，日子过了的计划另外三条；没摆出来的数在 more 里', () => {
      const ev = (contentRaw, year, extra = {}) => h().seedEpisode(U.u1, { contentRaw, lifeEvent: { kind: 'achievement', level: 'major', status: 'occurred', ...extra }, eventTime: { value: year, precision: 'year' } });
      const a = ev('第一次跑完半程马拉松', '2023'); const b = ev('第一次跑完了半程马拉松', '2024');
      const unsure = ['换到杭州工作', '领养了一只猫', '第一次出国旅行'].map((t, i) => ev(t, `20${15 + i}`, { kind: ['relocation', 'family', 'journey'][i], unsure: i ? 'kind' : 'is_event' }));
      const plans = ['2026-03-02', '2026-01', '2026-04-05', '2026-02-10'].map((value, i) => h().seedEpisode(U.u1, { contentRaw: `打算去第 ${'甲乙丙丁'[i]} 个地方`, eventTime: { value, precision: value.length > 7 ? 'day' : 'month' }, annotations: { nature: 'plan' } }));
      h().seedEpisode(U.u1, { contentRaw: '打算明年去日本', eventTime: { value: '2027', precision: 'year' }, annotations: { nature: 'plan' } });
      const l = list({ lang: 'zh', now: '2026-06-01T04:00:00Z' });
      expect(l.years).toHaveLength(1);
      expect([l.years[0].a.id, l.years[0].b.id].sort()).toEqual([a.id, b.id].sort());
      expect([l.years[0].a.year, l.years[0].b.year].sort()).toEqual([2023, 2024]);
      expect(l.unsure).toHaveLength(2);
      expect(unsure.map((e) => e.id)).toEqual(expect.arrayContaining(l.unsure.map((x) => x.id)));
      expect(l.unsure.map((x) => x.doubt).every((d) => ['is_event', 'kind'].includes(d))).toBe(true);
      expect(l.plans.map((p) => p.date)).toEqual(['2026-01', '2026-02-10', '2026-03-02']);
      expect(l.more).toEqual({ unsure: 1, plans: 1 });
      h().seedPlanOutcome(U.u1, plans[1].id, 'done');
      expect(list({ now: '2026-06-01T04:00:00Z' }).plans.map((p) => p.date)).toEqual(['2026-02-10', '2026-03-02', '2026-04-05']);
    });

    it('「今天」按账号的时区算：同一刻在洛杉矶还没过，在上海已经过了', () => {
      h().seedEpisode(U.u1, { contentRaw: '约了牙医', eventTime: { value: '2026-05-31', precision: 'day' }, annotations: { nature: 'plan' } });
      const at = '2026-05-31T20:00:00Z';
      h().ports.seed.setSettings(U.u1, { timezone: 'America/Los_Angeles' });
      expect(list({ now: at }).plans).toEqual([]);
      h().ports.seed.setSettings(U.u1, { timezone: 'Asia/Shanghai' });
      expect(list({ now: at }).plans).toHaveLength(1);
    });

    it('最近处理过的：一条一条收的、不要的都在，都能放回来；整批收的不重复，整批里只去掉一条的写那一条；系统自己放掉的不算', async () => {
      const a = put({ payload: { type: 'important_info', content: '单独收下的' } });
      const b = put({ payload: { type: 'important_info', content: '单独不要的' } });
      const c = put({ payload: { type: 'important_info', content: '整批收下的' }, source: 'import', source_id: 'src_h' });
      const d = put({ payload: { type: 'important_info', content: '整批里去掉的' }, source: 'import', source_id: 'src_h' });
      const w = put({ payload: { type: 'important_info', content: '对方撤回的' } });
      await h().decide(U.u1, [{ id: a, decision: 'approve' }]);
      await h().decide(U.u1, [{ id: b, decision: 'reject' }]);
      await api()['waiting.decide'](U.u1, { batch: 'import.src_h', accept: [c], drop: [d] });
      api()['inbox.withdraw'](U.u1, w);
      const rows = api()['waiting.handled'](U.u1, { lang: 'zh' });
      expect(rows.map((r) => [r.text, r.outcome, r.can_undo ?? false]).sort()).toEqual([['单独不要的', 'dropped', true], ['单独收下的', 'accepted', true], ['整批里去掉的', 'dropped', true]].sort());
      expect(await api()['waiting.undo'](U.u1, { ids: [w] })).toEqual({ undone: 0, restored: 0, failed: 0 });
    });

    it('别人的看不见；没给用户就抛', () => {
      put({ payload: { content: '只属于 u1' } });
      expect(api()['waiting.list'](U.u2, { lang: 'zh' }).heard).toEqual([]);
      for (const op of ['waiting.list', 'waiting.batch', 'waiting.handled']) expect(() => api()[op](null)).toThrow();
    });
  });
}
