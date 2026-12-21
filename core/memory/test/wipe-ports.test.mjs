// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 阶段 B 第 2 批：记忆的 wipe（manifest.wipe）与交给 account 的端口（manifest.providePorts），真引擎 + 测试宿主。
 *   wipe   删掉这个人的记忆目录（连同变更流水、资料槽位）与旧知识库目录，别人的不动；重跑不抛；某一步失败记进 failed、不抛
 *   ports  usageCounts.memoryItems 数的是含被排除的条数；activitySources 三路给的就是引擎那三个读口的原样
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import manifest from '../manifest.mjs';
import { createWipe } from '../wipe.mjs';
import { createPorts, ACCOUNT_USAGE_METHODS, ACCOUNT_ACTIVITY_METHODS } from '../ports.mjs';
import { createApi } from '../api.mjs';
import { getMemoryStore } from '../src/memory/store/index.mjs';
import { dataPath } from '../src/lib/data-dir.mjs';
import { listChanges } from '../src/memory/change-log.mjs';
import { readSlotFills } from '../src/memory/slot-fills.mjs';
import { listNoteEventMeta } from '../src/memory/knowledge-store.mjs';

let t;
beforeAll(async () => { t = await createRealTestHost(); createApi(t.host); });
afterAll(() => { unbindHost(); t?.cleanup(); });

const seed = (userId, n = 2) => {
  const ms = getMemoryStore();
  const ids = [];
  for (let i = 0; i < n; i += 1) ids.push(ms.addEpisode(userId, { type: 'key_event', contentRaw: `第 ${i + 1} 条：周末去爬山` }).id);
  return ids;
};

describe('manifest', () => {
  it('有 wipe 与 providePorts 两个装载器，各自导出工厂', async () => {
    expect(typeof (await manifest.wipe()).createWipe).toBe('function');
    expect(typeof (await manifest.providePorts()).createPorts).toBe('function');
  });
});

describe('wipe', () => {
  it('删掉这个人的记忆目录，别人的不动；重跑不抛', async () => {
    const wipe = createWipe(t.host);
    seed('wp-a'); seed('wp-b', 1);
    expect(fs.existsSync(dataPath('memories', 'wp-a'))).toBe(true);
    expect(await wipe('wp-a')).toEqual({ failed: [] });
    expect(fs.existsSync(dataPath('memories', 'wp-a'))).toBe(false);
    expect(getMemoryStore().countEpisodes('wp-b', { includeExcluded: true })).toBe(1);
    expect(await wipe('wp-a')).toEqual({ failed: [] });
    expect(await wipe('')).toEqual({ failed: [] });
  });

  it('旧知识库目录的残留一起清', async () => {
    const dir = dataPath('knowledge-base', 'wp-kb');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'old.json'), '{}');
    expect(await createWipe(t.host)('wp-kb')).toEqual({ failed: [] });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('某一步失败：记进 failed、不抛，后面的步骤照做', async () => {
    const ms = getMemoryStore();
    const orig = ms.wipeUserMemory;
    const kb = dataPath('knowledge-base', 'wp-fail');
    fs.mkdirSync(kb, { recursive: true });
    try {
      ms.wipeUserMemory = () => { throw new Error('disk says no'); };
      expect(await createWipe(t.host)('wp-fail')).toEqual({ failed: ['dir'] });
      ms.wipeUserMemory = () => Promise.reject(new Error('pg says no'));
      expect(await createWipe(t.host)('wp-fail')).toEqual({ failed: ['vectors'] });
    } finally { ms.wipeUserMemory = orig; }
    expect(fs.existsSync(kb)).toBe(false);
  });

  it('要宿主', () => { expect(() => createWipe()).toThrow(/host is required/); });
});

describe('交给 account 的端口', () => {
  it('形状：只给 account；usageCounts 一个方法、activitySources 三个、dataExport 一个（12-13 代为导出）', () => {
    const p = createPorts(t.host);
    expect(Object.keys(p)).toEqual(['account']);
    expect(Object.keys(p.account).sort()).toEqual(['activitySources', 'dataExport', 'usageCounts']);
    expect(Object.keys(p.account.dataExport)).toEqual(['build']);
    expect(Object.keys(p.account.usageCounts)).toEqual([...ACCOUNT_USAGE_METHODS]);
    expect(Object.keys(p.account.activitySources)).toEqual([...ACCOUNT_ACTIVITY_METHODS]);
    expect(() => createPorts()).toThrow(/host is required/);
  });

  it('dataExport.build 就是本人导出那一个 buildPack：同一个人、同一组参数，包里的统计一样', async () => {
    seed('wp-export', 2);
    const { buildPack } = await import('../src/gmp/exporter.mjs');
    const viaPort = await createPorts(t.host).account.dataExport.build('wp-export', { conversations: false, tz: 'UTC' });
    const direct = await buildPack('wp-export', { conversations: false, tz: 'UTC' });
    expect(viaPort.manifest.stats).toEqual(direct.manifest.stats);
    expect(viaPort.filename).toBe(direct.filename);
    expect(Buffer.isBuffer(viaPort.buffer) && viaPort.buffer.length > 0).toBe(true);
  });

  it('memoryItems 数含被排除的；没有记忆的人是 0', () => {
    const { usageCounts } = createPorts(t.host).account;
    const [first] = seed('wp-count', 3);
    getMemoryStore().setEpisodeFlag('wp-count', first, { ai_excluded: true });
    expect(usageCounts.memoryItems('wp-count')).toBe(3);
    expect(usageCounts.memoryItems('wp-nobody')).toBe(0);
  });

  it('三路投影就是引擎那三个读口的原样（变更流水不截断、槽位是对象不是数组）', () => {
    const { activitySources } = createPorts(t.host).account;
    seed('wp-act', 2);
    expect(activitySources.memChanges('wp-act')).toEqual(listChanges('wp-act', { limit: Number.MAX_SAFE_INTEGER }));
    expect(Array.isArray(activitySources.memChanges('wp-act'))).toBe(true);
    expect(activitySources.noteEvents('wp-act')).toEqual(listNoteEventMeta('wp-act'));
    expect(activitySources.slots('wp-act')).toEqual(readSlotFills('wp-act'));
    expect(Array.isArray(activitySources.slots('wp-act'))).toBe(false);
  });
});
