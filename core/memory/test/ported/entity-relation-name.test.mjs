// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 图鉴卡的名字与关系（10-06 web 走查 I1 / I12）。
 *
 * 那一次：英文账号在对话里说「老婆叫小雨」，待确认里是「Xiaoyu: relationship = My wife」，
 * 收下后的人物卡 name="Xiaoyu"、relation=""——「小雨」哪儿都找不到，下次再提「小雨」
 * matchEntityByName 认不出，又建一张重复卡。
 *
 * 钉四件事：
 *  ① 抽取提示要求专有名字照原文写（英文账号也是），关系用固定键 relation；
 *  ② 抽取结果里的关系键归一成 relation、值剥掉「My / 我的」；
 *  ③ 收下（含修复前就躺在待确认里的旧键）→ 卡片名是原文、relation 字段有值、不进 facts；
 *     撤销还原；
 *  ④ 已有卡时按 relation 字段判「新键」，不会每轮都当新事实再推一次。
 *
 * Run: npx vitest run test/ported/entity-relation-name.test.mjs
 *
 * ../helpers/ported-host.mjs（建账号、删账号落在假端口种子上）。没有不搬的块。
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';

const prompts = [];
let nextReply = { should_extract: false, extractions: [] };
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    runTask: async (_taskId, messages) => {
      prompts.push(messages.find((m) => m.role === 'system')?.content || '');
      return { content: JSON.stringify(nextReply), json: nextReply };
    },
  }),
}));

const { analyzeMessage, analyzeConversation } = await import('../../src/services/extract.service.mjs');
const { canonicalFactKey, cleanRelationValue, entityFactValue } = await import('../../src/memory/entity-relation.mjs');
const { Store } = await import('../helpers/ported-host.mjs');
const { approveCaptureWithEdits, undoCaptureMaterialised } = await import('../../src/memory/inbox.service.mjs');
const { wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
const U = (tag) => {
  const u = store.createUser({ email: `rel-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com` });
  users.push(u.id);
  return u.id;
};
afterAll(async () => {
  for (const id of users) {
    try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ }
  }
});
beforeEach(() => { prompts.length = 0; nextReply = { should_extract: false, extractions: [] }; });

describe('① 提示词：名字照原文、关系用 relation', () => {
  it.each([
    ['单轮抽取', () => analyzeMessage('顺便说一下：老婆叫小雨', [], { language: 'en' })],
    ['对话复盘', () => analyzeConversation('user: 老婆叫小雨', { language: 'en' })],
  ])('%s（英文账号）', async (_name, run) => {
    await run();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/输出语言：.*English/);   // 其余文字照旧跟账号语言
    expect(prompts[0]).toMatch(/不要翻译、不要转拼音或罗马字/);
    expect(prompts[0]).not.toMatch(/妻子 \/ 同事/);   // 关系的例子只举账号语言那一种
    expect(prompts[0]).toMatch(/fact_key="relation"/);
  });
});

describe('② 抽取结果里的关系键归一', () => {
  it('relationship = My wife → relation = wife，名字原样', async () => {
    nextReply = {
      should_extract: true,
      extractions: [{
        kind: 'entity_fact', entity_name: '小雨', entity_type: 'person',
        fact_key: 'relationship', fact_value: 'My wife', confidence: 0.9, importance: 'core',
      }],
    };
    const r = await analyzeMessage('老婆叫小雨', [], { language: 'en' });
    expect(r.extractions[0]).toMatchObject({ entity_name: '小雨', fact_key: 'relation', fact_value: 'wife' });
  });

  it('同义键与前缀', () => {
    for (const k of ['relation', 'Relationship', '关系', '続柄']) expect(canonicalFactKey(k)).toBe('relation');
    expect(canonicalFactKey('birthday')).toBe('birthday');
    expect(cleanRelationValue('my coworker')).toBe('coworker');
    expect(cleanRelationValue('我的妈妈')).toBe('妈妈');
    expect(cleanRelationValue('私の妻')).toBe('妻');
  });
});

describe('③ 收下 / 撤销', () => {
  const pendingFact = (u, payload) => store.createCapture(u, {
    kind: 'entity_fact', status: 'pending', confidence: 0.9, importance: 'core', payload,
  });

  it('新抽取：建一张名为原文的人物卡，relation 落在卡片字段、不进 facts', async () => {
    const u = U('new');
    const cap = pendingFact(u, { entity_id: null, entity_name: '小雨', entity_type: 'person', k: 'relation', v: 'wife', prev: null });
    await approveCaptureWithEdits({ id: u }, cap, {});
    const card = store.matchEntityByName(u, '小雨');
    expect(card).toMatchObject({ name: '小雨', entity_type: 'person', relation: 'wife', role: 'wife' });
    expect(card.facts).toEqual([]);
  });

  it('修复前就躺在待确认里的「relationship = My wife」：收下后同样落到 relation', async () => {
    const u = U('legacy');
    const cap = pendingFact(u, { entity_id: null, entity_name: 'Xiaoyu', entity_type: 'person', k: 'relationship', v: 'My wife', prev: null });
    const patch = await approveCaptureWithEdits({ id: u }, cap, {});
    const card = store.matchEntityByName(u, 'Xiaoyu');
    expect(card.relation).toBe('wife');
    expect(card.facts.some((f) => f.k === 'relationship')).toBe(false);

    // 撤销：按归一后的键还原（当时卡片上没有关系 → 清空）
    await undoCaptureMaterialised({ id: u }, { ...cap, ...patch });
    expect(store.getEntity(u, card.id).relation).toBe('');
  });

  it('已有关系的卡：改关系可撤销回原值', async () => {
    const u = U('change');
    const card = store.upsertEntity(u, { entity_type: 'person', name: 'Alex', relation: 'friend' });
    const cap = pendingFact(u, { entity_id: card.id, entity_name: 'Alex', entity_type: 'person', k: 'relation', v: 'coworker', prev: 'friend' });
    const patch = await approveCaptureWithEdits({ id: u }, cap, {});
    expect(store.getEntity(u, card.id).relation).toBe('coworker');
    await undoCaptureMaterialised({ id: u }, { ...cap, ...patch });
    expect(store.getEntity(u, card.id).relation).toBe('friend');
  });
});

describe('④ 已有卡时按 relation 字段判新旧', () => {
  it('entityFactValue 读卡片字段而不是 facts', () => {
    expect(entityFactValue({ relation: 'wife', facts: [] }, 'relation')).toBe('wife');
    expect(entityFactValue({ relation: '', facts: [] }, 'relation')).toBeNull();
    expect(entityFactValue({ facts: [{ k: 'birthday', v: '3/8' }] }, 'birthday')).toBe('3/8');
    expect(entityFactValue(null, 'birthday')).toBeNull();
  });
});
