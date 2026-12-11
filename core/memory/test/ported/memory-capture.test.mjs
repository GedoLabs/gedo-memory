// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { dataPath } from '../../src/lib/data-dir.mjs';
import { captureMemory, deleteCapturedEpisode } from '../../src/memory/capture.mjs';
import { getMemoryStore } from '../../src/memory/store/index.mjs';

const store = Store();
const mem = getMemoryStore();
let userId;
beforeAll(() => { userId = store.createUser({ email: `capture-${Date.now()}@test.local` }).id; });
afterAll(async () => { if (userId) await store.wipeUser(userId); });

describe('memory/capture —— 记忆双写单入口（v2 B5 / 9.1 D4）', () => {
  it('一次调用两侧都落，且 id 互链', () => {
    const { item, episode } = captureMemory({
      store, userId, type: 'important_info', contentRaw: '我下周一开始新工作', tags: ['career'],
      source: 'chat', embed: false,
    });
    expect(item.id).toBeTruthy();
    expect(episode.id).toBeTruthy();
    expect(episode.legacy_item_id).toBe(item.id);
    expect(item.content_struct.episode_id).toBe(episode.id);
    expect(store.searchMemory(userId, '新工作').some((m) => m.id === item.id)).toBe(true);
    expect(mem.listEpisodes(userId, { limit: 50 }).some((e) => e.id === episode.id)).toBe(true);
  });

  it('两侧 source 口径可以不同（inbox：item 记 auto_extract，episode 记 import）', () => {
    const { item, episode } = captureMemory({
      store, userId, type: 'important_info', contentRaw: '来源中心导入的一条', source: 'import',
      itemSource: 'auto_extract', sourceId: 'src_1', embed: false,
    });
    expect(item.source).toBe('auto_extract');
    expect(episode.source).toBe('import');
    expect(episode.source_id).toBe('src_1');
  });

  it('非 strict：episode 写失败只记日志、item 保留；strict：撤掉刚落的 item 再向上抛', () => {
    const errors = [];
    const { item, episode } = captureMemory({
      store, userId, type: 'not_a_type', contentRaw: 'x', source: 'chat', embed: false,
      onEpisodeError: (e) => errors.push(e.message),
    });
    expect(item.id).toBeTruthy();
    expect(episode).toBeNull();
    expect(errors.length).toBe(1);
    expect(() => captureMemory({ store, userId, type: 'not_a_type', contentRaw: 'strict 撤回测试', source: 'chat', embed: false, strict: true }))
      .toThrow(/Invalid episode type/);
    // 要么两边都落、要么都不落（12-08 回归 F15）：不留只在旧层里、记忆列表看不到的孤儿
    expect(store.searchMemory(userId, 'strict 撤回测试')).toEqual([]);
  });

  it('删 episode 级联删互链的旧层 item；历史（无互链）episode 行为不变', () => {
    const { item, episode } = captureMemory({ store, userId, type: 'key_event', contentRaw: '级联删除测试', source: 'text', embed: false });
    const r = deleteCapturedEpisode({ store, userId, episodeId: episode.id });
    // 契约在信任面 V2 多了一个 `episode`（被删掉的那条本体）：删除是硬删，
    // 删完就读不到了，而「以后也别再记这个」要拿它的类型与正文算指纹。
    expect(r).toMatchObject({ removed: true, itemRemoved: true });
    expect(r.episode?.content_raw).toBe('级联删除测试');
    expect(store.searchMemory(userId, '级联删除测试').some((m) => m.id === item.id)).toBe(false);
    const legacy = mem.addEpisode(userId, { type: 'key_event', contentRaw: '无互链的历史行', tags: [], source: 'text' });
    expect(legacy.legacy_item_id).toBeUndefined();
    expect(deleteCapturedEpisode({ store, userId, episodeId: legacy.id })).toMatchObject({ removed: true, itemRemoved: false });
    expect(deleteCapturedEpisode({ store, userId, episodeId: 'nope' })).toEqual({ removed: false, itemRemoved: false, episode: null });
  });
});

// 09-20 本机排查出的那一行：模型调 `capture_memory` 时把 tags 交成了一整串字符串
// （schema 写的是 array，工具入参不被强制校验），旧写入路径原样落库。之后每个对它调
// `.some` / `.map` 的读者各崩各的 —— web 记忆流整页白屏、searchMemory、关键词检索。
describe('tags 形状：写入口钳制 + 读出口自愈', () => {
  const DIRTY = 'partnership, River Labs, Alex, memory interoperability, Q3';
  const CLEAN = ['partnership', 'River Labs', 'Alex', 'memory interoperability', 'Q3'];

  it('写入口：字符串 tags 两侧都落成数组（拆开，不丢）', () => {
    const { item, episode } = captureMemory({
      store, userId, type: 'key_event', contentRaw: '与 River Labs 签了合作', tags: DIRTY,
      source: 'chat', writeOrigin: 'chat_tool', embed: false,
    });
    expect(item.tags).toEqual(CLEAN);
    expect(episode.tags).toEqual(CLEAN);
  });

  it('旧非流式聊天入口直接调 createMemoryItem：同样钳', () => {
    const item = store.createMemoryItem(userId, { type: 'important_info', content_raw: '直写旧层', tags: 'a，b' });
    expect(item.tags).toEqual(['a', 'b']);
  });

  it('读出口：落盘的脏行经 listEpisodes / 关键词检索读出来是数组，不崩', () => {
    // 先正常写一条，拿到当月文件；再绕过写入口直接追加一行脏数据 —— 存量脏行就是这个形状。
    mem.addEpisode(userId, { type: 'key_event', contentRaw: '占位', tags: [], source: 'text' });
    const epDir = dataPath('memories', userId, 'episodes');
    const file = path.join(epDir, fs.readdirSync(epDir).filter((f) => f.endsWith('.jsonl')).sort().pop());
    const dirty = {
      id: 'dirty-tags-row', user_id: userId, type: 'key_event', content_raw: '存量脏行', content_struct: {},
      tags: DIRTY, source: 'chat', created_at: new Date().toISOString(),
    };
    fs.appendFileSync(file, JSON.stringify(dirty) + '\n', 'utf8');

    const got = mem.listEpisodes(userId, { limit: 100, includeExcluded: true }).find((e) => e.id === 'dirty-tags-row');
    expect(got.tags).toEqual(CLEAN);
    // 查询词不命中正文时才会走到 tags 那一支 —— 旧代码在这里对字符串调 .map 直接抛。
    expect(() => mem.searchEpisodes(userId, 'interoperability', { limit: 10 })).not.toThrow();
  });

  it('PATCH 一条脏行：回包与落盘都顺手修好（回包不经 listEpisodes 的自愈）', () => {
    const patched = mem.setEpisodeFlag(userId, 'dirty-tags-row', { ai_excluded: true });
    expect(patched.tags).toEqual(CLEAN);
    const epDir = dataPath('memories', userId, 'episodes');
    const raw = fs.readdirSync(epDir).filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => fs.readFileSync(path.join(epDir, f), 'utf8').split('\n').filter(Boolean))
      .map((l) => JSON.parse(l)).find((e) => e.id === 'dirty-tags-row');
    expect(raw.tags).toEqual(CLEAN);
  });

  it('旧层存量脏行：searchMemory 不崩', () => {
    const item = store.createMemoryItem(userId, { type: 'important_info', content_raw: '旧层存量', tags: [] });
    store.updateMemoryItem(userId, item.id, { tags: DIRTY });   // Object.assign 原样写入 = 种一条脏行
    // 查询词不命中正文 → 短路不成立 → 走到 tags.some；旧代码在这里抛 TypeError。
    expect(() => store.searchMemory(userId, 'river')).not.toThrow();
    // 拆开之后标签照常可搜（旧层这一路不对标签做小写化，所以拿本来就是小写的那枚来验）。
    expect(store.searchMemory(userId, 'partnership').some((m) => m.id === item.id)).toBe(true);
  });

  it('旧层存量脏行：getTreeSnapshot 的 roots.tags 是数组，skills 也认得出来', () => {
    // 这条路是 /v1/tree/snapshot 在 LLM 树跑挂时的 rules 兜底。它原先把 m.tags
    // 原样直通，且 skills 那段对字符串会**逐字符**迭代 —— 不崩，但每个字去试
    // startsWith('skill:')，于是一条本该被认出来的技能标签就这么丢了。
    const item = store.createMemoryItem(userId, { type: 'important_info', content_raw: '树兜底', tags: [] });
    store.updateMemoryItem(userId, item.id, { tags: 'skill:谈判, 工作' });

    const snap = store.getTreeSnapshot(userId);
    const root = snap.roots.find((r) => r.id === item.id);
    expect(Array.isArray(root.tags)).toBe(true);
    expect(root.tags).toEqual(['skill:谈判', '工作']);
    expect(snap.skills.some((s) => s.label === '谈判')).toBe(true);
  });
});
