// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一条记忆只对外面的 AI 关上（12-25，1.0 界面第 4 批）：
 *   ① 整条链：每个口子关上之前拿得到、关上之后拿不到，智伴那条路前后一样（用例在 ./closed-outside-cases.mjs，两棵树跑同一份）；
 *   ② 规则自己的细处（只有一份：src/memory/closed-outside.mjs）：怎么认出一段转述可能带着它。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import JSZip from 'jszip';

// 这份不测向量：钉成没配置，别去连本机的 Ollama
process.env.EMBEDDING_PROVIDER = 'openai-compatible';
delete process.env.EMBEDDING_API_KEY;

const model = vi.hoisted(() => ({ on: false, calls: [], reply: () => ({}) }));
vi.mock('../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => model.on,
    runTask: async (taskId, messages) => {
      model.calls.push({ taskId, text: messages.map((m) => m.content).join('\n') });
      const json = await model.reply(taskId);
      return { json, content: JSON.stringify(json) };
    },
  }),
}));

const { Store, ported } = await import('./helpers/ported-host.mjs');
const { createRoutes } = await import('../routes.mjs');
const { closedOutsideCases } = await import('./closed-outside-cases.mjs');
const Mem = await import('../src/memory/memory-file.service.mjs');
const Closed = await import('../src/memory/closed-outside.mjs');

const store = Store();
const routes = createRoutes(ported.host);
const users = [];
afterAll(() => { for (const id of users) Mem.wipeUserMemory(id); });

async function patch(userId, id, body) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'PATCH', url: `/v1/me/episodes/${id}`, headers: {} });
  let status = 0; let out = '';
  const res = { req, writeHead(s) { status = s; }, setHeader() {}, end(x) { out += x ?? ''; } };
  await routes.find((r) => r.method === 'PATCH' && r.path === '/v1/me/episodes/:id').handler(req, res, { u: new URL(req.url, 'http://local'), params: { id }, user: { id: userId } });
  return { status, body: JSON.parse(out) };
}

closedOutsideCases({
  store, Mem, JSZip, patch, model,
  Reads: await import('../src/mcp/memory-reads.mjs'),
  Share: await import('../src/lib/share-scope.mjs'),
  Exporter: await import('../src/gmp/exporter.mjs'),
  Okf: await import('../src/gmp/okf-export.mjs'),
  Capture: await import('../src/memory/capture.mjs'),
  Raw: await import('../src/memory/raw-layer.mjs'),
  Recall: await import('../src/memory/recall.mjs'),
  Context: await import('../src/memory/context-builder.mjs'),
  Organize: await import('../src/memory/organize.service.mjs'),
  Supersede: await import('../src/memory/supersede.mjs'),
  Consolidation: await import('../src/memory/consolidation.service.mjs'),
  Procedures: await import('../src/memory/procedures.mjs'),
  Guesses: await import('../src/memory/guess-store.mjs'),
  Types: await import('../src/memory/types.mjs'),
  Log: await import('../src/memory/change-log.mjs'),
  user() {
    const u = store.createUser({ email: `closed-${randomUUID().slice(0, 8)}@example.com` });
    store.updateSettings(u.id, { language: 'zh' });
    users.push(u.id);
    return u.id;
  },
  /** Gedo 自己的对话归 chat，经 conversations 端口交给引擎：没有来源键的那种会话。 */
  chat(userId, { id, title, turns }) {
    const port = ported.ports.conversations;
    const conv = port.upsert(userId, { sourceKey: null, sessionId: id, title });
    port.append(userId, conv.id, turns.flatMap(([said, reply], i) => [
      { id: `${conv.id}-u${i}`, role: 'user', content: said, metadata: {}, created_at: `2026-12-21T09:0${i}:00.000Z` },
      { id: `${conv.id}-a${i}`, role: 'assistant', content: reply, metadata: {}, created_at: `2026-12-21T09:0${i}:30.000Z` },
    ]));
    return conv;
  },
  addRecord: (userId, r) => ported.seed.addRecord(userId, { id: randomUUID(), fields: {}, status: 'active', created_at: new Date().toISOString(), ...r }),
});

// ── ② 规则自己的细处 ──────────────────────────────────────────────────────────

const { classifyDimensions } = await import('../src/memory/dimension-classifier.mjs');
const { episodeFingerprint } = await import('../src/memory/types.mjs');

/** 关上的一条：写进过画像的。 */
const shut = (content_raw, more = {}) => ({ id: randomUUID(), content_raw, outside_ai_excluded: true, consolidated: true, ...more });
const judged = (eps, open = []) => {
  const closed = Closed.closedOf(eps);
  return { closed, judge: Closed.judgeOf(closed, { classify: classifyDimensions, open: () => open.map((content_raw) => ({ content_raw })) }) };
};

describe('一条都没关：给进去什么，原样还回来', () => {
  it('每一样都是原来那个对象，也不去取开着的那些', () => {
    const closed = Closed.closedOf([{ id: 'a', content_raw: '每周三跑步' }]);
    const open = vi.fn(() => []);
    const judge = Closed.judgeOf(closed, { classify: classifyDimensions, open });
    const profile = { identity: { name: 'Alex' }, semantic: { dimensions: {} } };
    const [ep, cards, records, rules, guesses, life, turns] = [{ evidence: [{ excerpt: 'x' }] }, [{ name: 'a' }], [{ id: 'r' }], { rules: [] }, [{}], { basics: {}, periods: [] }, [{ role: 'user', content: 'x' }]];
    const same = Closed.withoutClosedInProfile(profile, closed, judge);
    expect(same.identity).toBe(profile.identity);
    expect(same.semantic).toBe(profile.semantic);
    const raw = { core_identity: {} };
    expect(Closed.withoutClosedForVisitors(raw, closed, judge)).toBe(raw);
    expect(Closed.withoutClosedEvidence(ep, closed)).toBe(ep);
    expect(Closed.withoutClosedCards(cards, closed, null)).toBe(cards);
    expect(Closed.withoutClosedRecords(records, closed)).toBe(records);
    expect(Closed.withoutClosedRules(rules, closed, null)).toBe(rules);
    expect(Closed.withoutClosedGuesses(guesses, closed)).toBe(guesses);
    expect(Closed.withoutClosedLife(life, [], closed, null)).toBe(life);
    expect(Closed.withoutClosedTurns('c', turns, closed, null, {})).toBe(turns);
    expect([Closed.closedCount(closed), Closed.closedCount(Closed.NOTHING_CLOSED), open.mock.calls.length]).toEqual([0, 0, 0]);
  });
});

describe('一段转述带没带着它', () => {
  it('撞了词就算；谁的话里都有的词、虚词、只是字母碰巧连着，都不算', () => {
    const { judge } = judged([shut('打算明年春天离职，开一家独立书店')]);
    for (const s of ['想开书店', '离职以后', '独立完成过三个项目']) expect(judge.nameOk(s), s).toBe(false);
    for (const s of ['每周三跑步', '打算明年去旅行', '明年想去做点别的', '春游', '', null]) expect(judge.nameOk(s), String(s)).toBe(true);
    const en = judged([shut('I want to open an art studio in Lisbon, checkups first')]).judge;
    for (const s of ['Loves art', 'Opening a studio', 'lisbon', 'annual checkup']) expect(en.nameOk(s), s).toBe(false);
    for (const s of ['Starts the day early', 'Wants to travel first class with people', "Doesn't like it when it's late", 'Runs every Wednesday']) expect(en.nameOk(s), s).toBe(true);
    const ja = judged([shut('来年、本屋をひらきたい。カフェもつける')]).judge;
    for (const s of ['本屋めぐり', 'カフェ巡り', 'お店をひらきたい']) expect(ja.nameOk(s), s).toBe(false);
    for (const s of ['毎週水曜に走る', 'いつも自分で決める']) expect(ja.nameOk(s), s).toBe(true);
  });

  it('开着的某一条里说过同样的话，就照给：外面本来就读得到那一条', () => {
    const eps = [shut('打算离职，开一家独立书店')];
    expect(judged(eps).judge.nameOk('书店')).toBe(false);
    expect(judged(eps, ['周末常去楼下的书店看书']).judge.nameOk('书店')).toBe(true);
    expect(judged(eps, ['周末常去楼下的书店看书']).judge.nameOk('开书店')).toBe(false);
  });

  it('点到的人和地方、它教会画像的技能，也拿来比', () => {
    const { judge } = judged([shut('和他聊得很投机', { content_struct: { people: ['陈默'], locations: ['里斯本'] }, tags: ['skill:手冲咖啡', 'chat'] })]);
    expect([judge.nameOk('陈默'), judge.nameOk('里斯本'), judge.nameOk('手冲'), judge.nameOk('chat')]).toEqual([false, false, false, true]);
  });

  it('文字不是一种，没法比：整句的不给，名字和技能照原样写、照给；没写进去过的不用防', () => {
    const { judge } = judged([shut('打算离职，开一家独立书店')]);
    expect(judge.textOk('Considering a career change')).toBe(false);
    expect(judge.textOk('Python', true)).toBe(true); // 它所在的那一整块是中文写的
    expect(judge.nameOk('Python')).toBe(true);
    const fresh = judged([shut('打算离职，开一家独立书店', { not_in_profile: true })]).judge;
    expect(fresh.textOk('Considering a career change')).toBe(true);
    expect(fresh.textOk('想开书店')).toBe(false); // 身份那几项聊天时就直接写，撞了词照样不给
    expect(fresh.written).toBeNull();
  });

  it('在哪几个方面：说不出的八个都算；同一件事的几版说法合着看；没写进去过的一个都不算', () => {
    expect(['career', 'hobby'].map((d) => judged([shut('嗯嗯那件事就这么定', { dimensions: ['career'] })]).judge.inAreas([d]))).toEqual([true, false]);
    expect(['career', 'hobby'].map((d) => judged([shut('嗯嗯那件事就这么定')]).judge.inAreas([d]))).toEqual([true, true]);
    const now = shut('那件事就这么定', { dimensions: ['career'] });
    const before = { id: 'old', content_raw: '那件事再想想', status: 'superseded', superseded_by: now.id, consolidated: true };
    expect(['career', 'hobby'].map((d) => judged([now, before]).judge.inAreas([d]))).toEqual([true, false]);
    expect(judged([shut('嗯嗯那件事就这么定', { consolidated: false })]).judge.inAreas(['career'])).toBe(false);
    // 从别处导进来的包，画像是整份带进来的：还没轮到夜里那趟，也算写过
    expect(judged([shut('嗯嗯那件事就这么定', { consolidated: false, content_struct: { gmp_source_id: 'x' } })]).judge.inAreas(['career'])).toBe(true);
  });
});

describe('画像给外面的那份', () => {
  const profile = () => ({
    identity: {
      name: '陈默', profession: '产品经理', north_star: '把书店开起来', traits: ['爱跑步', '想开书店'],
      values: { top_priorities: ['家人', '书店'], non_negotiables: ['不熬夜'] },
      expertise: { domains: [{ domain: '选品' }, { domain: '产品设计' }] }, personality: { mbti_proxy: 'INTJ' },
      key_relationships: [{ name: '小雨', role: '朋友' }, { name: '老周', role: '书店合伙人' }],
      extra: { life_preferences: { cuisine: { value: '川菜', quote: '最爱吃川菜' }, places: [{ value: '杭州', quote: '以后书店就开在杭州' }, { value: '成都', quote: '喜欢成都' }] } },
    },
    semantic: {
      dimensions: { career: { summary: '在准备换一条路' }, hobby: { summary: '每周三跑步', skills: ['跑步'] }, social: { summary: '常和老周聊书店' }, family: {} },
      cross_dimension_patterns: [{ pattern: '运动以后睡得好', dimensions: ['health', 'hobby'] }, { pattern: '定下来以后就轻松了', dimensions: ['career'] }],
      milestone_events: [{ event: '跑完第一个半马', dimensions: ['hobby'] }, { event: '定了一件大事' }],
      failure_learnings: [{ lesson: '跑步前要热身，不然容易受伤' }, { lesson: '先问租金' }],
      relationship_map: [{ name: '小雨', role: '朋友' }, { name: '书店老周', role: '朋友' }],
      long_term_summaries: [{ period: '2026-Q4', summary: '这一季很安静' }],
      growth_trajectory: { skill_delta: [{ skill: '跑步' }, { skill: '书店经营' }] },
    },
  });

  it('它所在的方面整段不给，别处撞了词的那几样不给，长期小结不给；别的照给，键都在', () => {
    const { closed, judge } = judged([shut('打算离职，开一家独立书店', { dimensions: ['career'] })]);
    const { identity, semantic } = Closed.withoutClosedInProfile(profile(), closed, judge);
    expect(identity).toEqual({
      name: '陈默', traits: ['爱跑步'], values: { top_priorities: ['家人'], non_negotiables: ['不熬夜'] }, personality: { mbti_proxy: 'INTJ' },
      key_relationships: [{ name: '小雨', role: '朋友' }],
      extra: { life_preferences: { cuisine: { value: '川菜', quote: '最爱吃川菜' }, places: [{ value: '成都', quote: '喜欢成都' }] } },
    });
    expect(semantic).toEqual({
      dimensions: { career: {}, hobby: { summary: '每周三跑步', skills: ['跑步'] }, social: {}, family: {} },
      cross_dimension_patterns: [{ pattern: '运动以后睡得好', dimensions: ['health', 'hobby'] }],
      milestone_events: [{ event: '跑完第一个半马', dimensions: ['hobby'] }],
      failure_learnings: [{ lesson: '跑步前要热身，不然容易受伤' }],
      relationship_map: [{ name: '小雨', role: '朋友' }],
      growth_trajectory: { skill_delta: [{ skill: '跑步' }] },
    });
  });

  it('夜里没写进去过的：情况那一半一格不少，只有聊天时直接写的那几样去掉撞词的', () => {
    const { closed, judge } = judged([shut('打算离职，开一家独立书店', { not_in_profile: true, dimensions: ['career'] })]);
    const p = profile();
    const out = Closed.withoutClosedInProfile(p, closed, judge);
    expect(out.semantic).toBe(p.semantic);
    expect(out.identity).toMatchObject({ profession: '产品经理', traits: ['爱跑步'], expertise: { domains: [{ domain: '选品' }, { domain: '产品设计' }] } });
    expect(out.identity).not.toHaveProperty('north_star');
  });

  it('名字只有关上的那条说的就是「我叫什么」才不给', () => {
    const nameWith = (said) => { const { closed, judge } = judged([shut(said, { dimensions: ['hobby'] })]); return Closed.withoutClosedInProfile(profile(), closed, judge).identity.name; };
    expect(nameWith('我的真名是陈默')).toBeUndefined();
    expect(nameWith('陈默和小雨去跑步了')).toBe('陈默');
  });

  it('分身对访客说的那几样：同一条规矩，进出都是画像原件的形状', () => {
    const { closed, judge } = judged([shut('打算离职，开一家独立书店', { dimensions: ['career'] })]);
    const raw = {
      core_identity: { name: '陈默', profession: '产品经理', traits: ['爱跑步', '想开书店'], values: { top_priorities: ['书店'] }, basics: { hometown: '杭州' }, north_star: '开书店' },
      semantic_memory: { dimensions: { hobby: { summary: '每周三跑步' }, career: { summary: '在准备开书店' } } },
    };
    expect(Closed.withoutClosedForVisitors(raw, closed, judge)).toEqual({
      core_identity: { name: '陈默', traits: ['爱跑步'] }, semantic_memory: { dimensions: { hobby: { summary: '每周三跑步' } } },
    });
    expect(Closed.withoutClosedForVisitors(null, closed, judge)).toEqual({ core_identity: {}, semantic_memory: { dimensions: { hobby: {} } } });
  });
});

describe('包里那几份附带的', () => {
  const eps = [shut('打算离职，开一家独立书店', { id: 'ep', entity_ids: ['c1'], tags: ['record:r1'], content_struct: { record: { id: 'r2' } }, evidence: [{ kind: 'turn', conversation_id: 'c', turn_id: 't9', excerpt: '我想开书店' }] })];
  const { closed, judge } = judged(eps);

  it('卡片：从它建出来的整张不带，你自己建的留着名字；小结、事实、备注撞了词的去掉', () => {
    const card = (id, name, source, more = {}) => ({ id, name, source, relation: '', aliases: [], facts: [], note: '', ai_summary: '', ...more });
    expect(Closed.withoutClosedCards([
      card('c1', '小雨', 'manual', { relation: '朋友', aliases: ['雨仔', '书店小雨'], facts: [{ k: '打算', v: '合开书店' }, { k: '住在', v: '慕尼黑' }], ai_summary: '最近常聊起新的打算' }),
      card('c2', '独立书店', 'auto_suggest'), card('c3', '离职那家', 'manual', { note: '离职前待的' }), card('c4', '老周', 'auto_suggest', { relation: '书店合伙人', ai_summary: '在杭州' }),
    ], closed, judge)).toEqual([
      card('c1', '小雨', 'manual', { relation: '朋友', aliases: ['雨仔'], facts: [{ k: '住在', v: '慕尼黑' }] }),
      card('c3', '离职那家', 'manual'), card('c4', '老周', 'auto_suggest', { ai_summary: '在杭州' }),
    ]);
  });

  it('记录：互链的、出自它的、同一轮说的，不带；别的照带', () => {
    const rows = [{ id: 'r1' }, { id: 'r2' }, { id: 'r3', origin: { episode_ids: ['ep'] } }, { id: 'r4', origin: { conversation_id: 'c', turn_id: 't9' } }, { id: 'r5', origin: { conversation_id: 'c', turn_id: 't1' } }, { id: 'r6' }];
    expect(Closed.withoutClosedRecords(rows, closed).map((r) => r.id)).toEqual(['r5', 'r6']);
  });

  it('做法和作息：撞了词的、依据里有它的，不带；别的格照旧', () => {
    const doc = { version: '0.2.0', rules: [{ rule_text: '看书店：先问租金' }, { rule_text: '周会先写结论', evidence_episode_ids: ['ep'] }, { rule_text: '周报先列数字' }], preferences: { productive_hours: [9], morning_routine: '先去书店', evening_routine: '早睡' } };
    expect(Closed.withoutClosedRules(doc, closed, judge)).toEqual({ version: '0.2.0', rules: [{ rule_text: '周报先列数字' }], preferences: { productive_hours: [9], evening_routine: '早睡' } });
  });

  it('一生：从它来的、撞了词的时期不带，出生年份对得上的不带；一样不剩就没有这一份', () => {
    const life = { version: '1', basics: { hometown: { name: '杭州' }, occupation: '书店店主', family: [{ name: '老周', relation: '书店合伙人' }, { name: '小雨' }], source: { hometown: 'user', occupation: 'user' } },
      periods: [{ id: 'p1', label: '换路' }, { id: 'p2', label: '筹备书店' }, { id: 'p3', label: '在杭州' }], chapters: [{ name: '开书店以前' }, { name: '上学' }] };
    expect(Closed.withoutClosedLife(life, [{ id: 'p1', sources: ['ep'] }, { id: 'p3', sources: ['x'] }], closed, judge)).toEqual({
      version: '1', basics: { hometown: { name: '杭州' }, family: [{ name: '小雨' }], source: { hometown: 'user' } }, periods: [{ id: 'p3', label: '在杭州' }], chapters: [{ name: '上学' }],
    });
    const born = judged([shut('我是 1987 年生的')]);
    const only = { version: '1', basics: { birth: { value: '1987-04' } }, periods: [] };
    expect(Closed.withoutClosedLife(only, [], born.closed, born.judge)).toBeNull();
    expect(Closed.withoutClosedLife({ ...only, basics: { birth: { value: '1990' } } }, [], born.closed, born.judge)).toMatchObject({ basics: { birth: { value: '1990' } } });
    expect(Closed.withoutClosedLife(null, [], closed, judge)).toBeNull();
  });
});

describe('对话和出处', () => {
  const said = '我想好了，要去开一家独立书店';
  const eps = [shut('打算开一家独立书店', { evidence: [
    { kind: 'turn', conversation_id: 'c', turn_id: 'trace', hash: episodeFingerprint('turn', said), excerpt: said },
    { kind: 'source', source_id: 's', chunk_i: 2, excerpt: '资料里也写着要开独立书店' },
  ] })];
  const { closed, judge } = judged(eps);
  const convo = (rows) => rows.map(([role, content], i) => ({ id: `m${i}`, role, content, metadata: {} }));
  const left = (rows, id = 'c', more = {}) => Closed.withoutClosedTurns(id, convo(rows), closed, judge, { fingerprint: (t) => episodeFingerprint('turn', t), ...more }).map((m) => m.content);

  it('出自的那一轮连回答一起去掉；前后还在说它的跟着去掉，换了话题就停', () => {
    const rows = [
      ['user', '早'], ['assistant', '早。'], ['user', '书店一般开在哪儿'], ['assistant', '看人流。'], ['user', said], ['assistant', '想好了就做。'],
      ['user', '那先看铺面'], ['assistant', '书店的租金别超过两成。'], ['user', '明天有雨吗'], ['assistant', '九点前后。'], ['user', '楼下那家书店几点关门'], ['assistant', '九点。'],
    ];
    expect(left(rows)).toEqual(['早', '早。', '明天有雨吗', '九点前后。', '楼下那家书店几点关门', '九点。']);
  });

  it('指纹对得上才算这一段里的：别的对话里一样的话，看它有没有整句抄着', () => {
    expect(left([['user', '在吗'], ['user', said], ['assistant', '好。']], 'other')).toEqual(['在吗']);
    expect(left([['user', '楼下的书店关了'], ['assistant', '可惜。']], 'other')).toEqual(['楼下的书店关了', '可惜。']);
    expect(left([['assistant', '在的。'], ['user', '在吗'], ['assistant', '在。']])).toEqual(['在的。', '在吗', '在。']);
    expect(left([['user', '甲'], ['assistant', '乙'], ['user', '丙']], 'other', { messageIds: new Set(['m1']) })).toEqual(['丙']);
  });

  it('开着的那条，出处里和它同一句的去掉：同一轮、同一段资料、整句抄着的；别的留着', () => {
    const ep = { evidence: [
      { kind: 'turn', conversation_id: 'c', turn_id: 'trace', excerpt: '上半句' }, { kind: 'source', source_id: 's', chunk_i: 2, excerpt: '另一句' },
      { kind: 'turn', conversation_id: 'x', turn_id: 'y', excerpt: `先说一声，${said}。` }, { kind: 'source', source_id: 's', chunk_i: 3, excerpt: '租金' }, { kind: 'capture', excerpt: '想跑步' },
    ] };
    expect(Closed.withoutClosedEvidence(ep, closed).evidence.map((e) => e.excerpt)).toEqual(['租金', '想跑步']);
    const free = { evidence: [{ kind: 'capture', excerpt: '想跑步' }] };
    expect(Closed.withoutClosedEvidence(free, closed)).toBe(free);
  });

  it('旧版本跟着最新那一版走；自己带着记号的那几版，打开的时候一起打开', () => {
    const all = [
      { id: 'a', content_raw: '说法一', status: 'superseded', superseded_by: 'b', outside_ai_excluded: true }, { id: 'b', content_raw: '说法二', status: 'superseded', superseded_by: 'c' },
      { id: 'c', content_raw: '说法三', outside_ai_excluded: true }, { id: 'd', content_raw: '别的事' }, { id: 'e', content_raw: '绕圈一', superseded_by: 'f' }, { id: 'f', content_raw: '绕圈二', superseded_by: 'e' },
    ];
    expect([...Closed.closedOf(all).ids]).toEqual(['a', 'b', 'c']);
    expect(Closed.closedCount(Closed.closedOf(all))).toBe(1);
    expect(Closed.closedVersionsOf(all, 'c').map((e) => e.id)).toEqual(['a']);
    expect(Closed.closedVersionsOf(all, 'd')).toEqual([]);
  });
});
