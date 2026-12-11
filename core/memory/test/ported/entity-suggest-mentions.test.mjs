// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 图鉴建卡建议：提及数在全部近期碎片里数，导入收下后当场补跑（10-24 用户反馈）。
 *
 * 现场：猫咪「妹妹」在 18 条记忆里出现过，图鉴里始终没有它。建卡建议只在夜间整理里跑，
 * 次数只在这一晚那一批（≤ 30 条）里数、要 ≥ 2 才提；一次导入收下的几十条要等夜里轮到。守的几件事：
 *   ① 模型只认「谁」，次数去近期全部碎片里数：每天提一次的也能凑够数，证据碎片全带上；
 *   ② 只被提过一次的不提；已经有卡的不提；
 *   ③ 拒过的 180 天内不再提（去重闸对已裁决的只看 7 天，提及数又一直 ≥ 2）；
 *   ④ 收下：证据碎片全部挂到新卡上；撤销只删这一次建出来的卡；
 *   ⑤ 导入的候选收下之后，不等夜里就跑一次。
 *
 * Run: npx vitest run test/ported/entity-suggest-mentions.test.mjs
 *
 * Store 换成 ../helpers/ported-host.mjs（建账号、删账号落在假端口种子上）。没有不搬的块。
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';

const entitiesReply = vi.hoisted(() => ({ json: { entities: [] }, calls: [] }));
vi.mock('../../src/llm/router.mjs', async (orig) => {
  const actual = await orig();
  return {
    ...actual,
    getLLMRouter: () => ({
      isAvailable: () => true,
      getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
      getProvider: () => null,
      runTask: async (taskId, messages) => {
        if (taskId !== 'memory.entities.suggest') return { json: {} };
        entitiesReply.calls.push(messages);
        return { json: entitiesReply.json };
      },
    }),
  };
});
vi.mock('../../src/memory/embedding.mjs', () => ({
  embedText: async () => null,
  isEmbeddingAvailable: () => false,
  embedEpisode: async () => false,
}));

const { Store } = await import('../helpers/ported-host.mjs');
const { addEpisode, listEpisodes, markEpisodesConsolidated, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');
const { suggestEntities } = await import('../../src/memory/consolidation.service.mjs');
const { approveCaptureWithEdits, undoCaptureMaterialised, processCaptureDecisions } = await import('../../src/memory/inbox.service.mjs');

const store = Store();
const users = [];
const mkUser = (tag) => {
  const u = store.createUser({ email: `ent-sug-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com` });
  users.push(u.id);
  return u.id;
};
afterAll(async () => {
  for (const id of users) {
    try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ }
  }
});
beforeEach(() => {
  entitiesReply.json = { entities: [{ name: '妹妹', entity_type: 'pet' }] };
  entitiesReply.calls.length = 0;
});

const ep = (userId, text) => addEpisode(userId, { type: 'important_info', contentRaw: text, source: 'text' });
const suggestionsOf = (userId, status = 'pending') =>
  store.listCaptures(userId, { kind: 'entity_suggest', status, limit: 50 });
const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

/** 前几晚已经整理过的三条（每晚各提一次），加今晚这一批里的一条。 */
const seedDailyMentions = (userId) => {
  const old = [
    ep(userId, '猫咪妹妹今天打了第一针疫苗'),
    ep(userId, '给妹妹买了 IATA 航空箱，让她先适应'),
    ep(userId, '妹妹比较胆小，坐车会躲起来'),
  ];
  markEpisodesConsolidated(userId, old.map((e) => e.id));
  const fresh = ep(userId, '约了兽医下周给妹妹植入芯片');
  return { old, fresh };
};

describe('① 次数在近期全部碎片里数', () => {
  it('这一批里只出现一次、前几晚各一次 → 提建议，类型照模型给的，证据四条全带上', async () => {
    const u = mkUser('daily');
    const { old, fresh } = seedDailyMentions(u);
    expect(await suggestEntities(u, [fresh])).toBe(1);
    const [s] = suggestionsOf(u);
    expect(s.payload.name).toBe('妹妹');
    expect(s.payload.entity_type).toBe('pet');
    expect(s.payload.evidence_count).toBe(4);
    expect(new Set(s.payload.episode_ids)).toEqual(new Set([...old, fresh].map((e) => e.id)));
    // 模型只看这一批，且不再要它报碎片 id / 次数
    const prompt = entitiesReply.calls[0].map((m) => m.content).join('\n');
    expect(prompt).toContain('约了兽医下周给妹妹植入芯片');
    expect(prompt).not.toContain('打了第一针疫苗');
    expect(prompt).not.toContain(fresh.id);
  });

  it('再跑一次不重复提', async () => {
    const u = mkUser('rerun');
    const { fresh } = seedDailyMentions(u);
    await suggestEntities(u, [fresh]);
    expect(await suggestEntities(u, [fresh])).toBe(0);
    expect(suggestionsOf(u)).toHaveLength(1);
  });
});

describe('② 不该提的', () => {
  it('全部记忆里只提过一次 → 不提', async () => {
    const u = mkUser('once');
    const only = ep(u, '妹妹今天第一次到家');
    expect(await suggestEntities(u, [only])).toBe(0);
    expect(suggestionsOf(u)).toHaveLength(0);
  });

  it('已经有卡 → 不提', async () => {
    const u = mkUser('carded');
    store.upsertEntity(u, { entity_type: 'pet', name: '妹妹' });
    const { fresh } = seedDailyMentions(u);
    expect(await suggestEntities(u, [fresh])).toBe(0);
  });

  it('英文名按词数：Mia 不数进 Miami', async () => {
    const u = mkUser('latin');
    entitiesReply.json = { entities: [{ name: 'Mia', entity_type: 'person' }] };
    ep(u, 'Flew to Miami for the conference');
    const fresh = ep(u, 'Had lunch with Mia today');
    expect(await suggestEntities(u, [fresh])).toBe(0);
    ep(u, "Mia's birthday is next week.");
    expect(await suggestEntities(u, [fresh])).toBe(1);
    expect(suggestionsOf(u)[0].payload.evidence_count).toBe(2);
  });

  it('对 AI 隐藏的碎片不算提及', async () => {
    const u = mkUser('excluded');
    addEpisode(u, { type: 'important_info', contentRaw: '妹妹的旧病历', source: 'text', aiExcluded: true });
    const fresh = ep(u, '妹妹今天很乖');
    expect(await suggestEntities(u, [fresh])).toBe(0);
  });
});

describe('③ 拒过的不再追着问', () => {
  it('拒掉 30 天后仍不提；180 天之后才再提', async () => {
    const u = mkUser('declined');
    const { fresh } = seedDailyMentions(u);
    await suggestEntities(u, [fresh]);
    const [s] = suggestionsOf(u);
    store.updateCapture(u, s.id, { status: 'rejected', decided_at: daysAgo(30) });
    expect(await suggestEntities(u, [fresh])).toBe(0);

    store.updateCapture(u, s.id, { decided_at: daysAgo(181) });
    expect(await suggestEntities(u, [fresh])).toBe(1);
  });
});

describe('④ 收下与撤销', () => {
  it('收下 → 建一张宠物卡，证据碎片全部挂上；撤销删掉这张卡', async () => {
    const u = mkUser('accept');
    const { old, fresh } = seedDailyMentions(u);
    await suggestEntities(u, [fresh]);
    const [s] = suggestionsOf(u);
    const patch = await approveCaptureWithEdits({ id: u }, s, {});
    store.updateCapture(u, s.id, patch);

    const card = store.getEntity(u, patch.payload.entity_id);
    expect(card).toMatchObject({ name: '妹妹', entity_type: 'pet' });
    const linked = listEpisodes(u, { limit: 50 }).filter((e) => (e.entity_ids || []).includes(card.id));
    expect(new Set(linked.map((e) => e.id))).toEqual(new Set([...old, fresh].map((e) => e.id)));

    await undoCaptureMaterialised({ id: u }, store.getCapture(u, s.id));
    expect(store.getEntity(u, card.id)).toBe(null);
  });

  it('收下时同名卡已经有了 → 挂到那张卡上；撤销不删那张卡', async () => {
    const u = mkUser('accept-existing');
    const { fresh } = seedDailyMentions(u);
    await suggestEntities(u, [fresh]);
    const [s] = suggestionsOf(u);
    const mine = store.upsertEntity(u, { entity_type: 'pet', name: '妹妹', note: '我自己建的' });

    const patch = await approveCaptureWithEdits({ id: u }, s, {});
    store.updateCapture(u, s.id, patch);
    expect(patch.payload.entity_id).toBe(mine.id);

    await undoCaptureMaterialised({ id: u }, store.getCapture(u, s.id));
    expect(store.getEntity(u, mine.id)).toMatchObject({ name: '妹妹', note: '我自己建的' });
  });
});

describe('⑤ 导入收下后当场补跑', () => {
  const until = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); }
    return false;
  };

  it('收下两条导入的候选 → 不等夜里就出建卡建议；只看刚收下的这几条', async () => {
    const prev = process.env.ENTITY_SUGGEST_DEBOUNCE_MS;
    process.env.ENTITY_SUGGEST_DEBOUNCE_MS = '0';
    try {
      const u = mkUser('import');
      ep(u, '与导入无关的一条：周末去东海岸');
      const caps = ['用户的猫咪妹妹约一岁半，曾是流浪猫', '猫咪妹妹比较胆小且粘人'].map((content) => store.createCapture(u, {
        kind: 'memory', status: 'pending', source: 'import', source_id: 'src-test-import',
        confidence: 0.9, confidence_explicit: true,
        payload: { type: 'important_info', content, tags: ['import', 'gedo'] },
      }));
      // 逐条点收下：两次触发并成一次
      await processCaptureDecisions({ id: u }, [{ id: caps[0].id, decision: 'approve' }]);
      await processCaptureDecisions({ id: u }, [{ id: caps[1].id, decision: 'approve' }]);

      expect(await until(() => suggestionsOf(u).length === 1)).toBe(true);
      const [s] = suggestionsOf(u);
      expect(s.payload).toMatchObject({ name: '妹妹', entity_type: 'pet', evidence_count: 2 });
      expect(entitiesReply.calls).toHaveLength(1);
      const prompt = entitiesReply.calls[0].map((m) => m.content).join('\n');
      expect(prompt).toContain('比较胆小且粘人');
      expect(prompt).not.toContain('东海岸');
    } finally {
      if (prev === undefined) delete process.env.ENTITY_SUGGEST_DEBOUNCE_MS;
      else process.env.ENTITY_SUGGEST_DEBOUNCE_MS = prev;
    }
  });

  it('收下的是对话里的候选（没有来源）→ 不补跑，等夜里', async () => {
    const prev = process.env.ENTITY_SUGGEST_DEBOUNCE_MS;
    process.env.ENTITY_SUGGEST_DEBOUNCE_MS = '0';
    try {
      const u = mkUser('chat');
      const cap = store.createCapture(u, {
        kind: 'memory', status: 'pending', source: 'auto_extract', confidence: 0.9,
        payload: { type: 'important_info', content: '我要把猫咪妹妹一起带去新加坡' },
      });
      await processCaptureDecisions({ id: u }, [{ id: cap.id, decision: 'approve' }]);
      await new Promise((r) => setTimeout(r, 100));
      expect(entitiesReply.calls).toHaveLength(0);
    } finally {
      if (prev === undefined) delete process.env.ENTITY_SUGGEST_DEBOUNCE_MS;
      else process.env.ENTITY_SUGGEST_DEBOUNCE_MS = prev;
    }
  });
});
