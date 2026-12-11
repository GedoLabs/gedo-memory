// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 信任面 V2：遗忘指纹 / 纠正取代 / 未确认转正 / 无痕对话。
 *
 * 四件事各自守的那条线：
 *   遗忘  —— 删掉的东西不会被后台再抽回来，但用户**亲手**再记一遍必须写得进去
 *            （否则就成了一个说不清为什么写不进去的 bug）；
 *   取代  —— 相似但**数字/日期不同**的一律不判取代：「跑了 5 公里」与「跑了 10 公里」
 *            是两次跑步，吃掉前者是丢数据；
 *   转正  —— provisional 转正不重新物化（会写出第二条一模一样的记忆），
 *            驳回要把已落库那条撤掉（否则 AI 还在用一条用户刚说不要的记忆）；
 *   无痕  —— 一轮下来 episodes / 工作记忆 / 候选三者零变化，且记忆类工具整组不进工具表。
 *
 * Run: npx vitest run test/ported/memory-trust-v2.test.mjs
 *
 * Store 换成 ../helpers/ported-host.mjs。「无痕对话」第一条（记忆类工具整组不进工具表，getAvailableTools）是工具清单，归 chat，不搬；
 * 同段的 buildMemoryContext 零读取照搬。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { addEpisode, listEpisodes, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { captureMemory } from '../../src/memory/capture.mjs';
import { forget, isForgotten, unforget, forgottenStats } from '../../src/memory/forgotten.mjs';
import { looksSuperseded, findSupersedeTargets, applySupersede } from '../../src/memory/supersede.mjs';
import { Store } from '../helpers/ported-host.mjs';

const store = Store();
const users = [];
const U = (s) => { const id = `v2-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`; users.push(id); return id; };
afterAll(() => { for (const u of users) { try { wipeUserMemory(u); } catch { /* best effort */ } } });

describe('遗忘指纹（§2.3）', () => {
  it('只存哈希不存正文——删掉的东西不能换个地方留着', () => {
    const uid = U('fp-privacy');
    forget(uid, { type: 'important_info', contentRaw: '一段绝不该被留下的正文' });
    const fs = require('node:fs');
    const path = require('node:path');
    const { dataPath } = require('../../src/lib/data-dir.mjs');
    const raw = fs.readFileSync(path.join(dataPath('memories'), uid, 'forgotten.json'), 'utf8');
    expect(raw).not.toContain('绝不该被留下');
    expect(JSON.parse(raw).items[0].fp).toMatch(/^[0-9a-f]{8}$/);
  });

  it('命中即计数（诊断面板要能回答「它替你挡了多少次」）', () => {
    const uid = U('fp-hits');
    forget(uid, { type: 'important_info', contentRaw: '别再记这个' });
    expect(isForgotten(uid, { type: 'important_info', contentRaw: '别再记这个！' })).toBe(true);
    expect(isForgotten(uid, { type: 'important_info', contentRaw: '别再记这个' })).toBe(true);
    expect(forgottenStats(uid)).toMatchObject({ count: 1, hits: 2 });
  });

  it('幂等 + 可撤销', () => {
    const uid = U('fp-idem');
    expect(forget(uid, { type: 'important_info', contentRaw: 'x' })).toBe(true);
    expect(forget(uid, { type: 'important_info', contentRaw: 'x' })).toBe(false);
    expect(unforget(uid, { type: 'important_info', contentRaw: 'x' })).toBe(true);
    expect(isForgotten(uid, { type: 'important_info', contentRaw: 'x' })).toBe(false);
  });

  it('自动路径被挡；用户亲手再记一遍写得进去', () => {
    const uid = U('fp-gate');
    forget(uid, { type: 'important_info', contentRaw: '我讨厌香菜' });

    const auto = captureMemory({
      store, userId: uid, type: 'important_info', contentRaw: '我讨厌香菜',
      tags: [], source: 'auto_extract', writeOrigin: 'chat_auto', embed: false,
    });
    expect(auto.dropped).toBe('forgotten');
    expect(auto.item).toBeNull();

    const manual = captureMemory({
      store, userId: uid, type: 'important_info', contentRaw: '我讨厌香菜',
      tags: [], source: 'text', writeOrigin: 'manual', embed: false,
    });
    expect(manual.dropped).toBeUndefined();
    expect(manual.episode?.id).toBeTruthy();
  });

  it('会话级复盘直落（review_auto）同样被挡——它和单轮直落一样没经过用户确认', () => {
    // 这条路登记了权威（trust.mjs）却漏在遗忘闸外：用户说过「别再记」的内容，
    // 复盘直落时会原样记回来。调用点一直按「已被挡住」处理返回值，所以没人看出来。
    const uid = U('fp-review');
    forget(uid, { type: 'decision', contentRaw: '决定不换城市，把钱留给孩子的学费' });

    const r = captureMemory({
      store, userId: uid, type: 'decision', contentRaw: '决定不换城市，把钱留给孩子的学费',
      tags: [], source: 'review', writeOrigin: 'review_auto', embed: false,
    });
    expect(r).toEqual({ item: null, episode: null, dropped: 'forgotten' });

    // 没有落库：两轨都是空的（只断言返回值的话，先写后报也能过）
    expect(listEpisodes(uid, { limit: 50, includeExcluded: true, includeSuperseded: true })).toEqual([]);
    expect(store.searchMemory(uid, '不换城市')).toEqual([]);
    expect(forgottenStats(uid)).toMatchObject({ count: 1, hits: 1 });
  });
});

describe('纠正取代（§4.3）', () => {
  it('相似但数字不同 → 不判取代（跑 5 公里 vs 跑 10 公里是两次跑步）', () => {
    expect(looksSuperseded('今天跑了 5 公里', '今天跑了 10 公里')).toBe(false);
    expect(looksSuperseded('体检报告是 2024-03-01 出的', '体检报告是 2025-03-01 出的')).toBe(false);
  });

  it('措辞相近且无数字冲突 → 判取代', () => {
    expect(looksSuperseded('我住在北京朝阳区', '我住在北京海淀区')).toBe(true);
  });

  it('findSupersedeTargets 排除已退场的条目，且限量', () => {
    const uid = U('sup-find');
    const old = addEpisode(uid, {
      type: 'important_info', contentRaw: '我在北京的美团工作', tags: [],
      source: 'text', writeOrigin: 'manual', dimensions: ['career'],
    });
    addEpisode(uid, {
      type: 'important_info', contentRaw: '完全无关的一条：昨天买了咖啡豆', tags: [],
      source: 'text', writeOrigin: 'manual', dimensions: ['career'],
    });
    const targets = findSupersedeTargets(uid, { content: '我在上海的美团工作', dimensions: ['career'] });
    expect(targets.map(t => t.id)).toContain(old.id);
    expect(targets.length).toBeLessThanOrEqual(3);
  });

  it('取代不是删除：旧条留在库里、标 superseded + expired_at，但退出检索', () => {
    const uid = U('sup-apply');
    const old = addEpisode(uid, {
      type: 'important_info', contentRaw: '我住在北京', tags: [], source: 'text', writeOrigin: 'manual',
    });
    const fresh = addEpisode(uid, {
      type: 'important_info', contentRaw: '我住在上海', tags: [], source: 'text', writeOrigin: 'manual',
    });
    expect(applySupersede(uid, { newEpisodeId: fresh.id, targetIds: [old.id] })).toBe(1);

    // AI 检索面：看不到旧的
    const forAI = listEpisodes(uid, { limit: 50 });
    expect(forAI.map(e => e.id)).not.toContain(old.id);
    expect(forAI.map(e => e.id)).toContain(fresh.id);

    // 用户浏览面：看得到，且能读出取代关系（「你曾经说过住北京」）
    const forUser = listEpisodes(uid, { limit: 50, includeExcluded: true, includeSuperseded: true });
    const gone = forUser.find(e => e.id === old.id);
    expect(gone).toBeTruthy();
    expect(gone.status).toBe('superseded');
    expect(gone.superseded_by).toBe(fresh.id);
    expect(gone.expired_at).toBeTruthy();
    expect(forUser.find(e => e.id === fresh.id).supersedes).toContain(old.id);
  });

  it('不会取代自己', () => {
    const uid = U('sup-self');
    const ep = addEpisode(uid, { type: 'important_info', contentRaw: 'x', tags: [], source: 'text', writeOrigin: 'manual' });
    expect(applySupersede(uid, { newEpisodeId: ep.id, targetIds: [ep.id] })).toBe(0);
  });
});

describe('无痕对话（§4.7）', () => {
  it('buildMemoryContext 在无痕模式下零读取', async () => {
    const { buildMemoryContext } = await import('../../src/memory/context-builder.mjs');
    const uid = U('temp-ctx');
    addEpisode(uid, { type: 'important_info', contentRaw: '复盘：我叫张三', tags: [], source: 'text', writeOrigin: 'manual' });
    const on = await buildMemoryContext(uid, { query: '复盘', maxEpisodes: 5 });
    const off = await buildMemoryContext(uid, { query: '复盘', maxEpisodes: 5, memoryMode: 'temporary' });
    expect(on.contextText.length).toBeGreaterThan(0);
    expect(off.contextText).toBe('');
    expect(off.layers).toEqual({});
  });
});

describe('未确认（provisional）转正 / 驳回（§4.4）', () => {
  it('转正不重新物化——库里仍只有一条', async () => {
    const { decideInboxBatch } = await import('../../src/memory/inbox.service.mjs');
    const uid = U('prov-ok');
    const user = { id: uid };
    const { episode } = captureMemory({
      store, userId: uid, type: 'important_info', contentRaw: '导入进来的未确认说法',
      tags: [], source: 'import', writeOrigin: 'provisional', status: 'provisional', embed: false,
    });
    const cap = store.createCapture(uid, {
      kind: 'memory', status: 'provisional',
      payload: { type: 'important_info', content: '导入进来的未确认说法' },
      episode_id: episode.id, source: 'import', source_id: 'src_x',
    });

    const before = listEpisodes(uid, { limit: 50, includeExcluded: true }).length;
    const r = await decideInboxBatch(user, [{ id: cap.id, decision: 'approve' }]);
    expect(r.confirmed).toContain(cap.id);
    const after = listEpisodes(uid, { limit: 50, includeExcluded: true });
    expect(after.length).toBe(before);                       // 没有写出第二条
    expect(after.find(e => e.id === episode.id).authority).toBe('user_confirmed');
    expect(after.find(e => e.id === episode.id).status).toBe('active');
  });

  it('驳回把已落库那条撤掉——AI 不该还在用一条用户刚说不要的记忆', async () => {
    const { decideInboxBatch } = await import('../../src/memory/inbox.service.mjs');
    const uid = U('prov-no');
    const user = { id: uid };
    const { item, episode } = captureMemory({
      store, userId: uid, type: 'important_info', contentRaw: '一条会被驳回的说法',
      tags: [], source: 'import', writeOrigin: 'provisional', status: 'provisional', embed: false,
    });
    const cap = store.createCapture(uid, {
      kind: 'memory', status: 'provisional',
      payload: { type: 'important_info', content: '一条会被驳回的说法' },
      episode_id: episode.id, memory_item_id: item.id, source: 'import',
    });
    await decideInboxBatch(user, [{ id: cap.id, decision: 'reject' }]);
    const left = listEpisodes(uid, { limit: 50, includeExcluded: true, includeSuperseded: true });
    expect(left.map(e => e.id)).not.toContain(episode.id);
  });
});
