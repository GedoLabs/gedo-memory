// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 世界开发方案 G13 / G14（11-25）：外来的提议落成待确认、按回执号查状态；基础事实补四项、每项带来源等级。
 * 真引擎（ops/added.mjs 接 src 引擎）上跑；收下 / 撤销走待确认的真管线（processCaptureDecisions / undoCaptureMaterialised）。
 * Run: npx vitest run test/world-write-ports.test.mjs
 */
import { describe, it, expect, afterAll } from 'vitest';

const { Store } = await import('./helpers/ported-host.mjs');
const { ADDED_IMPL } = await import('../ops/added.mjs');
const { processCaptureDecisions, undoCaptureMaterialised } = await import('../src/memory/inbox.service.mjs');
const { getProfile, updateProfile, mergeBasics, wipeUserMemory, BASICS_FIELDS, listPeriods, savePeriod, listEpisodes } = await import('../src/memory/memory-file.service.mjs');
const { captureMemory, deleteEpisodeWithHistory } = await import('../src/memory/capture.mjs');
const { shapeBasics } = await import('../ops/world-reads.mjs');

const store = Store();
const users = [];
const U = (language = 'zh') => {
  const u = store.createUser({ email: `world-write-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com` });
  users.push(u.id);
  store.updateSettings(u.id, { language });
  return u.id;
};
afterAll(async () => { for (const id of users) { try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ } } });
const propose = ADDED_IMPL['basics.propose'];
const proposeCard = ADDED_IMPL['entities.propose'];
const receipt = ADDED_IMPL['inbox.receipt'];
const basicsOf = (u) => getProfile(u)?.core_identity?.basics || {};

describe('G14 基础事实补四项', () => {
  it('九项；性别与婚史认三语的几种说法，认不出就当填错', () => {
    expect(BASICS_FIELDS).toEqual(['birth', 'birthplace', 'hometown', 'call_me', 'family', 'gender', 'marital', 'siblings', 'parents_city']);
    expect(mergeBasics({}, { gender: '女' }).gender).toBe('female');
    expect(mergeBasics({}, { gender: 'Male' }).gender).toBe('male');
    expect(mergeBasics({}, { marital: '既婚' }).marital).toBe('married');
    expect(mergeBasics({}, { marital: 'single' }).marital).toBe('single');
    expect(() => mergeBasics({}, { gender: '差不多' })).toThrow('bad_gender');
    expect(() => mergeBasics({}, { marital: 'complicated' })).toThrow('bad_marital');
    expect(mergeBasics({}, { siblings: [{ name: '小美', relation: '妹妹' }] }).siblings).toEqual([{ name: '小美', relation: '妹妹' }]);
    expect(mergeBasics({}, { parents_city: { name: '厦门' } }).parents_city).toEqual({ name: '厦门' });
  });
  it('每项带来源等级：画像里自己填的＝本人写的', () => {
    const u = U();
    updateProfile(u, { core_identity: { basics: { gender: 'female', parents_city: { name: '厦门' } } } }, { actor: 'user' });
    expect(basicsOf(u).source).toMatchObject({ gender: 'self_written', parents_city: 'self_written' });
  });
  it('给世界的读口：新几项带出、每项带来源等级；兄弟姐妹只给关系词；婚姻状况默认档不出（G15：属「关系和婚育」）', () => {
    const b = mergeBasics({}, { gender: 'female', marital: 'married', siblings: [{ name: '小美', relation: '妹妹' }, { name: '阿杰' }], parents_city: { name: 'Singapore' } });
    const out = shapeBasics({ basics: b, periods: [], entities: [] });
    expect(out.basics.gender).toBe('female');
    expect(out.basics.siblings).toEqual([{ relation: '妹妹' }, { relation: 'sibling' }]);
    expect(out.basics.parents_city?.city).toBeTruthy();
    expect(out.basics.marital).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('小美');
    expect(out.source).toMatchObject({ gender: 'self_written', siblings: 'self_written', parents_city: 'self_written' });
    expect(out.source.marital).toBeUndefined();
    expect(shapeBasics({ basics: mergeBasics({}, { gender: 'undisclosed' }), periods: [], entities: [] }).basics.gender).toBe(null);
  });
});

describe('G13 写回基础事实：进待确认，收下才写画像', () => {
  it('提议 → 待确认一条（来源 world、按账号语言写一句）→ 回执 pending；画像不动', () => {
    const u = U('zh');
    const r = propose(u, { field: 'birthplace', value: { name: '厦门' }, origin: 'world', ref: 'w-init-5' });
    expect(r).toMatchObject({ status: 'pending', receipt_id: expect.any(String) });
    const cap = store.getCapture(u, r.receipt_id);
    expect(cap).toMatchObject({ kind: 'basics_suggest', source: 'world', status: 'pending' });
    expect(cap.payload).toMatchObject({ field: 'birthplace', value: { name: '厦门' }, content: '基础事实 · 出生地：厦门', ref: 'w-init-5' });
    expect(basicsOf(u).birthplace ?? null).toBe(null);
    expect(receipt(u, r.receipt_id)).toMatchObject({ receipt_id: r.receipt_id, kind: 'basics_suggest', status: 'pending', ref: 'w-init-5', result: { field: 'birthplace' } });
  });
  it('值按画像同一套规矩归一；不合规矩、字段不认、空值都抛 invalid', () => {
    const u = U('en');
    expect(propose(u, { field: 'gender', value: '女' }).status).toBe('pending');
    expect(store.listCaptures(u, { status: 'pending', kind: 'basics_suggest', limit: 5, maxAgeDays: 36500 })[0].payload)
      .toMatchObject({ value: 'female', content: 'Basic facts · Gender: Female' });
    expect(() => propose(u, { field: 'gender', value: '差不多' })).toThrow(/bad_gender/);
    expect(() => propose(u, { field: 'height', value: '180' })).toThrow(/unknown field/);
    expect(() => propose(u, { field: 'birth', value: null })).toThrow(/empty value/);
  });
  it('已经是这个值：already；同一条已在等你：回那一条，不再建', () => {
    const u = U();
    updateProfile(u, { core_identity: { basics: { hometown: { name: '厦门' } } } }, { actor: 'user' });
    expect(propose(u, { field: 'hometown', value: { name: '厦门' } })).toEqual({ status: 'already', receipt_id: null });
    const a = propose(u, { field: 'birth', value: '1993' });
    const b = propose(u, { field: 'birth', value: '1993' });
    expect(b.receipt_id).toBe(a.receipt_id);
  });
  it('逐条收下：写进画像，来源＝逐条确认；回执 confirmed', async () => {
    const u = U();
    const r = propose(u, { field: 'birth', value: '1993-04' });
    await processCaptureDecisions({ id: u }, [{ id: r.receipt_id, decision: 'approve' }]);
    expect(basicsOf(u).birth).toEqual({ value: '1993-04', precision: 'month' });
    expect(basicsOf(u).source.birth).toBe('self_confirmed');
    expect(receipt(u, r.receipt_id)).toMatchObject({ status: 'confirmed', result: { field: 'birth' } });
  });
  it('批量收下：来源＝批量收下', async () => {
    const u = U();
    const a = propose(u, { field: 'gender', value: 'male' });
    const b = propose(u, { field: 'parents_city', value: { name: 'Osaka' } });
    await processCaptureDecisions({ id: u }, [{ id: a.receipt_id, decision: 'approve' }, { id: b.receipt_id, decision: 'approve' }]);
    expect(basicsOf(u).source).toMatchObject({ gender: 'bulk_accepted', parents_city: 'bulk_accepted' });
  });
  it('跳过：画像不动，回执 rejected', async () => {
    const u = U();
    const r = propose(u, { field: 'marital', value: 'single' });
    await processCaptureDecisions({ id: u }, [{ id: r.receipt_id, decision: 'reject' }]);
    expect(basicsOf(u).marital ?? null).toBe(null);
    expect(receipt(u, r.receipt_id).status).toBe('rejected');
  });
  it('撤销：还原成收下之前的那一项与来源等级', async () => {
    const u = U();
    updateProfile(u, { core_identity: { basics: { hometown: { name: '泉州' } } } }, { actor: 'user' });
    const r = propose(u, { field: 'hometown', value: { name: '厦门' } });
    await processCaptureDecisions({ id: u }, [{ id: r.receipt_id, decision: 'approve' }]);
    expect(basicsOf(u).hometown).toEqual({ name: '厦门' });
    await undoCaptureMaterialised({ id: u }, store.getCapture(u, r.receipt_id));
    expect(basicsOf(u).hometown).toEqual({ name: '泉州' });
    expect(basicsOf(u).source.hometown).toBe('self_written');
  });
});

describe('G13 提议图鉴卡', () => {
  it('提议 → 待确认；收下建卡、关系写上；回执带卡 id', async () => {
    const u = U('ja');
    const r = proposeCard(u, { name: 'Mei Lin', entity_type: 'person', relation: '大学同学', origin: 'world', ref: 'w-person-2' });
    expect(r.status).toBe('pending');
    expect(store.getCapture(u, r.receipt_id).payload).toMatchObject({ name: 'Mei Lin', relation: '大学同学', content: '「Mei Lin」のカードを作る提案' });
    await processCaptureDecisions({ id: u }, [{ id: r.receipt_id, decision: 'approve' }]);
    const card = store.matchEntityByName(u, 'Mei Lin', { type: 'person' });
    expect(card).toMatchObject({ name: 'Mei Lin', relation: '大学同学' });
    expect(receipt(u, r.receipt_id)).toMatchObject({ status: 'confirmed', result: { entity_id: card.id } });
  });
  it('同名的卡已经有了：already 带卡 id；同名提议已在等你：回那一条', () => {
    const u = U();
    const card = store.upsertEntity(u, { entity_type: 'person', name: '王芳', source: 'manual' });
    expect(proposeCard(u, { name: '王芳' })).toEqual({ status: 'already', receipt_id: null, entity_id: card.id });
    const a = proposeCard(u, { name: '李雷' });
    expect(proposeCard(u, { name: '李雷' }).receipt_id).toBe(a.receipt_id);
    expect(() => proposeCard(u, { name: '  ' })).toThrow(/name is required/);
  });
});

describe('回执', () => {
  it('别人的、不存在的、不是外来提议那几类的：null', () => {
    const u = U();
    const v = U();
    const r = propose(u, { field: 'birth', value: '1990' });
    expect(receipt(v, r.receipt_id)).toBe(null);
    expect(receipt(u, 'cap_nope')).toBe(null);
    const task = store.createCapture(u, { kind: 'task', status: 'pending', source: 'chat', payload: { title: 'x' } });
    expect(receipt(u, task.id)).toBe(null);
    // 世界今天的家提议的待办（来源 world，12-02）查得到
    const mine = store.createCapture(u, { kind: 'task', status: 'pending', source: 'world', payload: { title: '今晚 23:00 前睡', ref: 'home:bed:2026-12-02' } });
    expect(receipt(u, mine.id)).toMatchObject({ kind: 'task', status: 'pending', ref: 'home:bed:2026-12-02' });
  });
  it('世界提议的待办收下以后：回执 confirmed、带新待办的 id；没收下前不带', async () => {
    const u = U('ja');
    const { id } = ADDED_IMPL['inbox.propose'](u, { kind: 'task', status: 'pending', source: 'world', source_trust: 'external', confidence: 0.5,
      payload: { title: '今夜 00:40 までに寝る', due_date: '2026-12-03', origin: 'world', ref: 'home:bed:2026-12-02' } });
    expect(receipt(u, id)).toMatchObject({ status: 'pending', result: {} });
    await processCaptureDecisions({ id: u }, [{ id, decision: 'approve' }]);
    const r = receipt(u, id);
    expect(r).toMatchObject({ kind: 'task', status: 'confirmed', ref: 'home:bed:2026-12-02' });
    expect(typeof r.result.task_id).toBe('string');
    expect(store.getCapture(u, id).task_id).toBe(r.result.task_id);
  });
  // 12-10 世界 E3 b：复盘调整没给日子的目标，改成那个目标下的一个待办，目标 id 放在 payload.goal_id。
  // 新树里待办由 tasks 按定了案的候选建（createTasks 只预留 id），所以候选上留下的 goal_id 必须是核过的。
  it('收下带 goal_id 的待办：你自己的、还在追的目标留着；别人的、没有的、已结束的丢掉 id，待办照收；没带就和原来一样', async () => {
    const u = U('zh');
    const other = U('zh');
    const mine = store.createGoal(u, { title: '把身体练好' });
    const paused = store.createGoal(u, { title: '学日语', status: 'paused' });
    const theirs = store.createGoal(other, { title: '别人的目标' });
    const closed = store.createGoal(u, { title: '跑完半马', status: 'completed' });
    const cases = [[mine.id, mine.id], [paused.id, paused.id], [theirs.id, null], ['goal_nope', null], [closed.id, null], [42, null], [undefined, null]];
    for (const [i, [given, kept]] of cases.entries()) {
      const payload = { title: `每周两次去游泳 ${i}`, due_date: '2026-12-20', origin: 'world', ref: `w:debrief:${i}`, ...(given !== undefined ? { goal_id: given } : {}) };
      const { id } = ADDED_IMPL['inbox.propose'](u, { kind: 'task', status: 'pending', source: 'world', source_trust: 'external', confidence: 0.5, payload });
      const res = await processCaptureDecisions({ id: u }, [{ id, decision: 'approve' }]);
      expect(res.failed).toEqual([]);
      const cap = store.getCapture(u, id);
      expect(cap).toMatchObject({ status: 'confirmed', task_id: expect.any(String) });
      if (kept) expect(cap.payload.goal_id).toBe(kept);
      else expect('goal_id' in cap.payload).toBe(false);
      if (given === undefined) expect(cap.payload).toEqual(payload);
    }
  });
});

// ── 11-26：提议一段时期（住过的城、上学的城、现在的阶段、用工形式写回 Gedo 走这里）──
describe('提议一段时期：进待确认，收下才成为确认过的时期', () => {
  const proposePeriod = ADDED_IMPL['periods.propose'];
  const confirmedOf = (u) => (listPeriods(u).periods || []).filter((p) => p.status === 'confirmed');
  const decide = (u, id, action) => processCaptureDecisions({ id: u }, [{ id, decision: action === 'accept' ? 'approve' : 'reject' }]);

  it('提议 → 待确认一条（来源 world、按账号语言写一句）→ 回执 pending；时期不动', () => {
    const u = U('zh');
    const r = proposePeriod(u, { kind: 'residence', label: '新加坡', start: '2015', place: { name: 'Singapore' }, ref: 'w:onboarding' });
    expect(r.status).toBe('pending');
    const cap = store.getCapture(u, r.receipt_id);
    expect(cap).toMatchObject({ kind: 'period_suggest', status: 'pending', source: 'world' });
    expect(cap.payload.content).toBe('经历 · 住在：新加坡 · 2015 至今');
    expect(cap.payload.period).toMatchObject({ kind: 'residence', label: '新加坡', start: { value: '2015', precision: 'year' }, end: null });
    expect(receipt(u, r.receipt_id)).toMatchObject({ kind: 'period_suggest', status: 'pending' });
    expect(confirmedOf(u)).toHaveLength(0);
  });
  it('值按时期同一套规矩归一；种类不收、没有开始、结束早于开始、用工形式不认，都抛 invalid', () => {
    const u = U();
    for (const bad of [{ kind: 'partner', label: 'x', start: '2020' }, { kind: 'cohabit', label: 'x', start: '2020' }, { kind: 'work', label: '', start: '2020' },
      { kind: 'work', label: 'x' }, { kind: 'work', label: 'x', start: '2020', end: '2019' }, { kind: 'work', label: 'x', start: '2020', employment_form: 'gig' },
      { kind: 'school', label: 'x', start: '2020', employment_form: 'regular' }]) {
      expect(() => proposePeriod(u, bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'invalid' }));
    }
    expect(() => proposePeriod(undefined, { kind: 'work', label: 'x', start: '2020' })).toThrow(/userId/);
  });
  it('收下：成为确认过的时期，回执 confirmed 带时期 id；撤销：那一段删掉', async () => {
    const u = U();
    const r = proposePeriod(u, { kind: 'work', label: '一家做制造业软件的公司', start: '2019-07', employment_form: 'fixed_term' });
    await decide(u, r.receipt_id, 'accept');
    const [p] = confirmedOf(u);
    expect(p).toMatchObject({ kind: 'work', label: '一家做制造业软件的公司', employment_form: 'fixed_term', start: { value: '2019-07' } });
    expect(receipt(u, r.receipt_id)).toMatchObject({ status: 'confirmed', result: { period_id: p.id } });
    await undoCaptureMaterialised({ id: u }, store.getCapture(u, r.receipt_id));
    expect(confirmedOf(u)).toHaveLength(0);
  });
  it('同一段已经有了：already 带它的 id；同一条提议已在等你：回那一条', () => {
    const u = U();
    const saved = savePeriod(u, { kind: 'residence', label: '大阪', start: '2015' });
    expect(proposePeriod(u, { kind: 'residence', label: '大阪', start: '2015-04' })).toEqual({ status: 'already', receipt_id: null, period_id: saved.id });
    const a = proposePeriod(u, { kind: 'school', label: '大学', start: '2010', end: '2014' });
    expect(proposePeriod(u, { kind: 'school', label: '大学', start: '2010', end: '2014' }).receipt_id).toBe(a.receipt_id);
    expect(store.listCaptures(u, { status: 'pending', kind: 'period_suggest', limit: 50, maxAgeDays: 36500 })).toHaveLength(1);
  });
  it('只补用工形式：同一段已经有了、带了不一样的用工形式 → 提议给那一段补这一格；收下写上，撤销还原', async () => {
    const u = U('zh');
    const saved = savePeriod(u, { kind: 'work', label: '会计事务所', start: '2018' });
    const r = proposePeriod(u, { kind: 'work', label: '会计事务所', start: '2018', employment_form: 'dispatch' });
    expect(r.status).toBe('pending');
    const cap = store.getCapture(u, r.receipt_id);
    expect(cap.payload.target_id).toBe(saved.id);
    expect(cap.payload.content).toBe('经历 · 用工形式：劳务派遣（工作 · 会计事务所）');
    await decide(u, r.receipt_id, 'accept');
    expect(confirmedOf(u)).toHaveLength(1);
    expect(confirmedOf(u)[0].employment_form).toBe('dispatch');
    expect(proposePeriod(u, { kind: 'work', label: '会计事务所', start: '2018', employment_form: 'dispatch' }).status).toBe('already');
    await undoCaptureMaterialised({ id: u }, store.getCapture(u, r.receipt_id));
    expect(confirmedOf(u)).toHaveLength(1);
    expect(confirmedOf(u)[0].employment_form).toBeUndefined();
  });
  it('跳过：时期不动，回执 rejected；英文账号写英文的一句', async () => {
    const u = U('en');
    const r = proposePeriod(u, { kind: 'stage', label: 'Full-time parent', start: '2024-03' });
    expect(store.getCapture(u, r.receipt_id).payload.content).toBe('Timeline · Stage: Full-time parent · 2024-03 now');
    await decide(u, r.receipt_id, 'reject');
    expect(confirmedOf(u)).toHaveLength(0);
    expect(receipt(u, r.receipt_id).status).toBe('rejected');
  });
  it('给世界的读口：工作时期带出用工形式', () => {
    const out = shapeBasics({ basics: {}, entities: [], periods: [
      { id: 'p1', kind: 'work', label: 'x', start: { value: '2018', precision: 'year' }, end: null, status: 'confirmed', employment_form: 'self_employed' },
      { id: 'p2', kind: 'school', label: 'y', start: { value: '2010', precision: 'year' }, end: null, status: 'confirmed', employment_form: 'regular' }] });
    expect(out.periods.map((p) => p.form ?? null)).toEqual(['self_employed', null]);
  });
});

describe('更正一条情节的年份 / 地点（世界开发方案 §4.5，events.proposeCorrection）：进待确认，收下才改', () => {
  const proposeFix = ADDED_IMPL['events.proposeCorrection'];
  const readsEvents = ADDED_IMPL['reads.events'];
  const decide = (u, id, action) => processCaptureDecisions({ id: u }, [{ id, decision: action === 'accept' ? 'approve' : 'reject' }]);
  const epOf = (u, id) => (listEpisodes(u, { limit: 1000 }) || []).find((e) => e.id === id);
  /** 一条人生节点：2015 年搬到上海。 */
  const seed = async (u, text = '2015 年搬到上海') => {
    const { episode } = await captureMemory({
      store, userId: u, type: 'important_info', contentRaw: text, writeOrigin: 'test',
      eventTime: { value: '2015-02', precision: 'month' },
      lifeEvent: { kind: 'relocation', level: 'minor', status: 'happened', place: { name: '上海', city: 'Shanghai', country: 'CN' }, provenance: 'model' },
    });
    return episode.id;
  };

  it('提议 → 待确认一条（来源 world、按账号语言写一句、带那条记录的头几个字）→ 回执 pending；情节不动', async () => {
    const u = U('zh');
    const id = await seed(u);
    const r = proposeFix(u, { id, event_time: { value: '2014', precision: 'year' }, place: { city: '厦门' }, ref: 'w:sandbox:1' });
    expect(r.status).toBe('pending');
    const cap = store.getCapture(u, r.receipt_id);
    expect(cap).toMatchObject({ kind: 'event_correction_suggest', status: 'pending', source: 'world' });
    expect(cap.payload).toMatchObject({ episode_id: id, event_time: { value: '2014', precision: 'year' }, place: { name: '厦门', country: 'CN' }, ref: 'w:sandbox:1' });
    expect(cap.payload.content).toBe('更正 · 年份：2014（原来 2015） · 地点：厦门（原来 上海） · 2015 年搬到上海');
    expect(receipt(u, r.receipt_id)).toMatchObject({ kind: 'event_correction_suggest', status: 'pending', ref: 'w:sandbox:1' });
    expect(epOf(u, id).event_time.value).toBe('2015-02');
  });

  it('不合规矩都抛 invalid：没有 id、不是这个人的、删了的、年份不是四位 / 太远 / 不是到年、地点认不出又没给国家、什么都没给', async () => {
    const u = U(); const other = U();
    const id = await seed(u);
    const otherId = await seed(other);
    for (const [why, args] of [
      ['没有 id', { event_time: { value: '2014', precision: 'year' } }],
      ['不是这个人的', { id: otherId, event_time: { value: '2014', precision: 'year' } }],
      ['不存在', { id: 'ep_nope', event_time: { value: '2014', precision: 'year' } }],
      ['两位年份', { id, event_time: { value: '14', precision: 'year' } }],
      ['将来', { id, event_time: { value: '2099', precision: 'year' } }],
      ['到月', { id, event_time: { value: '2014', precision: 'month' } }],
      ['认不出的地点', { id, place: { city: '一个谁也不知道的小地方' } }],
      ['什么都没给', { id }],
    ]) expect(() => proposeFix(u, args), why).toThrow(expect.objectContaining({ code: 'invalid' }));
    deleteEpisodeWithHistory({ store, userId: u, episodeId: id });
    expect(() => proposeFix(u, { id, event_time: { value: '2014', precision: 'year' } })).toThrow(expect.objectContaining({ code: 'invalid' }));
    // 认不出的地名、给了国家：照收（城空着）
    const id2 = await seed(u, '2015 年搬到一个小镇');
    expect(proposeFix(u, { id: id2, place: { city: '一个谁也不知道的小地方', country: 'CN' } }).status).toBe('pending');
  });

  it('时间也能给到月（12-22）：比到月，写「时间」；这个月以后的、月份不成样子的不收；收下以后是到月、你点过头的', async () => {
    const u = U('zh');
    const id = await seed(u);
    expect(proposeFix(u, { id, event_time: { value: '2015-02', precision: 'month' } }).status).toBe('already');
    for (const v of ['2099-01', '2014-13', '1880-05', '2014-5']) expect(() => proposeFix(u, { id, event_time: { value: v, precision: 'month' } }), v).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(() => proposeFix(u, { id, event_time: { value: '2014-05', precision: 'year' } })).toThrow(expect.objectContaining({ code: 'invalid' }));
    const r = proposeFix(u, { id, event_time: { value: '2014-05', precision: 'month' } });
    expect(store.getCapture(u, r.receipt_id).payload.content).toBe('更正 · 时间：2014-05（原来 2015-02） · 2015 年搬到上海');
    await decide(u, r.receipt_id, 'accept');
    expect(epOf(u, id).event_time).toMatchObject({ value: '2014-05', precision: 'month', approximate: false });
    expect(epOf(u, id).event_time).not.toHaveProperty('guessed');
  });

  it('和现在一样的不算：都一样回 already；一样一半只提另一半；同一条情节同样的改法已在等你回那一条', async () => {
    const u = U();
    const id = await seed(u);
    expect(proposeFix(u, { id, event_time: { value: '2015', precision: 'year' }, place: { city: '上海' } })).toEqual({ status: 'already', receipt_id: null });
    const half = proposeFix(u, { id, event_time: { value: '2015', precision: 'year' }, place: { city: '厦门' } });
    const cap = store.getCapture(u, half.receipt_id);
    expect(cap.payload.event_time).toBeUndefined();
    expect(cap.payload.place).toMatchObject({ name: '厦门' });
    expect(proposeFix(u, { id, place: { city: '厦门' } }).receipt_id).toBe(half.receipt_id);
    expect(store.listCaptures(u, { status: 'pending', kind: 'event_correction_suggest', limit: 50, maxAgeDays: 36500 })).toHaveLength(1);
  });

  it('收下：年份精确到年、人生节点上的地点和地点标注都改，来源＝逐条确认；回执 confirmed 带情节 id；世界读回来是改过的', async () => {
    const u = U();
    const id = await seed(u);
    const r = proposeFix(u, { id, event_time: { value: '2014', precision: 'year' }, place: { city: '厦门' } });
    await decide(u, r.receipt_id, 'accept');
    const ep = epOf(u, id);
    expect(ep.event_time).toMatchObject({ value: '2014', precision: 'year', approximate: false });
    expect(ep.life_event.place).toMatchObject({ name: '厦门', country: 'CN' });
    expect(ep.place).toMatchObject({ name: '厦门', country: 'CN' });
    expect(ep.confirmed_via).toBe('single');
    expect(receipt(u, r.receipt_id)).toMatchObject({ status: 'confirmed', result: { episode_id: id } });
    const row = readsEvents(u, { lifeOnly: true }).items.find((e) => e.id === id);
    expect(row.event_time).toMatchObject({ value: '2014', precision: 'year', approximate: false });
    expect(row.life_event.place).toMatchObject({ country: 'CN' });
    expect(row.life_event.place.city).toBe(ep.life_event.place.city);
    expect(proposeFix(u, { id, event_time: { value: '2014', precision: 'year' }, place: { city: '厦门' } }).status).toBe('already');
  });

  it('撤销：还原成收下之前的年份、地点、人生节点的来源和确认状态；回执 undone', async () => {
    const u = U();
    const id = await seed(u);
    const before = epOf(u, id);
    const r = proposeFix(u, { id, event_time: { value: '2014', precision: 'year' }, place: { city: '厦门' } });
    await decide(u, r.receipt_id, 'accept');
    await undoCaptureMaterialised({ id: u }, store.getCapture(u, r.receipt_id));
    const ep = epOf(u, id);
    expect(ep.event_time).toEqual(before.event_time);
    expect(ep.life_event.place).toMatchObject({ name: '上海', city: before.life_event.place.city });
    expect(ep.life_event.provenance).toBe(before.life_event.provenance);
    expect(ep.confirmed_via).toBe(before.confirmed_via);
    store.updateCapture(u, r.receipt_id, { status: 'undone' });   // 撤销路由在 undoCaptureMaterialised 之后标的
    expect(receipt(u, r.receipt_id).status).toBe('undone');
  });

  it('跳过：情节不动，回执 rejected；英文账号写英文的一句', async () => {
    const u = U('en');
    const id = await seed(u, 'Moved to Shanghai for work in 2015');
    const r = proposeFix(u, { id, event_time: { value: '2014', precision: 'year' } });
    expect(store.getCapture(u, r.receipt_id).payload.content).toBe('Correction · Year: 2014 (was 2015) · Moved to Shanghai for wo…');
    await decide(u, r.receipt_id, 'reject');
    expect(epOf(u, id).event_time.value).toBe('2015-02');
    expect(receipt(u, r.receipt_id).status).toBe('rejected');
  });
});

