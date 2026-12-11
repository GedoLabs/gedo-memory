// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 生活偏好（G18 / R2 的家）的确认链：待确认 → 收下 → 落画像 → 注入主对话 → 撤销还原。
 *
 * 这个文件是一处「两头都写了、中间没接上」的碑：`suggest_preference` 把候选放进了
 * 待确认收件箱（stitch-layers 的 B4 守着），`renderPreferenceBlock` 也能把偏好渲染成
 * 注入块（同上）——但**中间那一步从来没跑通过**：
 *   · 收下 / 撤销调的是 `readL1` / `updateL1`，全仓没有定义 → TypeError，被上层包成
 *     `materialise_failed`，用户看到的是「点了收下没反应」；
 *   · 主对话读的是 `context.l1?.preferences`，而 `context.l1` 在主对话里恒为空，
 *     所以即便写进去了也读不到。
 * `lint:undef` 拦不住（对象上不存在的方法不是未声明的变量），原有测试只测了两头的
 * 纯函数，所以一直是绿的。
 *
 * 锁五件事：
 *   ① 收下：成功、落在画像的 `core_identity.preferences`、不碰旧的两个自由文本字段；
 *   ② 撤销：回到 `payload.prev`；当时是新增就摘掉；`never` 只摘这一条；
 *   ③ 读写口：整项替换（不是深合并）、只认词表、Hybrid 继承得到；
 *   ④ 接线：收下之后系统提示里读得出来；无痕与暂停记忆时不注入；
 *   ⑤ 导出：画像里多了偏好，GMP 导出照常（偏好走 identity 的扩展位 extra，顶层不多一个键）。
 *
 * Run: npx vitest run test/ported/preference-suggest-inbox.test.mjs
 *
 *（建账号落在假端口种子上）；① 第一条（executeTool('suggest_preference') 起手）不搬——工具分发归 chat；④ 接线整组两条
 *（buildSystemBlocks 系统提示里的偏好块）不搬——系统提示归 chat；随之去掉 buildSystemBlocks / executeTool。
 */

import { describe, it, expect, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { getMemoryStore } from '../../src/memory/store/index.mjs';
import { MemoryStore } from '../../src/memory/store/MemoryStore.mjs';
import { HybridMemoryStore } from '../../src/memory/store/HybridMemoryStore.mjs';
import { processCaptureDecisions, undoCapturesBatch } from '../../src/memory/inbox.service.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { pcpProfileToGmpIdentity } from '../../src/gmp/pcp-mapping.mjs';
import { validate } from '../../src/gmp/schemas.mjs';

const store = Store();
const memory = getMemoryStore();

// 每条用例一个新账号：偏好是账号级的一份，共用账号会让用例互相垫脚。
const users = [];
function newUser() {
  const u = store.createUser({ email: `pref-${Math.random().toString(36).slice(2, 10)}@example.com` });
  store.updateSettings(u.id, { language: 'zh', timezone: 'Asia/Shanghai' });
  users.push(u);
  return u;
}
afterAll(async () => { for (const u of users) await store.wipeUser(u.id); });

/**
 * 画像上那一份。**刻意走既有的 `getProfile`**，不走这次新增的读写口 ——
 * 断言的是「落在了设计说的那个位置」，不是「新方法自己读得回自己写的」。
 */
const onProfile = (u) => memory.getProfile(u.id).core_identity.preferences || {};

/** 与 `suggest_preference` 工具写进收件箱的 payload 同形。 */
function suggest(u, key, value, quote, sourceRecordId = null) {
  return store.createCapture(u.id, {
    kind: 'preference_suggest', status: 'pending',
    payload: {
      pref_key: key, pref_value: value, quote,
      source_record_id: sourceRecordId,
      content: `偏好：${key} = ${value}（他说：「${quote}」）`,
    },
    confidence: 0.6, importance: 'normal', source: 'chat',
  });
}

// 走的是路由用的那两个入口（decide-batch / undo-batch），不是内部函数：
// 撤销读的是**库里**那份 capture，`payload.prev` 落没落住只有走这条路才测得到。
const approve = (u, c) => processCaptureDecisions(u, [{ id: c.id, decision: 'approve' }]);
const undo = (u, c) => undoCapturesBatch(u, { ids: [c.id] });

// ── ① 收下 ─────────────────────────────────────────────────────────────────
describe('① 收下：偏好落进画像', () => {
  it('旧的两个自由文本字段原样留着（同住一个对象，各管各的键）', async () => {
    const u = newUser();
    memory.updateProfile(u.id, {
      core_identity: { preferences: { communication_style: '简洁直接', motivation_type: '成就' } },
    });

    const c = suggest(u, 'pace', 'relaxed', '我出去玩不爱赶');
    expect((await approve(u, c)).failed).toEqual([]);
    expect(onProfile(u)).toMatchObject({
      communication_style: '简洁直接', motivation_type: '成就', pace: { value: 'relaxed' },
    });

    expect((await undo(u, c)).failed).toEqual([]);
    expect(onProfile(u).pace).toBeUndefined();
    expect(onProfile(u)).toMatchObject({ communication_style: '简洁直接', motivation_type: '成就' });
  });

  it('覆盖是整条替换：新的一条没有出处，就不该沿用上一条的出处', async () => {
    // 深合并会跳过 null —— 新条目的 source_record_id 是 null 时，旧条目的 'rec_1'
    // 会留在原地，于是「舒服为先」这条偏好自称出自一条说「能省就省」的记录。
    const u = newUser();
    expect((await approve(u, suggest(u, 'budget_band', 'lean', '能省就省', 'rec_1'))).failed).toEqual([]);
    expect(onProfile(u).budget_band.source_record_id).toBe('rec_1');

    expect((await approve(u, suggest(u, 'budget_band', 'comfort', '这次想住得好一点'))).failed).toEqual([]);
    expect(onProfile(u).budget_band).toMatchObject({
      value: 'comfort', quote: '这次想住得好一点', source_record_id: null,
    });
  });

  it('认不出的值：收下失败、候选留在待确认、画像一个字不动', async () => {
    const u = newUser();
    const c = suggest(u, 'budget_band', 'cheap', '便宜点');
    const out = await approve(u, c);
    expect(out.confirmed).toEqual([]);
    expect(out.failed).toHaveLength(1);
    expect(out.failed[0]).toMatchObject({ id: c.id, error: 'materialise_failed' });
    expect(out.failed[0].detail).toContain('preference_invalid');
    expect(store.getCapture(u.id, c.id).status).toBe('pending');
    expect(onProfile(u).budget_band).toBeUndefined();
  });
});

// ── ② 撤销 ─────────────────────────────────────────────────────────────────
describe('② 撤销：回到 payload.prev', () => {
  it('当时是新增（prev 为 null）→ 撤销后这一项整个摘掉', async () => {
    const u = newUser();
    const c = suggest(u, 'diet', 'vegetarian', '我吃素');
    expect((await approve(u, c)).failed).toEqual([]);
    expect(onProfile(u).diet.value).toBe('vegetarian');

    const out = await undo(u, c);
    expect(out.failed).toEqual([]);
    expect(out.undone).toEqual([c.id]);
    // 摘掉，不是留一个空壳：深合并删不掉键，这一条守的就是它。
    expect('diet' in onProfile(u)).toBe(false);
    expect(store.getCapture(u.id, c.id).status).toBe('undone');
  });

  it('当时是覆盖 → 撤销后回到改之前那一条，连出处与时间一起', async () => {
    const u = newUser();
    expect((await approve(u, suggest(u, 'budget_band', 'lean', '能省就省', 'rec_1'))).failed).toEqual([]);
    const before = structuredClone(onProfile(u).budget_band);

    const second = suggest(u, 'budget_band', 'comfort', '这次想住得好一点');
    expect((await approve(u, second)).failed).toEqual([]);
    expect(onProfile(u).budget_band.value).toBe('comfort');
    // prev 落在库里那份 capture 上（撤销读的就是它）
    expect(store.getCapture(u.id, second.id).payload.prev).toEqual(before);

    expect((await undo(u, second)).failed).toEqual([]);
    expect(onProfile(u).budget_band).toEqual(before);
  });

  it('never：只摘掉这一条，不动其余几条', async () => {
    const u = newUser();
    const hostel = suggest(u, 'never', '不住青旅', '再也不住青旅了');
    const redEye = suggest(u, 'never', '不坐红眼航班', '半夜的飞机我是真坐不动了');
    expect((await approve(u, hostel)).failed).toEqual([]);
    expect((await approve(u, redEye)).failed).toEqual([]);
    expect(onProfile(u).never.map(x => x.value)).toEqual(['不住青旅', '不坐红眼航班']);

    // 后收的那条：收下它时清单里已经有别的底线 —— prev 认的是「同一条」，不是「清单非空」。
    expect((await undo(u, redEye)).failed).toEqual([]);
    expect(onProfile(u).never.map(x => x.value)).toEqual(['不住青旅']);

    expect((await undo(u, hostel)).failed).toEqual([]);
    expect('never' in onProfile(u)).toBe(false);
  });

  it('never：重复收下的那一条是空操作，撤销它不该连带摘掉原先那条', async () => {
    // 同一条底线换一句原话又被提了一次：合并时去重（清单不变），所以这次收下什么都
    // 没改。撤销它若照样按值去摘，摘掉的是**上一次**确认的那条 —— 而那条候选还标着
    // 「已确认」。红线③：底线只能由用户自己删，不能被一次无关的撤销顺手带走。
    const u = newUser();
    const first = suggest(u, 'never', '不住青旅', '再也不住青旅了');
    expect((await approve(u, first)).failed).toEqual([]);

    const again = suggest(u, 'never', '不住青旅', '上次那家一晚上没合眼，以后出门都订酒店');
    expect(again.id).not.toBe(first.id);              // 原话不同，是另一条候选
    expect((await approve(u, again)).failed).toEqual([]);
    expect(onProfile(u).never).toHaveLength(1);

    expect((await undo(u, again)).failed).toEqual([]);
    expect(onProfile(u).never.map(x => x.value)).toEqual(['不住青旅']);
    expect(onProfile(u).never[0].quote).toBe('再也不住青旅了');
  });
});

// ── ③ 读写口 ───────────────────────────────────────────────────────────────
describe('③ 读写口：整项替换，只认词表', () => {
  it('写口只认词表：乱键、坏值、旧字段都进不来，也冲不掉旧字段', () => {
    const u = newUser();
    memory.updateProfile(u.id, { core_identity: { preferences: { communication_style: '简洁直接' } } });

    const saved = memory.saveLifePreferences(u.id, {
      pace: { value: 'relaxed', quote: '不爱赶', source_record_id: null, at: '2026-09-01T00:00:00.000Z' },
      budget_band: { value: 'cheap', quote: '词表里没有这个值' },
      vibe: { value: 'chill' },
      communication_style: '被调用方顺手带进来的',
      never: 'not-a-list',
    });
    expect(saved).toEqual({
      pace: { value: 'relaxed', quote: '不爱赶', source_record_id: null, at: '2026-09-01T00:00:00.000Z' },
    });
    expect(memory.getLifePreferences(u.id)).toEqual(saved);
    // 缺省画像里的 motivation_type: null 也原样留着：旧字段一个都不归写口管。
    expect(onProfile(u)).toEqual({ communication_style: '简洁直接', motivation_type: null, pace: saved.pace });
  });

  it('读口只给生活偏好那几项，旧字段不混进来', () => {
    const u = newUser();
    expect(memory.getLifePreferences(u.id)).toEqual({});   // 缺省画像里那两个 null 字段不算
    memory.updateProfile(u.id, { core_identity: { preferences: { motivation_type: '成就' } } });
    expect(memory.getLifePreferences(u.id)).toEqual({});
  });

  it('never 清单封顶 20 条', () => {
    const u = newUser();
    const never = Array.from({ length: 25 }, (_, i) => ({ value: `底线 ${i}`, quote: '', at: '2026-09-01T00:00:00.000Z' }));
    expect(memory.saveLifePreferences(u.id, { never }).never).toHaveLength(20);
  });

  it('HybridMemoryStore 继承同一对读写口，解构调用不丢 this', () => {
    // 它的转发表（VECTOR_METHODS）只管向量面；画像这一侧整个继承自 FileMemoryStore。
    const u = newUser();
    const hybrid = new HybridMemoryStore({ index: {}, mode: 'shadow' });
    const { getLifePreferences, saveLifePreferences } = hybrid;
    saveLifePreferences(u.id, { mobility: { value: 'with_kids', quote: '带着俩娃', at: '2026-09-01T00:00:00.000Z' } });
    expect(getLifePreferences(u.id).mobility.value).toBe('with_kids');
    expect(onProfile(u).mobility.value).toBe('with_kids');
  });

  it('抽象基类上有桩：新适配器漏实现会当场抛，而不是 undefined is not a function', () => {
    const bare = new MemoryStore();
    expect(() => bare.getLifePreferences('u')).toThrow(/not implemented/);
    expect(() => bare.saveLifePreferences('u', {})).toThrow(/not implemented/);
  });
});

// ── ⑤ 导出不受牵连 ─────────────────────────────────────────────────────────
describe('⑤ GMP 导出：画像里多了偏好，导出照常', () => {
  it('identity 仍过 schema，整包导得出来', async () => {
    // identity 的 schema 是 additionalProperties:false，校验不过是**整份导出 500**
    //（expertise.level 那次事故）。偏好走 schema 明说的扩展位 extra，顶层一个键都不能多。
    const u = newUser();
    memory.updateProfile(u.id, { core_identity: { name: 'Pref Tester' } });
    expect((await approve(u, suggest(u, 'budget_band', 'comfort', '这次想住得好一点'))).failed).toEqual([]);
    expect((await approve(u, suggest(u, 'never', '不住青旅', '再也不住青旅了'))).failed).toEqual([]);

    const identity = pcpProfileToGmpIdentity(memory.getProfile(u.id));
    expect(validate('identity', identity).valid).toBe(true);
    expect(Object.keys(identity)).not.toContain('budget_band');
    expect(identity.extra.life_preferences.budget_band.value).toBe('comfort');
    expect(identity.extra.life_preferences.never.map(x => x.value)).toEqual(['不住青旅']);

    const pack = await buildPack(u.id, { includeAdapters: false });
    expect(pack.buffer.length).toBeGreaterThan(0);
  });
});
