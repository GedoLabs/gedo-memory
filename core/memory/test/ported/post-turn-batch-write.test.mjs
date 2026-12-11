// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 回合后写入的写放大：
 *   ① 抽取出的几条走完路由，store 只落一次盘（withStoreBatch）——直落路与分级存储的 provisional 路都算；
 *   ② 这一轮新落的碎片按回合嵌一次：provider.embedBatch 一次、向量一次批量保存，不再逐条 embed + 整文件重写；
 *   ③ 路由中途抛错：抛错前写下的照样落盘（不整批回滚——碎片文件已经写了，回滚只会留下没有候选的孤儿），
 *      后面的不再处理，与批写前一致；
 *   ④ 批末落盘失败（JSON 后端写不进盘）：这一轮的候选一条不报——它们没存下。
 *
 * Run: npx vitest run test/ported/post-turn-batch-write.test.mjs
 *
 * ../helpers/ported-host.mjs（建账号落在假端口种子上）；itemsOf 改成本地小工具——旧 store.listRecentMemories 引擎不调、
 * 适配器没有，按旧口径（user_id + 近 1 天）直接读切片的 memoryItems；④ 的落盘失败从 fs.renameSync(store.json) 改成
 * 内核 store.tx 抛错（store.json 归内核，记忆不写它），isPg 随之去掉。① 两条的落盘次数从旧 metrics 计数器改读内核句柄的
 * stats().writes（11-16 打开；「批内攒了几次写」那一句旧引擎内部计量没有对应，去掉）。
 */
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({ replies: [], embedSingle: [], embedBatch: [] }));

vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    isAvailable: () => true,
    getChatProvider: () => ({ describe: () => ({ model: 'test-model' }) }),
    runTask: async (taskId) => {
      if (taskId === 'memory.extract') return { json: h.replies.shift() ?? { should_extract: false, extractions: [] } };
      if (taskId === 'memory.records.extract') return { json: { records: [] } };
      return { json: { should_extract: false, extractions: [] } };
    },
  }),
}));

// 假的嵌入后端：模型名沿用真配置（isActiveEmbeddingModel 拿它比），向量随便给，只记调用。
vi.mock('../../src/memory/embedding-providers.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  const real = actual.getEmbeddingProvider();
  const vec = (t) => Array.from({ length: 8 }, (_, i) => (String(t).charCodeAt(i % String(t).length) % 7) + 1);
  const fake = {
    id: `fake/${real.model}`, provider: 'fake', model: real.model, dim: 8,
    isAvailable: () => true,
    embed: async (t) => { h.embedSingle.push(t); return vec(t); },
    embedBatch: async (ts) => { h.embedBatch.push([...ts]); return ts.map(vec); },
  };
  return { ...actual, getEmbeddingProvider: () => fake };
});

// 在路由循环的中段造一个异常：正文带 BOOM 的那条在落任何东西之前就抛
vi.mock('../../src/memory/life-event.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveExtractedLifeEvent: (raw, text, o) => {
      if (String(text).includes('BOOM')) throw new Error('boom mid-loop');
      return actual.resolveExtractedLifeEvent(raw, text, o);
    },
  };
});

const { Store, ported } = await import('../helpers/ported-host.mjs');
const { getCounter } = await import('../../src/lib/metrics.mjs');
const { _postProcessTurn } = await import('../../src/services/conversation.service.mjs');
const { getMemoryStore } = await import('../../src/memory/store/index.mjs');

const store = Store();
const memStore = getMemoryStore();
const users = [];
function freshUser() {
  const u = store.createUser({ email: `ptb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  store.updateSettings(u.id, { language: 'en', timezone: 'UTC' });
  // 图鉴集合第一次被读到时会懒迁移、落一次盘（store._ensureEntities）——与回合无关，先触发掉再计数
  store.listEntities(u.id);
  users.push(u);
  return u;
}
// 落盘次数：内核数据层句柄的 stats().writes（11-16 内核给的口，真引擎与测试台同口径：批内多写只在收口算一次）。只用前后差值
const storeWrites = () => ported.host.kernel.store.stats().writes;
const mem = (patch) => ({ kind: 'memory', type: 'important_info', confidence: 0.9, importance: 'high', tags: [], ...patch });
// 旧 store.listRecentMemories(userId, { days: 1 })（旧 store.mjs:7683）的口径，读切片自己的 memoryItems
const itemsOf = (userId) => {
  const cutoff = Date.now() - 86400000;
  return ported.host.kernel.store.col('memoryItems').all((m) => m.user_id === userId && new Date(m.created_at || 0).getTime() >= cutoff);
};
const capturesOf = (userId) => store.listCaptures(userId, { limit: 100 });
const episodesOf = (userId) => memStore.listEpisodes(userId, { limit: 100, statuses: ['active', 'provisional'] });
const turn = (u, text, extra = {}) => _postProcessTurn(u, text, [], { conversationId: 'c-ptb', turnId: `t-${Math.random()}`, assistantText: 'ok', ...extra });

beforeEach(() => {
  h.replies.length = 0; h.embedSingle.length = 0; h.embedBatch.length = 0;
  vi.stubEnv('MEMORY_RAW_LAYER', 'off'); // 原文层也会嵌入，关掉免得混进 embedBatch 的计数
  vi.stubEnv('MEMORY_ORGANIZER', 'off');
  vi.stubEnv('MEMORY_TIERED_WRITE', 'off');
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
afterAll(async () => {
  for (const u of users) { await memStore.wipeUserMemory(u.id); await store.wipeUser(u.id); }
});

describe('① 一轮的路由只落一次盘', () => {
  it('直落三条：item ×3 + 候选 ×3 合成一次 store 写', async () => {
    const u = freshUser();
    const contents = ['I moved to Lisbon last spring', 'My daughter is called Ines', 'I am allergic to peanuts'];
    h.replies.push({ should_extract: true, extractions: contents.map((content) => mem({ content })) });

    const writesBefore = storeWrites();
    const candidates = await turn(u, contents.join('. '));

    // 旧断言另有「批内攒了 ≥ 6 次写」（store_write_batched_total）：那是旧引擎的内部计量，句柄不给；六样东西都落了由下面四行守着
    expect(storeWrites() - writesBefore).toBe(1);
    expect(candidates).toHaveLength(3);
    expect(itemsOf(u.id).map((i) => i.content_raw).sort()).toEqual([...contents].sort());
    expect(capturesOf(u.id).filter((c) => c.status === 'saved')).toHaveLength(3);
    expect(episodesOf(u.id)).toHaveLength(3);
  });

  it('分级存储开着：直落、未确认活跃层、冷藏层三条路一起，仍是一次 store 写', async () => {
    vi.stubEnv('MEMORY_TIERED_WRITE', 'on');
    const u = freshUser();
    h.replies.push({
      should_extract: true,
      extractions: [
        mem({ content: 'I run the Porto marathon every year', importance: 'core', confidence: 0.95, confidence_explicit: true }),
        mem({ content: 'I tend to order oat milk lattes', importance: 'normal', confidence: 0.7, confidence_explicit: true }),
        mem({ content: 'The office plant looked dry today', importance: 'low', confidence: 0.4, confidence_explicit: true }),
      ],
    });

    const writesBefore = storeWrites();
    await turn(u, 'Porto marathon, oat milk, office plant');

    expect(storeWrites() - writesBefore).toBe(1);
    expect(episodesOf(u.id)).toHaveLength(3);
    const tiers = capturesOf(u.id).map((c) => `${c.status}/${c.tier || '-'}`).sort();
    expect(tiers).toEqual(expect.arrayContaining(['provisional/cold', 'provisional/active']));
    expect(itemsOf(u.id)).toHaveLength(3);
  });
});

describe('② 嵌入按回合合批', () => {
  it('一次 embedBatch 带上这一轮全部碎片，一次批量保存，单条 embed 一次都不走', async () => {
    vi.stubEnv('MEMORY_TIERED_WRITE', 'on');
    const single = vi.spyOn(memStore, 'saveEpisodeEmbedding');
    const batch = vi.spyOn(memStore, 'saveEpisodeEmbeddingsBatch');
    const u = freshUser();
    const contents = ['I teach piano to kids on Saturdays', 'I prefer window seats on long flights', 'The bus was late this morning'];
    h.replies.push({
      should_extract: true,
      extractions: [
        mem({ content: contents[0] }),
        mem({ content: contents[1], importance: 'normal', confidence: 0.7, confidence_explicit: true }),
        mem({ content: contents[2], importance: 'low', confidence: 0.4, confidence_explicit: true }),
      ],
    });

    await turn(u, contents.join('. '));
    const ids = episodesOf(u.id).map((e) => e.id);
    expect(ids).toHaveLength(3);

    await vi.waitFor(async () => {
      const embedded = await memStore.listEmbeddedEpisodeIds(u.id);
      expect(ids.every((id) => embedded.has(id))).toBe(true);
    });
    expect(h.embedSingle).toHaveLength(0);
    expect(h.embedBatch).toHaveLength(1);
    expect([...h.embedBatch[0]].sort()).toEqual([...contents].sort());
    expect(single).not.toHaveBeenCalled();
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][1].map((e) => e.episodeId).sort()).toEqual([...ids].sort());
  });

  it('这一轮没落碎片（全是待确认）：不嵌入', async () => {
    const u = freshUser();
    h.replies.push({ should_extract: true, extractions: [mem({ content: 'I might switch jobs next year', importance: 'normal', confidence: 0.7 })] });
    await turn(u, 'I might switch jobs next year');
    await new Promise((r) => setTimeout(r, 20));
    expect(h.embedBatch).toHaveLength(0);
    expect(h.embedSingle).toHaveLength(0);
  });
});

describe('③ 路由中途抛错', () => {
  it('抛错前那条完整落盘（item、候选、碎片、向量都在），后面的不处理', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const u = freshUser();
    h.replies.push({
      should_extract: true,
      extractions: [
        mem({ content: 'I keep bees in my backyard' }),
        mem({ content: 'BOOM this one throws' }),
        mem({ content: 'I speak Basque with my grandmother' }),
      ],
    });

    const candidates = await turn(u, 'bees, boom, Basque');

    expect(candidates).toHaveLength(1);
    expect(itemsOf(u.id).map((i) => i.content_raw)).toEqual(['I keep bees in my backyard']);
    const saved = capturesOf(u.id).filter((c) => c.status === 'saved');
    expect(saved).toHaveLength(1);
    const eps = episodesOf(u.id);
    expect(eps.map((e) => e.content_raw)).toEqual(['I keep bees in my backyard']);
    expect(saved[0].episode_id).toBe(eps[0].id);
    await vi.waitFor(async () => {
      expect((await memStore.listEmbeddedEpisodeIds(u.id)).has(eps[0].id)).toBe(true);
    });
  });
});

describe('④ 批末落盘失败', () => {
  it('store.json 写不进盘：这一轮的候选一条不报', async () => { // 待修（适配器）：withStoreBatch 抛错只撤回批内新建的候选，批内 createMemoryItem 建的条目留着（假内核 tx 也不整批丢）
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const u = freshUser();
    h.replies.push({ should_extract: true, extractions: [mem({ content: 'I work night shifts at the hospital' }), mem({ content: 'I collect vintage maps' })] });

    // 批末落盘归内核：批里的写都做完、提交时抛（真内核的 tx 同步跑、落不了盘就抛）
    const st = ported.host.kernel.store;
    const realTx = st.tx;
    st.tx = (fn) => { fn(st); throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
    let candidates;
    try { candidates = await turn(u, 'night shifts, vintage maps'); } finally { st.tx = realTx; }

    expect(candidates).toEqual([]);
    expect(itemsOf(u.id)).toHaveLength(0);
    expect(capturesOf(u.id)).toHaveLength(0);
  });
});
