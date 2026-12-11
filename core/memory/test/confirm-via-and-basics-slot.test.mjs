// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 11-25 两处小修（记忆改版 MEMORY_LIFE_REDESIGN_2026-11 的进度核查、世界开发方案 G11）：
 *   ① 熟悉度「基础」这一格认画像里的基础事实（core_identity.basics）与确认过的住处时期，不只认退役问卷的 birthday / location；
 *   ② 确认状态要真：待确认里一次收下一条记 confirmed_via:'single'，一次收下好几条记 'batch'，都带 confirmed_at；
 *      给世界的读口按它把批量收下的分到「批量收下」那一等，不冒充逐条确认。
 * Run: npx vitest run test/confirm-via-and-basics-slot.test.mjs
 */
import { describe, it, expect, afterAll } from 'vitest';

const { Store } = await import('./helpers/ported-host.mjs');
const { isSlotFilled, getSlotFillStatus } = await import('../src/memory/core-slots.mjs');
const { normalizeAnnotations, CONFIRM_VIA } = await import('../src/memory/types.mjs');
const { processCaptureDecisions } = await import('../src/memory/inbox.service.mjs');
const { listEpisodes, setEpisodeFlag, wipeUserMemory } = await import('../src/memory/memory-file.service.mjs');
const { sourceGradeOf } = await import('../ops/world-reads.mjs');

describe('熟悉度「基础」这一格', () => {
  it('退役问卷的旧字段照认', () => {
    expect(isSlotFilled('identity.basics', { core_identity: { birthday: '1990-05' } })).toBe(true);
    expect(isSlotFilled('identity.basics', { core_identity: { location: '新加坡' } })).toBe(true);
  });
  it('画像里的基础事实：出生、出生地、长大的地方任一项就亮；只有称呼、家里有谁不算', () => {
    expect(isSlotFilled('identity.basics', { core_identity: { basics: { birth: { value: '1993', precision: 'year' } } } })).toBe(true);
    expect(isSlotFilled('identity.basics', { core_identity: { basics: { birthplace: { name: '厦门' } } } })).toBe(true);
    expect(isSlotFilled('identity.basics', { core_identity: { basics: { hometown: { name: 'Singapore' } } } })).toBe(true);
    expect(isSlotFilled('identity.basics', { core_identity: { basics: { call_me: 'Alex', family: [{ name: 'Mei' }] } } })).toBe(false);
    expect(isSlotFilled('identity.basics', { core_identity: { basics: { birth: null, birthplace: null } } })).toBe(false);
  });
  it('确认过的住处时期就是常驻城市，一样算；别的时期不算', () => {
    const lived = { semantic_memory: { life: { periods: [{ kind: 'residence', place: { name: 'Singapore' }, start: { value: '2019' } }] } } };
    const worked = { semantic_memory: { life: { periods: [{ kind: 'work', label: 'Northlight' }] } } };
    expect(isSlotFilled('identity.basics', lived)).toBe(true);
    expect(isSlotFilled('identity.basics', worked)).toBe(false);
  });
  it('百分比跟着涨：只填了基础事实的画像，基础这一格算进已填', () => {
    const s = getSlotFillStatus({ core_identity: { basics: { birth: { value: '1993', precision: 'year' } } } }, {});
    expect(s.slots.find((x) => x.id === 'identity.basics')?.filled).toBe(true);
  });
});

describe('标注收确认的方式与时间', () => {
  it('只收 single / batch 与能解析的时间，别的不要', () => {
    expect(CONFIRM_VIA).toEqual(['single', 'batch']);
    expect(normalizeAnnotations({ confirmed_via: 'batch', confirmed_at: '2026-11-25T03:00:00.000Z' }))
      .toEqual({ confirmed_via: 'batch', confirmed_at: '2026-11-25T03:00:00.000Z' });
    expect(normalizeAnnotations({ confirmed_via: 'everything', confirmed_at: 'yesterday' })).toEqual({});
  });
});

describe('待确认里收下：逐条与批量分开记', () => {
  const store = Store();
  const users = [];
  const U = () => {
    const u = store.createUser({ email: `confirm-via-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com` });
    users.push(u.id);
    return u.id;
  };
  afterAll(async () => {
    for (const id of users) { try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ } }
  });
  const cap = (u, content) => store.createCapture(u, {
    kind: 'memory', source: 'chat', confidence: 0.7, payload: { type: 'important_info', content, tags: [] },
  });
  const epOf = (u, content) => listEpisodes(u, { limit: 50 }).find((e) => e.content_raw === content);

  it('一次收下一条＝single，带确认时间；权威照旧是「你确认的」', async () => {
    const u = U();
    const c = cap(u, '周末去东海岸骑车');
    const r = await processCaptureDecisions({ id: u }, [{ id: c.id, decision: 'approve' }]);
    expect(r.confirmed).toEqual([c.id]);
    const ep = epOf(u, '周末去东海岸骑车');
    expect(ep).toMatchObject({ authority: 'user_confirmed', confirmed_via: 'single' });
    expect(Number.isFinite(Date.parse(ep.confirmed_at))).toBe(true);
    expect(sourceGradeOf(ep.authority, ep.confirmed_via)).toBe('self_confirmed');
  });
  it('一次收下好几条＝batch；给世界的读口落「批量收下」那一等', async () => {
    const u = U();
    const a = cap(u, '在学日语');
    const b = cap(u, '每周三打羽毛球');
    const skip = cap(u, '不想要的这一条');
    await processCaptureDecisions({ id: u }, [
      { id: a.id, decision: 'approve' }, { id: b.id, decision: 'approve' }, { id: skip.id, decision: 'reject' },
    ]);
    for (const content of ['在学日语', '每周三打羽毛球']) {
      const ep = epOf(u, content);
      expect(ep).toMatchObject({ authority: 'user_confirmed', confirmed_via: 'batch' });
      expect(sourceGradeOf(ep.authority, ep.confirmed_via)).toBe('bulk_accepted');
    }
  });
  it('一条收下、一条跳过，仍算逐条', async () => {
    const u = U();
    const a = cap(u, '想换一份离家近的工作');
    const b = cap(u, '跳过这一条');
    await processCaptureDecisions({ id: u }, [{ id: a.id, decision: 'approve' }, { id: b.id, decision: 'reject' }]);
    expect(epOf(u, '想换一份离家近的工作').confirmed_via).toBe('single');
  });
  it('碎片标记也收这两项（转正未确认那条路用）', () => {
    const u = U();
    const c = cap(u, '先落库再转正的一条');
    return processCaptureDecisions({ id: u }, [{ id: c.id, decision: 'approve' }]).then(() => {
      const ep = epOf(u, '先落库再转正的一条');
      const row = setEpisodeFlag(u, ep.id, { confirmed_via: 'batch', confirmed_at: '2026-11-25T04:00:00.000Z' });
      expect(row).toMatchObject({ confirmed_via: 'batch', confirmed_at: '2026-11-25T04:00:00.000Z' });
      const bad = setEpisodeFlag(u, ep.id, { confirmed_via: 'all', confirmed_at: 'soon' });
      expect(bad).toMatchObject({ confirmed_via: 'batch', confirmed_at: '2026-11-25T04:00:00.000Z' });
    });
  });
  it('11-25 之前收下、没有这一项的碎片：照旧算逐条确认', () => {
    expect(sourceGradeOf('user_confirmed')).toBe('self_confirmed');
    expect(sourceGradeOf('auto_saved', 'batch')).toBe('bulk_accepted');
    expect(sourceGradeOf('external', 'batch')).toBe('auto_or_external');
  });
});
