// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆变更流水：「这条记忆什么时候、被谁、因为什么变成现在这样」。
 *
 * 钉住：
 *  ① 创建 / 改标记 / 被新版本取代 / 删除各落一条事件，actor 说得出是谁；
 *  ② 只记事实不记正文——删除只留指纹前 8 位，流水文件里找不到被删的正文；
 *  ③ 维护性改动（存量回填 tags / source）不进流水，免得把经历淹没；
 *  ④ 经历沿改正链串起前后版本；O5 之前的老记忆补一条 create，时间线不是空的；
 *  ⑤ 注销账号连同流水一起清掉。
 *
 * Run: npx vitest run test/ported/memory-change-log.test.mjs
 *
 * ④ 第一条在建两版之间加 nextMs()（新树写得快，两版会落在同一毫秒，版本按 created_at 排就退回链序——测试台时序，不是行为差）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';

import { Store } from '../helpers/ported-host.mjs';
import { dataPath } from '../../src/lib/data-dir.mjs';
import { captureMemory, deleteCapturedEpisode } from '../../src/memory/capture.mjs';
import { setEpisodeFlag, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { listChanges, actorOfOrigin } from '../../src/memory/change-log.mjs';
import { episodeHistory } from '../../src/memory/episode-history.mjs';

const store = Store();
const users = [];
const mkUser = (tag) => {
  const u = store.createUser({ email: `chlog-${tag}-${Math.random().toString(36).slice(2, 8)}@example.com` });
  users.push(u.id);
  return u.id;
};
afterAll(async () => {
  for (const id of users) { await store.wipeUser(id); wipeUserMemory(id); }
});

const changesFile = (userId) => path.join(dataPath('memories'), userId, 'changes.jsonl');
const remember = (userId, text, writeOrigin = 'manual', extra = {}) => captureMemory({
  store, userId, type: 'important_info', contentRaw: text, source: 'text', writeOrigin, embed: false, ...extra,
}).episode;
/** 新树里写入快到同一毫秒建出两版（旧树落 store.json 慢一拍，天然错开）：版本按 created_at 排，同毫秒就退回链序。等时钟走一格再建下一版。 */
const nextMs = () => { const t = Date.now(); while (Date.now() === t) { /* 等一格 */ } };

describe('① 每种变更一条事件，说得出是谁', () => {
  it('创建：actor 由写入路径推出', () => {
    const U = mkUser('create');
    const mine = remember(U, '我在学游泳');
    const byChat = remember(U, '下周去东京出差', 'chat_tool');
    const byMcp = remember(U, '喜欢靠窗的座位', 'mcp');
    const ev = Object.fromEntries(listChanges(U).map((e) => [e.episode_id, e]));
    expect(ev[mine.id]).toMatchObject({ op: 'create', actor: 'user', origin: 'manual' });
    expect(ev[byChat.id]).toMatchObject({ op: 'create', actor: 'chat', origin: 'chat_tool' });
    expect(ev[byMcp.id]).toMatchObject({ op: 'create', actor: 'mcp', origin: 'mcp' });
    expect(actorOfOrigin('nonsense')).toBe('system');
  });

  it('改标记：只记改了哪些键与新值', () => {
    const U = mkUser('flag');
    const ep = remember(U, '血压偏高');
    setEpisodeFlag(U, ep.id, { ai_excluded: true }, { actor: 'user' });
    const flag = listChanges(U, { episodeIds: [ep.id] }).find((e) => e.op === 'flag');
    expect(flag).toMatchObject({ actor: 'user', fields: { ai_excluded: true } });
  });

  it('被新版本取代：旧版记 supersede，新版的 create 带 supersedes', () => {
    const U = mkUser('supersede');
    const old = remember(U, '我住在杭州');
    const fresh = remember(U, '我住在上海', 'manual', { supersedes: [old.id] });
    setEpisodeFlag(U, old.id, { status: 'superseded', superseded_by: fresh.id, expired_at: new Date().toISOString() }, { actor: 'user' });
    const evs = listChanges(U);
    expect(evs.find((e) => e.episode_id === fresh.id && e.op === 'create').supersedes).toEqual([old.id]);
    expect(evs.find((e) => e.episode_id === old.id && e.op === 'supersede')).toMatchObject({ actor: 'user', superseded_by: fresh.id });
  });
});

describe('② 只记事实不记正文', () => {
  it('删除只留指纹前 8 位；流水文件里没有被删的正文', () => {
    const U = mkUser('delete');
    const secretish = '我和前任分手的真实原因是这样的';
    const ep = remember(U, secretish);
    const { removed } = deleteCapturedEpisode({ store, userId: U, episodeId: ep.id });
    expect(removed).toBe(true);
    const del = listChanges(U, { episodeIds: [ep.id] }).find((e) => e.op === 'delete');
    expect(del).toMatchObject({ actor: 'user' });
    expect(del.fp).toHaveLength(8);
    expect(ep.fingerprint.startsWith(del.fp)).toBe(true);
    expect(fs.readFileSync(changesFile(U), 'utf8')).not.toContain('分手');
  });
});

describe('③ 维护性改动不进流水', () => {
  it('回填 tags / source 不写事件', () => {
    const U = mkUser('maint');
    const ep = remember(U, '周三打羽毛球');
    const before = listChanges(U).length;
    setEpisodeFlag(U, ep.id, { tags: ['运动'], source: 'chat' });
    expect(listChanges(U).length).toBe(before);
  });
});

describe('④ 经历沿改正链串起前后版本', () => {
  it('从任一版本查，都拿到整条链与按时间排好的事件', () => {
    const U = mkUser('history');
    const v1 = remember(U, '我在 A 公司做产品');
    nextMs();
    const v2 = remember(U, '我在 B 公司做产品', 'manual', { supersedes: [v1.id] });
    setEpisodeFlag(U, v1.id, { status: 'superseded', superseded_by: v2.id }, { actor: 'user' });

    for (const id of [v1.id, v2.id]) {
      const h = episodeHistory(U, id);
      expect(h.versions.map((v) => v.id)).toEqual([v1.id, v2.id]);
      expect(h.versions.find((v) => v.current).id).toBe(id);
      expect(h.events.map((e) => e.op)).toEqual(['create', 'create', 'supersede']);
    }
  });

  it('被删掉的旧版本只剩事件：链还连得上，正文不在', () => {
    const U = mkUser('history-del');
    const v1 = remember(U, '旧说法：我养了一只猫');
    const v2 = remember(U, '新说法：我养了两只猫', 'manual', { supersedes: [v1.id] });
    setEpisodeFlag(U, v1.id, { status: 'superseded', superseded_by: v2.id }, { actor: 'user' });
    deleteCapturedEpisode({ store, userId: U, episodeId: v1.id });
    const h = episodeHistory(U, v2.id);
    expect(h.versions.map((v) => v.id)).toEqual([v2.id]);
    expect(h.events.some((e) => e.episode_id === v1.id && e.op === 'delete')).toBe(true);
    expect(JSON.stringify(h)).not.toContain('一只猫');
  });

  it('O5 之前的老记忆没有流水：补一条 create，时间线不空', () => {
    const U = mkUser('legacy');
    const ep = remember(U, '老记忆');
    fs.rmSync(changesFile(U));                     // 模拟流水上线之前就存在的记忆
    const h = episodeHistory(U, ep.id);
    expect(h.events).toEqual([expect.objectContaining({ op: 'create', episode_id: ep.id, synthesized: true, actor: 'user' })]);
  });

  it('不存在的 id：null（路由回 404）', () => {
    const U = mkUser('missing');
    expect(episodeHistory(U, 'nope')).toBeNull();
  });
});

describe('⑤ 注销账号连同流水一起清掉', () => {
  it('wipeUserMemory 之后 changes.jsonl 不在了', () => {
    const U = mkUser('wipe');
    remember(U, '要被清掉的');
    expect(fs.existsSync(changesFile(U))).toBe(true);
    wipeUserMemory(U);
    expect(fs.existsSync(changesFile(U))).toBe(false);
  });
});
