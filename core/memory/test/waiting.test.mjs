// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「等你确认」里记忆这一块，只有真引擎有的那几样（共用的用例在 waiting-cases.mjs，由 contract-suite.mjs 带着跑）：
 * 画像变更、复盘自动收下的、夜里合掉的、推测；整批收下真的落成记忆、整批撤真的删掉；一次最多 500 条；
 * 候选原行的来路与收件箱快照的来路认成同一个；撤了退回原处——每一种候选收下、撤、再收，撤完和没收过一样。
 * Run: npx vitest run test/waiting.test.mjs
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';

const { Store, ported } = await import('./helpers/ported-host.mjs');
const { ADDED_IMPL } = await import('../ops/added.mjs');
const { originOfCapture, periodEndDay, isPlanDue } = await import('../ops/waiting.mjs');
const { basicsCandidate, correctionCandidate, decisionCandidate, decisionFromProposal, entityCandidate, periodCandidate } = await import('../ops/proposals.mjs');
const { buildInboxSnapshot, approveCaptureWithEdits, processCaptureDecisions } = await import('../src/memory/inbox.service.mjs');
const {
  addConflict, deleteEpisode, getLifePreferences, getProfile, listDecisions, listEpisodes, listPeriods, resolveLifeConflict, savePeriod, saveLifePreferences, setEpisodeFlag, updateProfile, wipeUserMemory,
} = await import('../src/memory/memory-file.service.mjs');
const { captureMemory } = await import('../src/memory/capture.mjs');
const { captureToCandidate } = await import('../src/services/conversation.service.mjs');
const { hiddenRawIndex } = await import('../src/memory/raw-hidden.mjs');
const { addReplyPreference, listReplyPreferences } = await import('../src/memory/reply-preferences.mjs');
const { getProcedural } = await import('../src/gmp/procedural-store.mjs');
const SourceStore = await import('../src/memory/source-store.mjs');

const store = Store();
const users = [];
const mkUser = (language = 'zh') => {
  const u = store.createUser({ email: `waiting-${users.length}-${Date.now()}@example.com` });
  users.push(u.id);
  store.updateSettings(u.id, { language });
  return u.id;
};
afterAll(async () => { for (const id of users) { try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ } } });
afterEach(() => { delete process.env.MEMORY_ASK_V2; vi.useRealTimers(); });

const list = (u, o) => ADDED_IMPL['waiting.list'](u, o);
const decide = ADDED_IMPL['waiting.decide'];
const undo = ADDED_IMPL['waiting.undo'];
const put = (u, over) => store.createCapture(u, { payload: { type: 'important_info', content: 'x' }, ...over });

// ── 撤了退回原处 ──
const say = (u, id, decision) => processCaptureDecisions({ id: u }, [{ id, decision }]);
const note = (u, contentRaw, more = {}) => captureMemory({ store, userId: u, type: 'important_info', contentRaw, writeOrigin: 'chat_auto', embed: false, ...more }).episode;
/** 去掉空着的和每写一次都变的时刻，剩下的该一字不差。基础事实的 confirmed_at 是「这一项几时写的」，写回旧值也算写。 */
const still = (v) => JSON.parse(JSON.stringify(v, (k, x) => (x === null || k === 'updated_at' || (k === 'confirmed_at' && typeof x === 'object') ? undefined : x)));
/** 只看长什么样：编号、时刻都换成同一个字。 */
const shape = (v) => JSON.parse(JSON.stringify(v).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'id').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'at'));
/** 待办归 tasks，这个包里不真建：按记忆发出去的「收下了」「撤了」数还剩哪几条。 */
const tasksOf = (u) => ported.events.filter((e) => e.payload.user_id === u).reduce((ids, { name, payload: p }) => (name === 'memory.capture_decided' ? [...ids, p.capture_id] : name === 'memory.capture_undone' ? ids.filter((x) => !p.capture_ids.includes(x)) : ids), []);
/** 收下会动到的那几处。 */
const lifeOf = (u) => still({
  episodes: listEpisodes(u, { limit: 1000, includeSuperseded: true, includeExcluded: true }), cards: store.listEntities(u), tasks: tasksOf(u),
  prefs: getLifePreferences(u), replies: listReplyPreferences(u), rules: getProcedural(u).rules || [], basics: getProfile(u).core_identity.basics,
  periods: listPeriods(u).periods, decisions: listDecisions(u).decisions, hidden: hiddenRawIndex(u).size,
});
const brief = (ep) => ({ id: ep.id, content: ep.content_raw, created_at: ep.created_at });
/** 每一种候选各一条，连同它要改的那一处原来的样子。 */
const EACH = {
  记忆: (u) => put(u, {
    payload: { type: 'personal_trait', content: '对花生过敏', dimensions: ['health'], tags: ['饮食'], person: { name: '小林', relation: '同事' } }, source: 'mcp',
    evidence: [{ kind: 'turn', conversation_id: 'c1', turn_id: 't1', hash: 'h1', excerpt: '我对花生过敏' }], gate: { source: { label: 'Claude' }, risk: { sensitive: true } },
  }),
  纠正旧说法的记忆: (u) => { const old = note(u, '住在北京朝阳'); return put(u, { payload: { type: 'important_info', content: '搬到上海静安住了' }, intent: 'correction', supersede_targets: [{ id: old.id, content: '住在北京朝阳' }] }); },
  待办: (u) => put(u, { kind: 'task', payload: { title: '给妈妈订体检', due_date: '2027-01-04' }, gate: { source: { label: 'Claude' } } }),
  人物卡上的事: (u) => {
    const card = store.upsertEntity(u, { entity_type: 'person', name: '小林' });
    store.upsertEntityFact(u, card.id, { k: 'city', v: '上海' });
    return put(u, { kind: 'entity_fact', payload: { entity_id: card.id, entity_name: '小林', k: 'city', v: '杭州', content: '小林住在杭州' } });
  },
  人物卡: (u) => put(u, entityCandidate({ name: '周老师', relation: '老师', lang: 'zh' })),
  生活偏好: (u) => {
    saveLifePreferences(u, { never: [{ value: '香菜', quote: '别放香菜' }] });
    return put(u, { kind: 'preference_suggest', payload: { pref_key: 'never', pref_value: '坐红眼航班', quote: '我不坐红眼航班', content: 'x' } });
  },
  回复偏好: (u) => { addReplyPreference(u, { text: '说中文' }); return put(u, { kind: 'reply_preference_suggest', payload: { content: '回答先给结论', category: 'instruction', platform: 'chatgpt' }, source: 'import', source_id: 'src_r' }); },
  做法: (u) => put(u, { kind: 'procedure_suggest', payload: { title: '写周报', steps: ['先写结论'], basis: 'explicit', quotes: ['以后周报先写结论'], content: '写周报：先写结论', rule_text: '写周报：先写结论' } }),
  基础事实: (u) => { updateProfile(u, { core_identity: { basics: { birthplace: { name: '泉州' } } } }, { actor: 'user' }); return put(u, basicsCandidate({ field: 'birthplace', value: { name: '厦门' } })); },
  一段时期: (u) => put(u, periodCandidate({ period: { kind: 'work', label: '一家做软件的公司', start: { value: '2019-07', precision: 'month' }, end: null } })),
  时期补一格: (u) => { const p = savePeriod(u, { kind: 'work', label: '会计事务所', start: '2018' }); return put(u, periodCandidate({ period: { ...p, employment_form: 'dispatch' }, targetId: p.id })); },
  更正年份: (u) => {
    const ep = note(u, '2015 年搬到上海', { eventTime: { value: '2015-02', precision: 'month' }, lifeEvent: { kind: 'relocation', level: 'minor', status: 'happened', provenance: 'model' } });
    return put(u, correctionCandidate({ episodeId: ep.id, change: { event_time: { value: '2014', precision: 'year' } } }));
  },
  决定: (u) => put(u, decisionCandidate({ decision: decisionFromProposal({ question: '要不要回老家', chosen: '留在上海' }) })),
  合并重复的: (u) => { const [a, b, c] = ['住在上海', '现在在上海住', '上海是我住的地方'].map((t) => note(u, t)); return put(u, { kind: 'organize_merge', payload: { key: 'k1', run_id: 'r1', keep: brief(a), drop: brief(b), drops: [b, c].map(brief) }, source: 'organizer', turn_id: 'r1' }); },
  收起旧的: (u) => put(u, { kind: 'organize_archive', payload: { key: 'k2', run_id: 'r1', episode: brief(note(u, '旧手机号 138')) }, source: 'organizer', turn_id: 'r1' }),
};

describe('「等你确认」：撤了退回原处', () => {
  it.each(Object.entries(EACH))('%s：收下、撤、再收；不要、再放回来——每次撤完都和没答过一样', async (name, make) => {
    const u = mkUser();
    const { id } = make(u);
    const [asked, life] = [still(store.getCapture(u, id)), lifeOf(u)];
    expect((await say(u, id, 'approve')).failed).toEqual([]);
    const accepted = lifeOf(u);
    expect(accepted).not.toEqual(life);
    // 顺手建的人物卡留着：别的几条可能已经挂在上面
    if (name === '记忆') life.cards = accepted.cards;
    for (const next of ['reject', 'approve']) {
      expect(await undo(u, { ids: [id] })).toEqual({ undone: 1, restored: 1, failed: 0 });
      const back = still(store.getCapture(u, id));
      if (name === '记忆') { expect(back.payload.entity_ids).toEqual(life.cards.map((c) => c.id)); delete back.payload.entity_ids; }
      expect([back, lifeOf(u)]).toEqual([asked, life]);
      expect((await say(u, id, next)).failed).toEqual([]);
    }
    expect(shape(lifeOf(u))).toEqual(shape(accepted));
  });

  it('收下时改过的，撤了退回改之前的原文：正文、类型、归类、标签，待办的标题和日子；从老接口收的也一样，老接口的回包不多一格', async () => {
    const u = mkUser();
    const change = { 记忆: { content: '对虾过敏', type: 'important_info', dimensions: ['growth'], tags: ['忌口'], title: '忌口' }, 待办: { title: '给爸爸订体检', due_date: null } };
    for (const [name, edits] of Object.entries(change)) {
      const { id } = EACH[name](u);
      // 抽取时给的性质、没有写日子：改的时候去掉的、补上的，也要回到原样
      if (name === '记忆') store.updateCapture(u, id, { payload: { ...store.getCapture(u, id).payload, nature: 'state' } });
      const asked = still(store.getCapture(u, id));
      const keys = Object.keys(captureToCandidate(store.getCapture(u, id), 'zh')).sort();
      for (const [round, text] of [['头一遍', {}], ['改别的再收一遍', name === '记忆' ? { content: '对牛奶过敏' } : { title: '给奶奶订体检' }]]) {
        const said = { ...edits, ...text };
        expect((await processCaptureDecisions({ id: u }, [{ id, decision: 'approve', edits: said }])).failed, round).toEqual([]);
        const now = captureToCandidate(store.getCapture(u, id), 'zh');
        const { dimensions, ...seen } = said; // 归哪几类不在老接口的回包里
        expect(now, round).toMatchObject(seen);
        expect(Object.keys(now).sort(), round).toEqual(keys);
        if (name === '记忆') expect(listEpisodes(u, { limit: 9 }).map((e) => [e.content_raw, e.type]), round).toEqual([[said.content, 'important_info']]);
        expect(await undo(u, { ids: [id] }), round).toEqual({ undone: 1, restored: 1, failed: 0 });
        const back = still(store.getCapture(u, id));
        if (name === '记忆') delete back.payload.entity_ids; // 顺手建的人物卡留着
        expect(back, round).toEqual(asked);
      }
    }
  });

  it('改过的那条后来在记忆页删了：正文清掉，改之前的那份也跟着没有', async () => {
    const u = mkUser();
    const { id } = EACH.记忆(u);
    await processCaptureDecisions({ id: u }, [{ id, decision: 'approve', edits: { content: '对虾过敏' } }]);
    expect(JSON.stringify(store.getCapture(u, id).payload)).toContain('对花生过敏');
    deleteEpisode(u, store.getCapture(u, id).episode_id, { actor: 'user' });
    store.markCapturesForEpisode(u, store.getCapture(u, id).episode_id);
    expect(store.getCapture(u, id).payload).toEqual({});
    expect(await undo(u, { ids: [id] })).toEqual({ undone: 0, restored: 0, failed: 0 });
  });

  it('同一批里新建的卡一起撤掉：指着它的那几条退回来以后不再指着，再收一遍照样落得下', async () => {
    const u = mkUser();
    const src = { source: 'import', source_id: 'src_c' };
    const ids = [
      put(u, { ...entityCandidate({ name: '周老师' }), ...src }), put(u, { ...src, kind: 'entity_fact', payload: { entity_name: '周老师', k: 'city', v: '厦门', content: '周老师在厦门' } }),
      put(u, { ...src, payload: { type: 'relationship_event', content: '周老师教过我三年书法', person: { name: '周老师', relation: '老师' } } }),
    ].map((c) => c.id);
    for (let i = 0; i < 3; i++) {
      const r = await decide(u, { batch: 'import.src_c', accept: ids });
      expect(r).toMatchObject({ accepted: 3, failed: [] });
      expect(store.listEntities(u)).toEqual([expect.objectContaining({ name: '周老师', facts: [expect.objectContaining({ k: 'city', v: '厦门' })] })]);
      expect(await undo(u, { kind: 'accepted', key: r.batch_id })).toEqual({ undone: 3, restored: 3, failed: 0 });
      expect([store.listEntities(u), listEpisodes(u, { limit: 9 })]).toEqual([[], []]);
      expect(JSON.stringify(ids.map((id) => store.getCapture(u, id).payload))).not.toMatch(/"entity_id":"|"entity_ids":\["/);
    }
  });

  it('同一项先后收过两次：一起撤，退回最开始的样子', async () => {
    const u = mkUser();
    updateProfile(u, { core_identity: { basics: { birthplace: { name: '泉州' } } } }, { actor: 'user' });
    const life = lifeOf(u);
    const pause = () => new Promise((r) => { setTimeout(r, 5); });
    const ids = [];
    for (const name of ['厦门', '漳州']) { ids.push(put(u, basicsCandidate({ field: 'birthplace', value: { name } })).id); await pause(); }
    for (const id of ids) { await say(u, id, 'approve'); await pause(); }
    expect(getProfile(u).core_identity.basics.birthplace.name).toBe('漳州');
    expect(await undo(u, { ids })).toEqual({ undone: 2, restored: 2, failed: 0 });
    expect(lifeOf(u)).toEqual(life);
    // 同一毫秒里收的一批：按画出来的先后收，新的在前
    vi.useFakeTimers({ toFake: ['Date'] });
    const r = await decide(u, { batch: 'world', accept: [...ids].reverse() });
    expect(new Set(ids.map((id) => store.getCapture(u, id).decided_at)).size).toBe(1);
    expect(getProfile(u).core_identity.basics.birthplace.name).toBe('厦门');
    expect(await undo(u, { kind: 'accepted', key: r.batch_id })).toEqual({ undone: 2, restored: 2, failed: 0 });
    expect(lifeOf(u)).toEqual(life);
  });

  it('过了期限的只撤、不退回：落下的照删，也不再出来问；不要的过了期限就留在不要', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const u = mkUser();
    const [yes, no, moved] = [
      put(u, { payload: { type: 'important_info', content: '听你说的一件事' } }), put(u, { payload: { type: 'important_info', content: '听你说的另一件' } }),
      put(u, { payload: { type: 'important_info', content: '导入带来的，期限长一些' }, source: 'import', source_id: 'src_l' }),
    ].map((c) => c.id);
    vi.setSystemTime(start + 13 * 86_400_000);
    await say(u, yes, 'approve'); await say(u, moved, 'approve'); await say(u, no, 'reject');
    vi.setSystemTime(start + 15 * 86_400_000);
    expect(await undo(u, { ids: [yes, no, moved] })).toEqual({ undone: 3, restored: 1, failed: 0 });
    expect(listEpisodes(u, { limit: 9 })).toEqual([]);
    expect([yes, no, moved].map((id) => store.getCapture(u, id).status)).toEqual(['undone', 'rejected', 'pending']);
    const l = list(u);
    expect([l.heard, l.batches.map((b) => b.count)]).toEqual([[], [1]]);
  });

  it('导入那份资料的条数跟着退，收完的重新回到「有几条等你看」', async () => {
    const u = mkUser();
    const s = SourceStore.createSource(u, { type: 'file', title: '面试记录.md' });
    SourceStore.updateSource(u, s.id, { status: 'review' });
    const ids = ['一', '二', '三'].map((n) => put(u, { payload: { type: 'important_info', content: `资料里的第${n}件不一样的事` }, source: 'import', source_id: s.id }).id);
    const state = () => { const m = SourceStore.getSource(u, s.id); return [m.status, m.stats.accepted || 0, m.stats.rejected || 0]; };
    const r = await decide(u, { batch: `import.${s.id}`, accept: ids.slice(0, 2), drop: ids.slice(2) });
    expect(state()).toEqual(['done', 2, 1]);
    expect(list(u).kept).toEqual([expect.objectContaining({ name: '面试记录.md', count: 2 })]);
    await undo(u, { kind: 'dropped', key: r.batch_id });
    expect(state()).toEqual(['review', 2, 0]);
    await undo(u, { kind: 'accepted', key: r.batch_id });
    expect(state()).toEqual(['review', 0, 0]);
  });
});

describe('「等你确认」：只有真引擎有的几样', () => {
  it('画像换个新说法：编号就是收件箱用的那个，旧的、新的、依据都在；数组接成一句', () => {
    const u = mkUser();
    addConflict(u, { field: 'core_identity.profession', old_value: '工程师', new_value: '产品经理', new_evidence: '我上个月转岗做产品了' });
    addConflict(u, { field: 'core_identity.values.top_priorities', old_value: ['家人'], new_value: ['家人', '健康'] });
    const { changes, heard } = list(u);
    expect(heard).toEqual([]);
    const snap = buildInboxSnapshot({ id: u }).items.filter((i) => i.conflict);
    expect(changes.map((c) => c.id).sort()).toEqual(snap.map((i) => i.id).sort());
    expect(changes.find((c) => c.field === 'core_identity.profession')).toMatchObject({ old: '工程师', new: '产品经理', quote: '我上个月转岗做产品了' });
    expect(changes.find((c) => c.field === 'core_identity.values.top_priorities')).toMatchObject({ old: '家人', new: '家人，健康' });
  });

  it('年份、算不算大事：答完能撤回原样，那一问也回来', () => {
    const u = mkUser();
    const ev = (contentRaw, value, more = {}) => captureMemory({ store, userId: u, type: 'milestone', contentRaw, writeOrigin: 'chat_auto', embed: false, eventTime: { value, precision: 'year' }, lifeEvent: { kind: 'achievement', level: 'major', status: 'happened', provenance: 'extracted', confidence: 0.9, ...more } }).episode;
    ev('第一次跑完半程马拉松', '2023'); ev('第一次跑完了半程马拉松', '2024');
    const big = ev('第一次带团队', '2021', { kind: 'career', subkind: 'promotion', unsure: 'is_event' });
    const before = list(u);
    const y = before.years[0];
    const other = y.b;
    resolveLifeConflict(u, { a: y.a.id, b: y.b.id, keep: 'a' });
    expect([list(u).years, listEpisodes(u, { limit: 9 }).find((e) => e.id === other.id).event_time.value]).toEqual([[], y.a.event_time.value]);
    setEpisodeFlag(u, other.id, { event_time: other.event_time }, { actor: 'user' });
    resolveLifeConflict(u, { a: y.a.id, b: y.b.id, keep: null });
    expect(() => resolveLifeConflict(u, { a: y.a.id, b: y.b.id })).toThrow('bad_resolution');

    const asked = before.unsure.find((x) => x.id === big.id);
    for (const answer of [null, { kind: 'career', level: 'major' }]) {
      setEpisodeFlag(u, big.id, { life_event: answer }, { actor: 'user' });
      expect(list(u).unsure).toEqual([]);
      setEpisodeFlag(u, big.id, { life_event: asked.life_event }, { actor: 'user' });
    }
    expect(list(u)).toMatchObject({ years: before.years, unsure: before.unsure });
  });

  it('只要带人生节点的和计划：和整份挑出来的一样，别的行连解析都不解析', () => {
    const u = mkUser();
    const big = note(u, '第一次带团队', { eventTime: { value: '2021', precision: 'year' }, lifeEvent: { kind: 'career', level: 'major', status: 'happened', provenance: 'extracted' } });
    const plan = note(u, '打算明年去冰岛', { annotations: { nature: 'plan' } });
    const old = note(u, '下个月去杭州', { lifeEvent: { kind: 'journey', level: 'minor', status: 'upcoming', provenance: 'extracted' } });
    const plain = [note(u, '喜欢喝手冲咖啡', { annotations: { nature: 'opinion' } }), note(u, '别处记着的不算', { contentStruct: { summary: '别处记着的不算', nature: 'plan' } })];
    setEpisodeFlag(u, big.id, { status: 'superseded' }, { actor: 'user' });
    const all = listEpisodes(u, { limit: 100, includeSuperseded: true });
    expect(all).toHaveLength(5);
    expect([all.filter((e) => e.nature === 'plan'), all.filter((e) => e.life_event)].map((l) => l.length)).toEqual([1, 2]);
    const parsed = vi.spyOn(JSON, 'parse');
    const life = listEpisodes(u, { limit: 100, includeSuperseded: true, lifeOnly: true });
    const times = parsed.mock.calls.length;
    parsed.mockRestore();
    expect(life).toEqual(all.filter((e) => ![plain[0].id, plain[1].id].includes(e.id)));
    expect(times).toBe(4); // 那三条，加上记号写在别处的那一条
    // 别的条件照旧管用；标注摘掉了就不再算
    expect(listEpisodes(u, { limit: 1, lifeOnly: true })).toHaveLength(1);
    setEpisodeFlag(u, old.id, { life_event: null }, { actor: 'user' });
    expect(listEpisodes(u, { limit: 100, lifeOnly: true }).map((e) => e.id)).toEqual(expect.arrayContaining([plan.id]));
    expect(listEpisodes(u, { limit: 100, lifeOnly: true }).some((e) => e.id === old.id)).toBe(false);
  });

  it('推测：照简报那一句的开关；关着不出，开着带候选；跳过的规矩在推测自己那边', () => {
    const u = mkUser();
    for (const text of ['回老家厦门过年', '小时候在厦门长大']) captureMemory({ store, userId: u, type: 'important_info', contentRaw: text, writeOrigin: 'chat_auto', embed: false });
    expect(list(u).guesses).toEqual([]);
    process.env.MEMORY_ASK_V2 = 'on';
    expect(list(u, { lang: 'zh' }).guesses).toEqual([expect.objectContaining({ id: 'Q-B-04', target: 'basics.hometown', options: ['厦门'] })]);
    store.updateSettings(u, { privacy_settings: { allow_guess: false } });
    expect(list(u).guesses).toEqual([]);
  });

  it('整批收下真的落成记忆，改过的字算逐条看过；整批撤把它们都删掉，那几条退回原处', async () => {
    const u = mkUser();
    const texts = ['每周三晚上打羽毛球', '在杭州租房住', '对花生过敏', '喜欢听爵士乐'];
    const ids = texts.map((content) => put(u, { payload: { type: 'personal_trait', content }, source: 'import', source_id: 'src_x' }).id);
    const r = await decide(u, { batch: 'import.src_x', accept: ids, edits: { [ids[1]]: { content: '在杭州滨江租房住' } } });
    expect(r).toMatchObject({ accepted: 4, dropped: 0, failed: [], left: 0 });
    const eps = listEpisodes(u, { limit: 100 });
    expect(eps.map((e) => e.content_raw).sort()).toEqual(['每周三晚上打羽毛球', '在杭州滨江租房住', '对花生过敏', '喜欢听爵士乐'].sort());
    expect(eps.find((e) => e.content_raw === '在杭州滨江租房住').confirmed_via).toBe('single');
    expect(eps.find((e) => e.content_raw === '对花生过敏').confirmed_via).toBe('batch');
    expect(list(u).kept).toEqual([expect.objectContaining({ kind: 'accepted', key: r.batch_id, count: 4 })]);
    expect(await undo(u, { kind: 'accepted', key: r.batch_id })).toEqual({ undone: 4, restored: 4, failed: 0 });
    expect(listEpisodes(u, { limit: 100 })).toEqual([]);
    expect(list(u)).toMatchObject({ batches: [{ key: 'import.src_x', count: 4 }], kept: [] });
  });

  it('撤的只是那一批：同一份导入里分两次收下的，撤一次只少一次；过了 7 天的撤不动，也不再列', async () => {
    const u = mkUser();
    const mk = (n) => put(u, { payload: { type: 'personal_trait', content: `各不相同的第 ${n} 件事` }, source: 'import', source_id: 'src_y' }).id;
    const [a, b, c] = [1, 2, 3].map(mk);
    const one = await decide(u, { batch: 'import.src_y', accept: [a, b] });
    const two = await decide(u, { batch: 'import.src_y', accept: [c] });
    expect(two.batch_id).not.toBe(one.batch_id);
    store.updateCapture(u, c, { decided_at: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    expect(list(u).kept.map((k) => k.key)).toEqual([one.batch_id]);
    expect(await undo(u, { kind: 'accepted', key: two.batch_id })).toEqual({ undone: 0, restored: 0, failed: 0 });
    expect(await undo(u, { kind: 'accepted', key: one.batch_id })).toEqual({ undone: 2, restored: 2, failed: 0 });
    expect(listEpisodes(u, { limit: 10 }).map((e) => e.content_raw)).toEqual(['各不相同的第 3 件事']);
  });

  it('自动收下的、复盘收下的照旧整组撤：分别按来源、按那一次；撤了就不再记着，不退回来问', async () => {
    const u = mkUser();
    const at = new Date().toISOString();
    for (const n of ['一', '二']) {
      const c = put(u, { payload: { type: 'personal_trait', content: `自动收下的第${n}条` }, source: 'import', source_id: 'src_z' });
      store.updateCapture(u, c.id, { ...(await approveCaptureWithEdits({ id: u }, c, {}, { auto: true })), status: 'saved', decided_at: at });
    }
    const rv = put(u, { payload: { type: 'personal_trait', content: '复盘收下的那条' }, source: 'review', turn_id: 'rv-9', conversation_id: 'conv-9' });
    store.updateCapture(u, rv.id, { ...(await approveCaptureWithEdits({ id: u }, rv, {}, { auto: true })), status: 'saved', decided_at: null });
    const { kept } = list(u);
    expect(kept.map((k) => [k.kind, k.key, k.count]).sort()).toEqual([['auto_review', 'rv-9', 1], ['auto_saved', 'src_z', 2]]);
    expect(await undo(u, { kind: 'auto_saved', key: 'src_z' })).toEqual({ undone: 2, restored: 0, failed: 0 });
    expect(await undo(u, { kind: 'auto_review', key: 'rv-9' })).toEqual({ undone: 1, restored: 0, failed: 0 });
    expect(list(u)).toMatchObject({ kept: [], heard: [], batches: [] });
    expect(listEpisodes(u, { limit: 10 })).toEqual([]);
    for (const bad of [{ kind: 'whatever', key: 'x' }, { kind: 'accepted' }, {}]) await expect(undo(u, bad)).rejects.toThrow(/kind and key/);
  });

  it('没确认就在用的：收下只是认了它，不带批号、不给整批撤；不要＝把那条删掉', async () => {
    const u = mkUser();
    const mk = (content) => {
      const { episode } = captureMemory({ store, userId: u, type: 'personal_trait', contentRaw: content, writeOrigin: 'gmp_import', status: 'provisional', embed: false });
      return { ep: episode, cap: put(u, { payload: { type: 'personal_trait', content }, status: 'provisional', source: 'gmp_import', episode_id: episode.id }) };
    };
    const [keep, drop] = [mk('包里带来的一条'), mk('包里带来的、写错的另一条')];
    const r = await decide(u, { batch: 'provisional', accept: [keep.cap.id], drop: [drop.cap.id] });
    expect(r).toMatchObject({ accepted: 1, dropped: 1, failed: [], batch_id: null });
    const eps = listEpisodes(u, { limit: 10 });
    expect(eps.map((e) => [e.id, e.status])).toEqual([[keep.ep.id, 'active']]);
    expect(list(u).kept).toEqual([]);
    expect(ADDED_IMPL['waiting.handled'](u).find((x) => x.id === keep.cap.id)?.can_undo).toBeUndefined();
    // 点名撤也不行：在用的那条不会被删，删掉的那条正文已经清了，没有可放回的
    expect(await undo(u, { ids: [keep.cap.id, drop.cap.id] })).toEqual({ undone: 0, restored: 0, failed: 0 });
    expect(listEpisodes(u, { limit: 10 }).map((e) => e.id)).toEqual([keep.ep.id]);
  });

  it('一次最多 500 条，多的数在 left 里；带同一个批号接着发，撤的时候一起撤', async () => {
    const u = mkUser();
    const ids = Array.from({ length: 520 }, (_, i) => put(u, { kind: 'entity_fact', payload: { entity_id: 'e', entity_name: `人${i}`, k: 'city', v: `城${i}`, content: `第${i}个` }, source: 'import', source_id: 'src_big' }).id);
    const first = await decide(u, { batch: 'import.src_big', drop: ids });
    expect(first).toMatchObject({ dropped: 500, left: 20, batch_id: expect.stringMatching(/^wb_/) });
    const rest = list(u).batches[0];
    expect(rest.count).toBe(20);
    const second = await decide(u, { batch: 'import.src_big', drop: ids.slice(500), batch_id: first.batch_id });
    expect(second).toMatchObject({ dropped: 20, left: 0, batch_id: first.batch_id });
    expect(list(u).batches).toEqual([]);
    expect(await undo(u, { kind: 'dropped', key: first.batch_id })).toEqual({ undone: 520, restored: 520, failed: 0 });
    expect(list(u).batches[0].count).toBe(520);
  });

  it('候选原行的来路和收件箱快照认成同一个，一种都不差', () => {
    const u = mkUser();
    const rows = [
      { source: 'import', source_id: 's1' }, { source: 'review', turn_id: 't' }, { source: 'mcp' }, { source: 'a2a' }, { source: 'auto_extract', gate: { source: { label: 'X' } } },
      { source: 'world' }, { source: 'organizer', turn_id: 'r' }, { source: 'goal' }, { source: 'auto_extract' }, { source: 'chat' }, { source: 'consolidation' }, { source: 'gmp_import' }, { source: 'gmp_import', status: 'provisional' },
    ].map((over, i) => put(u, { ...over, payload: { type: 'important_info', content: `来路对拍 ${'甲乙丙丁戊己庚辛壬癸子丑寅'[i]} 号，写得各不一样` } }));
    const byId = Object.fromEntries(buildInboxSnapshot({ id: u }, { itemsLimit: Infinity }).items.map((i) => [i.id, i.origin]));
    expect(Object.keys(byId)).toHaveLength(rows.length);
    for (const c of rows) expect([c.source, originOfCapture(c)]).toEqual([c.source, byId[c.id]]);
  });

  it('计划的最后一天：日、月、年、季节；读不出回 null；已经说过做没做的、还没确认的、不让 AI 碰的不问', () => {
    expect(['2026-05-31', '2026-02', '2024-02', '2025', '2025-春', '2026-13', '下个月', null].map(periodEndDay)).toEqual(['2026-05-31', '2026-02-28', '2024-02-29', '2025-12-31', '2025-12-31', '2026-12-31', null, null]);
    const p = { nature: 'plan', event_time: { value: '2026-05-31' } };
    expect(isPlanDue(p, '2026-06-01')).toBe(true);
    expect(isPlanDue(p, '2026-05-31')).toBe(false);
    expect(isPlanDue({ life_event: { status: 'upcoming' }, event_time: { value: '2026-05' } }, '2026-06-01')).toBe(true);
    for (const over of [{ plan_outcome: 'done' }, { status: 'provisional' }, { ai_excluded: true }, { nature: 'event' }, { event_time: null }]) expect(isPlanDue({ ...p, ...over }, '2026-06-01')).toBe(false);
  });
});
