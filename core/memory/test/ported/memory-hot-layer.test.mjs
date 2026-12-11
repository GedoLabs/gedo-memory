// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 常驻层：画像写前快照 + 误删形状守卫（C9），以及「还可以查的」索引。
 *
 * 钉住：
 *  ① 形状：加、改都放行；一次删一半以上（骤缩）、底线 / 最在意的事一次净少两条以上（侵蚀）拒；
 *  ② 守卫写：被删的几处原样写回、想改成的样子进待确认（画像变更），其余更新照常生效；写前留快照，环形 10 份；
 *  ③ 索引：列人物卡 / 资料集 / 生活记录的名字，「不让 AI 碰」的卡不列，按账号语言，≤ 120 token；
 *     进了 buildMemoryContext 的注入；暂停记忆时整段不出。
 *
 * Run: npx vitest run test/ported/memory-hot-layer.test.mjs
 *
 */
import { describe, it, expect, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { getProfile, updateProfile, getConflicts, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { shapeVerdict, guardedProfileWrite, listProfileSnapshots } from '../../src/memory/profile-guard.mjs';
import { renderLookupIndex, LOOKUP_INDEX_MAX_TOKENS } from '../../src/memory/lookup-index.mjs';
import { createCollection } from '../../src/memory/collection-store.mjs';
import { buildMemoryContext } from '../../src/memory/context-builder.mjs';

const store = Store();
const users = [];
afterAll(async () => { for (const id of users) { await store.wipeUser(id); wipeUserMemory(id); } });
function mkUser(tag, lang = 'zh') {
  const u = store.createUser({ email: `hot-${tag}-${Math.random().toString(36).slice(2, 8)}@example.com` });
  store.updateSettings(u.id, { language: lang });
  users.push(u.id);
  return u.id;
}

const ci = (over = {}) => ({
  core_identity: {
    name: '小明', profession: '产品经理',
    traits: ['认真', '好奇'],
    values: { top_priorities: ['家人', '健康', '成长'], non_negotiables: ['不撒谎', '不拿健康换钱', '不欠钱'] },
    ...over,
  },
});

describe('① 形状判断', () => {
  it('加、改都放行', () => {
    const after = ci({ traits: ['认真', '好奇', '耐心'], profession: '产品负责人' });
    expect(shapeVerdict(ci(), after).ok).toBe(true);
  });

  it('整份清单换了措辞（删一加一）：不算删', () => {
    const after = ci({ traits: ['细致', '求知欲强'], values: { top_priorities: ['家庭', '身体', '学习'], non_negotiables: ['诚实', '健康优先', '不负债'] } });
    expect(shapeVerdict(ci(), after).ok).toBe(true);
  });

  it('底线一次少两条：侵蚀', () => {
    const v = shapeVerdict(ci(), ci({ values: { top_priorities: ['家人', '健康', '成长'], non_negotiables: ['不撒谎'] } }));
    expect(v).toMatchObject({ ok: false, reason: 'erosion' });
    expect(v.fields).toEqual(['core_identity.values.non_negotiables']);
  });

  it('整份画像缩成两三行：骤缩', () => {
    const v = shapeVerdict(ci(), { core_identity: { name: '小明', traits: [], values: {} } });
    expect(v).toMatchObject({ ok: false, reason: 'shrink' });
  });
});

describe('② 守卫写', () => {
  it('侵蚀：底线原样写回、改动进待确认；别的字段照常更新；留了快照', () => {
    const U = mkUser('guard');
    updateProfile(U, ci());
    const r = guardedProfileWrite(U, {
      core_identity: { profession: '产品负责人', values: { top_priorities: ['家人', '健康', '成长'], non_negotiables: ['不撒谎'] } },
    }, { source: 'test' });
    expect(r.guarded).toMatchObject({ reason: 'erosion' });
    const p = getProfile(U);
    expect(p.core_identity.values.non_negotiables).toEqual(['不撒谎', '不拿健康换钱', '不欠钱']);
    expect(p.core_identity.profession).toBe('产品负责人');
    const c = getConflicts(U).find((x) => x.field === 'core_identity.values.non_negotiables');
    expect(c).toMatchObject({ resolved: false, new_value: ['不撒谎'] });
    expect(listProfileSnapshots(U).at(-1)).toMatchObject({ reason: 'test' });
  });

  it('正常的更新：直接写，不进待确认', () => {
    const U = mkUser('normal');
    updateProfile(U, ci());
    const r = guardedProfileWrite(U, { core_identity: { traits: ['认真', '好奇', '耐心'] } });
    expect(r.guarded).toBeUndefined();
    expect(getProfile(U).core_identity.traits).toEqual(['认真', '好奇', '耐心']);
    expect(getConflicts(U)).toEqual([]);
  });

  it('快照环形保留 10 份', () => {
    const U = mkUser('ring');
    updateProfile(U, ci());
    for (let i = 0; i < 13; i++) guardedProfileWrite(U, { core_identity: { profession: `职位${i}` } }, { source: `r${i}` });
    const snaps = listProfileSnapshots(U);
    expect(snaps).toHaveLength(10);
    expect(snaps.at(-1).reason).toBe('r12');
  });
});

describe('③ 可查索引', () => {
  it('列名字、不列「不让 AI 碰」的卡；进注入；暂停记忆时不出', async () => {
    const U = mkUser('index');
    store.upsertEntity(U, { entity_type: 'person', name: '小雨', facts: [{ k: '关系', v: '妻子' }] });
    const hidden = store.upsertEntity(U, { entity_type: 'person', name: '老王' });
    store.upsertEntity(U, { id: hidden.id, ai_excluded: true });
    createCollection(U, { name: '体检报告' });

    const text = renderLookupIndex(U, { lang: 'zh' });
    expect(text).toContain('## 还可以查的');
    expect(text).toContain('小雨');
    expect(text).toContain('体检报告');
    expect(text).not.toContain('老王');

    const ctx = await buildMemoryContext(U, { query: '小雨最近怎么样' });
    expect(ctx.contextText).toContain('还可以查的');
    expect(ctx.layers.lookup_index.tokens).toBeLessThanOrEqual(LOOKUP_INDEX_MAX_TOKENS);

    store.updateSettings(U, { privacy_settings: { pause_memory: true } });
    const paused = await buildMemoryContext(U, { query: '小雨' });
    expect(paused.contextText).not.toContain('小雨');
  });

  it('按账号语言；超预算从尾部收', () => {
    const U = mkUser('index-en', 'en');
    for (let i = 0; i < 8; i++) store.upsertEntity(U, { entity_type: 'person', name: `一个很长很长的名字第${i}号朋友` });
    const text = renderLookupIndex(U, { lang: 'en', maxTokens: 80 });
    expect(text.startsWith('## What else you can look up')).toBe(true);
    const short = renderLookupIndex(U, { lang: 'en', maxTokens: 10_000 });
    expect(text.length).toBeLessThan(short.length);
  });

  it('什么都没有：空串', () => {
    const U = mkUser('index-empty');
    expect(renderLookupIndex(U, { lang: 'zh' })).toBe('');
  });
});
