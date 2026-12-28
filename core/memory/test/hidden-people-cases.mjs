// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 标了「不让 AI 提起」的人，画像的几张名单里也不给模型；模型写回来的整张名单，他原样留着
 *
 * 两棵树跑同一份：./hidden-people.test.mjs（新的引擎、新门面）和 （旧的）。
 * 规则只有一份（src/memory/hidden-people.mjs），它自己的细处在 ./hidden-people.test.mjs 里单独验。
 *
 * @param {object} t 这棵树的那一套：store、Mem（memory-file.service）、Context（context-builder）、Consolidation、Asks（asks.service），
 *   user() → 新账号的编号，call(userId, method, path, { query, body }) → { status, body }（走这棵树的接口），
 *   model＝{ on, calls: [{ taskId, text }], reply(taskId) }：桩，on 是模型开没开
 */
import { describe, it, expect, beforeEach } from 'vitest';

/** 两位标了的：一位名单里连着卡，一位只写着卡上的别名。 */
const HIDDEN = ['老周', '阿杰'];
const names = (list) => (list || []).map((p) => p.name);
const leaks = (x) => HIDDEN.filter((n) => (typeof x === 'string' ? x : JSON.stringify(x)).includes(n));

export function hiddenPeopleCases(t) {
  const { Mem, store } = t;
  const lists = (p) => ({
    family: names(p.core_identity.basics?.family), siblings: names(p.core_identity.basics?.siblings),
    important: names(p.core_identity.key_relationships), network: names(p.semantic_memory.relationship_map),
  });
  const profile = (userId) => Mem.getProfile(userId);
  const read = async (userId, path, query = '') => (await t.call(userId, 'GET', path, { query })).body;

  /** 一家人：老周、阿杰标了；每张名单里都有他们，日子里也有。 */
  function home({ marked = true } = {}) {
    const userId = t.user();
    const card = (name, more = {}) => store.upsertEntity(userId, { name, entity_type: 'person', ...more });
    const zhou = card('老周', { relation: '前夫' });
    const jie = card('周杰', { aliases: ['阿杰'], relation: '哥哥' });
    const min = card('小敏', { relation: '妹妹' });
    Mem.updateProfile(userId, {
      core_identity: {
        name: 'Alex', key_relationships: [{ name: '老周', relation: '前夫' }, { name: '小敏', relation: '妹妹' }],
        basics: { family: [{ name: '小敏', relation: '妹妹' }, { name: '周先生', relation: '前夫', entity_id: zhou.id }, { name: '老周', relation: '前夫' }, { name: '妈妈', relation: '' }], siblings: [{ name: '阿杰', relation: '哥哥' }, { name: '小敏', relation: '妹妹' }] },
      },
      semantic_memory: { relationship_map: [{ name: '小敏', role: '妹妹', trust: 0.9 }, { name: '老周', role: '前夫', trust: 0.2 }] },
    }, { actor: 'user' });
    for (const p of [
      { kind: 'residence', label: '上海', start: '2015', end: '2019' }, { kind: 'partner', label: '老周', start: '2016', end: '2019' },
      { kind: 'cohabit', label: '大学室友', start: '2010', end: '2012', entity_ids: [min.id, jie.id] }, { kind: 'cohabit', label: '妹妹', start: '2020', entity_ids: [min.id] },
    ]) Mem.savePeriod(userId, p);
    if (marked) for (const e of [zhou, jie]) store.upsertEntity(userId, { id: e.id, ai_excluded: true });
    return { userId, zhou, jie, min };
  }

  beforeEach(() => { t.model.on = false; t.model.calls.length = 0; t.model.reply = () => ({}); });

  describe('要交给模型的那一份（?for=ai）', () => {
    it('四张名单、一起过的日子里都没有他们；不带这个参数，一位不少、一个字不差', async () => {
      const { userId } = home();
      const all = profile(userId);
      expect(await read(userId, '/v1/memory/profile')).toEqual(all);
      const ai = await read(userId, '/v1/memory/profile', '?for=ai');
      expect(leaks(ai)).toEqual([]);
      expect(lists(ai)).toEqual({ family: ['小敏', '妈妈'], siblings: ['小敏'], important: ['小敏'], network: ['小敏'] });
      expect(ai.semantic_memory.life.periods.map((p) => p.label)).toEqual(['上海', '妹妹']);
      expect(ai.core_identity.name).toBe('Alex');

      const periods = await read(userId, '/v1/memory/periods');
      expect(periods.periods.map((p) => p.label).sort()).toEqual(['上海', '大学室友', '妹妹', '老周']);
      const { periods: seen, ...rest } = await read(userId, '/v1/memory/periods', '?for=ai');
      expect(seen).toEqual(periods.periods.filter((p) => ['上海', '妹妹'].includes(p.label)));
      expect(rest).toEqual(Object.fromEntries(Object.entries(periods).filter(([k]) => k !== 'periods')));

      const overview = await read(userId, '/v1/memory/overview');
      expect(overview.profile).toEqual(all);
      const forAi = await read(userId, '/v1/memory/overview', '?for=ai');
      expect(forAi.profile).toEqual(ai);
      expect(Object.keys(forAi)).toEqual(Object.keys(overview));
    });

    it('取消标记，马上又有；一位都没标的，两份一样', async () => {
      const { userId, zhou, jie } = home();
      for (const e of [zhou, jie]) store.upsertEntity(userId, { id: e.id, ai_excluded: false });
      expect(await read(userId, '/v1/memory/profile', '?for=ai')).toEqual(profile(userId));
      const plain = home({ marked: false }).userId;
      expect(await read(plain, '/v1/memory/profile', '?for=ai')).toEqual(profile(plain));
      expect(await read(plain, '/v1/memory/periods', '?for=ai')).toEqual(await read(plain, '/v1/memory/periods'));
    });

    it('照着那一份写回来：看不见的那几位还在原来的位置，回的也是没有他们的那一份；加的、改的、去掉的照写', async () => {
      const { userId } = home();
      const body = { core_identity: { key_relationships: [{ name: '小敏', relation: '亲妹妹' }, { name: '小林', relation: '室友' }] }, semantic_memory: { relationship_map: [] } };
      const { status, body: out } = await t.call(userId, 'PUT', '/v1/memory/profile', { query: '?for=ai', body });
      expect([status, leaks(out)]).toEqual([200, []]);
      expect(lists(out)).toMatchObject({ important: ['小敏', '小林'], network: [] });
      expect(profile(userId).core_identity.key_relationships).toMatchObject([{ name: '老周', relation: '前夫' }, { name: '小敏', relation: '亲妹妹' }, { name: '小林', relation: '室友' }]);
      expect(lists(profile(userId))).toMatchObject({ family: ['小敏', '周先生', '老周', '妈妈'], network: ['老周'] });
    });

    it('他自己改的那条路不受影响：整张名单写成什么就是什么，标了的也去得掉', async () => {
      const { userId } = home();
      await t.call(userId, 'PUT', '/v1/memory/profile', { body: { core_identity: { key_relationships: [{ name: '小敏', relation: '妹妹' }] } } });
      expect(names(profile(userId).core_identity.key_relationships)).toEqual(['小敏']);
    });
  });

  describe('每一轮对话带进去的画像', () => {
    it('标上之前有他，标上以后没有；别人还在', async () => {
      const { userId, zhou } = home({ marked: false });
      const both = async () => [(await t.Context.buildMemoryContext(userId, { query: '最近家里人怎么样' })).contextText, t.Context.buildProfileContext(userId).contextText];
      for (const text of await both()) expect([text.includes('老周'), text.includes('小敏')]).toEqual([true, true]);
      store.upsertEntity(userId, { id: zhou.id, ai_excluded: true });
      for (const text of await both()) expect([text.includes('老周'), text.includes('小敏')]).toEqual([false, true]);
    });

    it('「聊聊」里上一题在卡上答的是「家里有谁」：念给模型的那句里没有他', () => {
      const { userId } = home();
      const [conv, text] = ['c-1', '和我聊聊我自己吧'];
      const { guard } = t.Asks.chatAskProbe(userId, { conv, text });
      t.Asks.settleChatProbe(userId, { guard, conv, userText: text });
      t.Asks.recordAsk(userId, { q: 'Q-B-06', where: 'talk', result: 'answered', conv, by: 'card' });
      const { section } = t.Asks.chatAskProbe(userId, { conv, text: '下一题' });
      expect(section).toContain('上一题用户已经在卡上答了');
      expect(section).toContain('小敏');
      expect(leaks(section)).toEqual([]);
    });
  });

  describe('夜里重写画像', () => {
    const shown = () => t.model.calls.filter((c) => c.taskId === 'memory.consolidate.semantic').map((c) => c.text).join('\n');
    /** 模型交回来的是整张名单：它看得见的那几位，加上新认识的。 */
    async function night(userId, back) {
      t.Capture.captureMemory({ store, userId, type: 'important_info', contentRaw: '小林是我的大学室友', source: 'chat', writeOrigin: 'chat_auto', embed: false });
      t.model.on = true;
      t.model.reply = (taskId) => (taskId === 'memory.consolidate.semantic' ? back : {});
      await t.Consolidation.consolidateNightly(userId);
    }

    it('给它看的那一份里没有他们；它写回来的整张名单，他们原样留在原来的位置', async () => {
      const { userId } = home();
      const before = profile(userId);
      await night(userId, {
        core_identity: { key_relationships: [{ name: '小敏', relation: '亲妹妹' }, { name: '小林', relation: '室友' }], basics: { family: [{ name: '小敏', relation: '妹妹' }], siblings: null } },
        semantic_memory: { relationship_map: [{ name: '小敏', role: '妹妹', trust: 0.95 }, { name: '小林', role: '室友', trust: 0.6 }] },
      });
      expect(shown()).toContain('小敏');
      expect(leaks(shown())).toEqual([]);
      const after = profile(userId);
      expect(lists(after)).toEqual({ family: ['小敏', '周先生', '老周'], siblings: ['阿杰'], important: ['老周', '小敏', '小林'], network: ['小敏', '老周', '小林'] });
      expect(after.semantic_memory.relationship_map).toMatchObject([{ trust: 0.95 }, { trust: 0.2, role: '前夫' }, { trust: 0.6 }]);
      expect(after.core_identity.key_relationships[0]).toEqual(before.core_identity.key_relationships[0]);
      expect(after.semantic_memory.life).toEqual(before.semantic_memory.life);
    });

    it('一位都没标：照它写回来的整张名单', async () => {
      const { userId } = home({ marked: false });
      await night(userId, { core_identity: { key_relationships: [{ name: '小林', relation: '室友' }, { name: '老周', relation: '朋友' }] } });
      expect(shown()).toContain('老周');
      expect(names(profile(userId).core_identity.key_relationships)).toEqual(['小林', '老周']);
    });
  });

  describe('收下一处待确认的画像变更', () => {
    /** 夜里写下的一处变更：整张名单，写的时候看不见他们。 */
    const change = (userId, field, new_value) => { Mem.addConflict(userId, { field, old_value: null, new_value }); return Mem.getConflicts(userId).at(-1).id; };
    const accept = {
      '一处一处定': (userId, id) => t.call(userId, 'POST', '/v1/memory/conflicts/resolve-single', { body: { conflict_id: id, resolution: 'accept_new' } }),
      '收件箱里收下': (userId, id) => t.call(userId, 'POST', '/v1/memory/inbox/decide-batch', { body: { decisions: [{ id: `conflict_${id}`, decision: 'approve' }] } }),
    };
    for (const [how, take] of Object.entries(accept)) {
      it(`${how}：别人照新的写，标了的那几位留着`, async () => {
        const { userId } = home();
        expect((await take(userId, change(userId, 'core_identity.key_relationships', [{ name: '小林', relation: '室友' }]))).status).toBe(200);
        expect((await take(userId, change(userId, 'semantic_memory.relationship_map', [{ name: '小敏', role: '亲妹妹' }]))).status).toBe(200);
        expect(lists(profile(userId))).toMatchObject({ important: ['老周', '小林'], network: ['小敏', '老周'] });
        // 不是名单的照旧
        await take(userId, change(userId, 'core_identity.profession', '设计师'));
        expect(profile(userId).core_identity.profession).toBe('设计师');
      });
    }
  });
}
