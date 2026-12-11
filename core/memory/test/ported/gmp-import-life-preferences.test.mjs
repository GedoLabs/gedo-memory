// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `.gmp` 导入不能抹掉已经收下的生活偏好（G18 / R2，见 src/memory/life-preferences.mjs）。
 *
 * 导入写画像走的是 `replaceProfile`（整份替换），新画像由 `gmpToPcpProfile` 拼出来，
 * 其中 `preferences` 写死为两个旧自由文本字段的 null。而 Gedo 自己导出的 identity.json
 * 恒有 `version` 键，所以**导入任何一份 Gedo 导出包**都会走到整份替换 —— 用户在待确认里
 * 一条条点过「收下」的偏好，一次导入就全没了，连自己导出再导回同一账号也不例外。
 *
 * 锁五件事：
 *   ① 自己导出、导回同一账号：偏好原样还在（原话、出处、时间都不重算），也不多问一句；
 *   ② 导入别人的包：本账号的偏好不被冲掉；
 *   ③ 只保生活偏好：旧的两个自由文本字段照旧由包决定，这里不顺手改；
 *   ④ 导入途中刚收下的一条也在：偏好在整份替换那一刻现读，不用开头那份画像快照；
 *   ⑤ 包里带的偏好（identity.extra.life_preferences）只进待确认，收下才写进画像 ——
 *      包是可以手写的，直写等于让任何人替用户改掉预算带与底线。
 *
 * Run: npx vitest run test/ported/gmp-import-life-preferences.test.mjs
 *
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import JSZip from 'jszip';

// ④ 的钩子：importer 读完画像快照，紧接着在同一段同步代码里拿它调 detectConflicts；
// 此后隔着几次 await 才整份替换。钩在这里，就能把一次「收下」排进这个空档。
const hook = vi.hoisted(() => ({ onSnapshot: null }));
vi.mock('../../src/memory/conflict-resolver.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    detectConflicts: (existing, incoming) => {
      hook.onSnapshot?.(existing);
      return actual.detectConflicts(existing, incoming);
    },
  };
});

const { Store } = await import('../helpers/ported-host.mjs');
const { getMemoryStore } = await import('../../src/memory/store/index.mjs');
const { buildPack } = await import('../../src/gmp/exporter.mjs');
const { importPack } = await import('../../src/gmp/importer.mjs');
const { processCaptureDecisions } = await import('../../src/memory/inbox.service.mjs');

const store = Store();
const memory = getMemoryStore();

const users = [];
function newUser() {
  const u = store.createUser({ email: `gmp-pref-${Math.random().toString(36).slice(2, 10)}@example.com` });
  users.push(u);
  return u;
}
afterAll(async () => { for (const u of users) await store.wipeUser(u.id); });

/** 画像上那一份（走既有的 getProfile，断言落在设计说的位置）。 */
const onProfile = (u) => memory.getProfile(u.id).core_identity.preferences || {};

const PREFS = {
  budget_band: { value: 'lean', quote: '能省就省', source_record_id: 'rec-budget', at: '2026-09-01T08:00:00.000Z' },
  diet: { value: 'vegetarian', quote: '我吃素', source_record_id: null, at: '2026-09-02T08:00:00.000Z' },
  never: [{ value: '不住青旅', quote: '再也不住青旅了', source_record_id: null, at: '2026-09-03T08:00:00.000Z' }],
};

const pack = async (u) => (await buildPack(u.id, { includeAdapters: false, conversations: false })).buffer;

describe('① 自己导出、导回同一账号', () => {
  it('偏好原样还在：值、原话、出处、时间一样不少', async () => {
    const u = newUser();
    memory.updateProfile(u.id, { core_identity: { name: 'Pref Roundtrip' } });
    memory.saveLifePreferences(u.id, PREFS);

    const res = await importPack(u.id, await pack(u));
    expect(res.ok).toBe(true);
    // 这条路径确实整份替换了画像 —— 否则这个用例测不到那个洞
    expect(res.identity_changed).toBe(true);

    expect(memory.getLifePreferences(u.id)).toEqual(PREFS);
    expect(onProfile(u)).toMatchObject(PREFS);
    // 包里带着同样的偏好：与现值相同，一条都不问
    expect(res.preferences_suggested).toBe(0);
  });

  it('空画像的包也一样（identity.json 恒有 version，照样走整份替换）', async () => {
    const u = newUser();
    const pace = { value: 'relaxed', quote: '不爱赶', source_record_id: null, at: '2026-09-04T08:00:00.000Z' };
    memory.saveLifePreferences(u.id, { pace });

    await importPack(u.id, await pack(u));
    expect(memory.getLifePreferences(u.id)).toEqual({ pace });
  });
});

describe('② 导入别人的包', () => {
  it('本账号收下过的偏好不被冲掉', async () => {
    const source = newUser();
    memory.updateProfile(source.id, { core_identity: { name: 'Pack Source' } });
    memory.saveLifePreferences(source.id, {
      budget_band: { value: 'comfort', quote: '住得好一点', source_record_id: null, at: '2026-09-05T08:00:00.000Z' },
    });

    const target = newUser();
    memory.saveLifePreferences(target.id, PREFS);

    const res = await importPack(target.id, await pack(source));
    expect(res.identity_changed).toBe(true);
    // 包里的画像确实落了进来……
    expect(memory.getProfile(target.id).core_identity.name).toBe('Pack Source');
    // ……而偏好还是本账号自己那份（包里那份只进待确认，见 ⑤）
    expect(memory.getLifePreferences(target.id)).toEqual(PREFS);
  });
});

describe('③ 只保生活偏好', () => {
  it('旧的两个自由文本字段照旧由包决定（包里没有 → 落 null），这次不动它们', async () => {
    const u = newUser();
    memory.updateProfile(u.id, { core_identity: { preferences: { communication_style: '简洁直接', motivation_type: '成就' } } });
    memory.saveLifePreferences(u.id, PREFS);

    await importPack(u.id, await pack(u));
    expect(onProfile(u)).toEqual({ communication_style: null, motivation_type: null, ...PREFS });
  });
});

describe('④ 导入途中刚收下的一条', () => {
  it('读快照之后、整份替换之前收下的偏好不丢', async () => {
    const source = newUser();
    memory.updateProfile(source.id, { core_identity: { name: 'Pack Source' } });
    const buffer = await pack(source);

    const u = newUser();
    memory.saveLifePreferences(u.id, { diet: PREFS.diet });
    const pace = { value: 'relaxed', quote: '不爱赶', source_record_id: null, at: '2026-09-06T08:00:00.000Z' };
    let landedBeforeReplace = null;
    hook.onSnapshot = (snapshot) => {
      hook.onSnapshot = null;
      expect(snapshot.core_identity.preferences.pace).toBeUndefined();   // 快照里还没有它
      queueMicrotask(() => {
        memory.saveLifePreferences(u.id, { ...memory.getLifePreferences(u.id), pace });
        // 钩子确实落在空档里（画像还没被包替换），否则这个用例什么也没测到
        landedBeforeReplace = memory.getProfile(u.id).core_identity.name !== 'Pack Source';
      });
    };

    await importPack(u.id, buffer);
    expect(landedBeforeReplace).toBe(true);
    expect(memory.getProfile(u.id).core_identity.name).toBe('Pack Source');
    expect(memory.getLifePreferences(u.id)).toEqual({ diet: PREFS.diet, pace });
  });
});

describe('⑤ 包里带的偏好：只进待确认，收下才写进画像', () => {
  const pendingPrefs = (u) => store.listCaptures(u.id, { status: 'pending', kind: 'preference_suggest', limit: 100 });
  const keyValues = (caps) => caps.map(c => [c.payload.pref_key, c.payload.pref_value]).sort();

  /** 改一份导出包的 identity.json —— 手写的包就是这么来的。 */
  async function withIdentity(buffer, mutate) {
    const zip = await JSZip.loadAsync(buffer);
    const identity = JSON.parse(await zip.file('identity.json').async('string'));
    mutate(identity);
    zip.file('identity.json', JSON.stringify(identity));
    return zip.generateAsync({ type: 'nodebuffer' });
  }

  const PACE = { value: 'packed', quote: '一天跑五个点', source_record_id: null, at: '2026-09-05T09:00:00.000Z' };
  let buffer, target;
  beforeAll(async () => {
    const source = newUser();
    memory.saveLifePreferences(source.id, {
      budget_band: { value: 'comfort', quote: '住得好一点', source_record_id: 'rec-src', at: '2026-09-05T08:00:00.000Z' },
      diet: PREFS.diet,
      pace: PACE,
      never: [PREFS.never[0], { value: '不坐红眼航班', quote: '红眼航班太折腾', source_record_id: null, at: '2026-09-05T10:00:00.000Z' }],
    });
    buffer = await pack(source);
    target = newUser();
    memory.saveLifePreferences(target.id, PREFS);
  });

  it('dryRun 只回条数，一条都不建', async () => {
    const res = await importPack(target.id, buffer, { dryRun: true });
    expect(res.preferences_suggested).toBe(3);
    expect(pendingPrefs(target)).toEqual([]);
  });

  it('与本账号不同的几条变成待确认；相同的不问；画像一个字不动', async () => {
    const res = await importPack(target.id, buffer);
    expect(res.preferences_suggested).toBe(3);
    expect(memory.getLifePreferences(target.id)).toEqual(PREFS);

    const caps = pendingPrefs(target);
    // diet 与底线「不住青旅」本账号已有 → 不问
    expect(keyValues(caps)).toEqual([['budget_band', 'comfort'], ['never', '不坐红眼航班'], ['pace', 'packed']]);
    for (const c of caps) {
      expect(c.source).toBe('gmp_import');
      expect(c.payload.source_record_id).toBeNull();   // 那条记录在本账号不存在
    }
    expect(caps.find(c => c.payload.pref_key === 'pace').payload.quote).toBe(PACE.quote);
  });

  it('同一个包再导一次，不重复堆', async () => {
    const res = await importPack(target.id, buffer);
    expect(res.preferences_suggested).toBe(0);
    expect(pendingPrefs(target)).toHaveLength(3);
  });

  it('收下之后才写进画像（走既有的收件箱链路）', async () => {
    const pace = pendingPrefs(target).find(c => c.payload.pref_key === 'pace');
    expect((await processCaptureDecisions(target, [{ id: pace.id, decision: 'approve' }])).failed).toEqual([]);
    expect(memory.getLifePreferences(target.id)).toEqual({
      ...PREFS,
      pace: { value: 'packed', quote: PACE.quote, source_record_id: null, at: expect.any(String) },
    });
  });

  it('手写的包：认不出的不认，认得出的也只是待确认', async () => {
    const forged = await withIdentity(buffer, (identity) => {
      identity.extra = {
        life_preferences: {
          budget_band: { value: 'cheap', quote: '词表里没有这个值' },
          diet: { value: 'vegan', quote: '纯素', source_record_id: 'rec-forged' },
          vibe: { value: 'chill' },
          never: 'not-a-list',
        },
      };
    });
    const u = newUser();
    const res = await importPack(u.id, forged);
    expect(res.preferences_suggested).toBe(1);
    expect(memory.getLifePreferences(u.id)).toEqual({});
    expect(pendingPrefs(u).map(c => c.payload)).toEqual([
      expect.objectContaining({ pref_key: 'diet', pref_value: 'vegan', quote: '纯素', source_record_id: null }),
    ]);
  });
});
