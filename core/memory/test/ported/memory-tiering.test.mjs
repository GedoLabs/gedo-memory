// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 分级存储 M0（记忆模块优化方案 2026-10 §4.3 / §4.4）：字段透传与读口过滤。
 *
 * 钉这些：
 *   ① createEpisode / addEpisode / captureMemory 接受 tier / salience / importance / decay_class /
 *      confidence_explicit / cited_count，**不传就不落键**——历史行与旧调用点的输出逐字节不变；
 *   ② listEpisodes 的 tiers / statuses 两个新选项：不传 = 照旧；缺 tier 的行读作 active；statuses 比的是
 *      投影后的状态（到期算 expired），['active'] 能同时挡 provisional / superseded / expired；
 *   ③ setEpisodeFlag 放行 tier / salience / importance / decay_class / cited_count / add_tags，脏值不写；
 *   ④ 新写入路径 chat_provisional 在 trust 表与遗忘闸两处都登记了；
 *   ⑤ DECAY_CLASSES 与 GMP v0.2 schema 的 decay_class 枚举一致。
 *
 * Run: npx vitest run test/ported/memory-tiering.test.mjs
 *
 * Store 换成 ../helpers/ported-host.mjs（建账号落在假端口种子上）；beforeAll 里不再另建 GEDO_DATA_DIR——数据根由
 * vitest.config.mjs 与测试宿主（装载时绑上）定，宿主的 dataDir 先于环境变量，另设也不起作用。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';

let store, Mem, Types, Capture, Trust, Gmp;

beforeAll(async () => {
  store = Store();
  Mem = await import('../../src/memory/memory-file.service.mjs');
  Types = await import('../../src/memory/types.mjs');
  Capture = await import('../../src/memory/capture.mjs');
  Trust = await import('../../src/memory/trust.mjs');
  Gmp = await import('../../src/gmp/pcp-mapping.mjs');
});

const seed = () => store.createUser({ email: `tier_${Math.random().toString(36).slice(2)}@t.io`, password_hash: 'x' });
const ep = (u, contentRaw, extra = {}) => Mem.addEpisode(u.id, { type: 'important_info', contentRaw, writeOrigin: 'manual', ...extra });

describe('① 字段透传，不传不落键', () => {
  it('createEpisode：不给分级字段时输出没有这些键', () => {
    const e = Types.createEpisode({ id: 'e1', userId: 'u', type: 'important_info', contentRaw: 'x' });
    for (const k of ['tier', 'salience', 'importance', 'decay_class', 'confidence_explicit', 'cited_count', 'last_cited_at']) {
      expect(k in e, k).toBe(false);
    }
  });

  it('createEpisode：给了合法值就落键，脏值不落', () => {
    const e = Types.createEpisode({
      id: 'e2', userId: 'u', type: 'important_info', contentRaw: 'x',
      tier: 'cold', salience: 1.7, importance: 'low', decayClass: 'week', confidenceExplicit: false, citedCount: 2,
      lastCitedAt: '2026-10-01T00:00:00.000Z',
    });
    expect(e).toMatchObject({ tier: 'cold', salience: 1, importance: 'low', decay_class: 'week', confidence_explicit: false, cited_count: 2, last_cited_at: '2026-10-01T00:00:00.000Z' });
    const bad = Types.createEpisode({
      id: 'e3', userId: 'u', type: 'important_info', contentRaw: 'x',
      tier: 'hot', salience: 'nope', importance: 'urgent', decayClass: 'forever', confidenceExplicit: 'yes', citedCount: -1,
    });
    for (const k of ['tier', 'salience', 'importance', 'decay_class', 'confidence_explicit', 'cited_count']) {
      expect(k in bad, k).toBe(false);
    }
  });

  it('addEpisode 与 captureMemory 把分级字段写进文件', () => {
    const u = seed();
    const a = ep(u, 'via addEpisode', { tier: 'core', salience: 0.8, importance: 'core', decayClass: 'permanent', confidenceExplicit: true });
    const { episode: b } = Capture.captureMemory({
      store, userId: u.id, type: 'important_info', contentRaw: 'via captureMemory', source: 'chat',
      writeOrigin: 'chat_provisional', status: 'provisional', tier: 'cold', salience: 0.2, importance: 'low', decayClass: 'month',
      confidenceExplicit: false, embed: false,
    });
    const all = Mem.listEpisodes(u.id, { limit: 10 });
    const ra = all.find((e) => e.id === a.id);
    const rb = all.find((e) => e.id === b.id);
    expect(ra).toMatchObject({ tier: 'core', salience: 0.8, importance: 'core', decay_class: 'permanent', confidence_explicit: true });
    expect(rb).toMatchObject({ tier: 'cold', salience: 0.2, importance: 'low', decay_class: 'month', confidence_explicit: false, status: 'provisional', authority: 'provisional' });
  });
});

describe('② listEpisodes 的 tiers / statuses', () => {
  it('不传 = 照旧：provisional 与各层一视同仁；传了就按层 / 状态挑，缺 tier 读作 active', () => {
    const u = seed();
    const legacy = ep(u, 'legacy row without tier');
    const core = ep(u, 'core row', { tier: 'core' });
    const cold = ep(u, 'cold row', { tier: 'cold' });
    const prov = ep(u, 'provisional active row', { status: 'provisional', tier: 'active' });
    const gone = ep(u, 'expired row', { invalidAt: '2020-01-01T00:00:00.000Z' });
    const ids = (rows) => rows.map((e) => e.id).sort();

    expect(ids(Mem.listEpisodes(u.id, { limit: 10 }))).toEqual(ids([legacy, core, cold, prov]));
    expect(ids(Mem.listEpisodes(u.id, { limit: 10, tiers: ['core', 'active'] }))).toEqual(ids([legacy, core, prov]));
    expect(ids(Mem.listEpisodes(u.id, { limit: 10, tiers: ['cold'] }))).toEqual(ids([cold]));
    expect(ids(Mem.listEpisodes(u.id, { limit: 10, statuses: ['active'] }))).toEqual(ids([legacy, core, cold]));
    expect(ids(Mem.listEpisodes(u.id, { limit: 10, statuses: ['active'], tiers: ['core', 'active'] }))).toEqual(ids([legacy, core]));
    // 过期的在投影后是 expired：includeSuperseded 下才看得见，statuses:['expired'] 能单独挑出
    expect(ids(Mem.listEpisodes(u.id, { limit: 10, includeSuperseded: true, statuses: ['expired'] }))).toEqual(ids([gone]));
  });
});

describe('③ setEpisodeFlag 放行分级键', () => {
  it('合法值写入、脏值删键、add_tags 只加不删', () => {
    const u = seed();
    const e = ep(u, 'patch me', { tier: 'active', salience: 0.5 });
    let r = Mem.setEpisodeFlag(u.id, e.id, { tier: 'cold', salience: 0.1, importance: 'normal', decay_class: 'year', cited_count: 3, add_tags: ['record:rec_1'] });
    expect(r).toMatchObject({ tier: 'cold', salience: 0.1, importance: 'normal', decay_class: 'year', cited_count: 3 });
    expect(r.tags).toContain('record:rec_1');
    r = Mem.setEpisodeFlag(u.id, e.id, { tier: 'hot', salience: 'x', add_tags: ['slot:identity.name'] });
    expect('tier' in r).toBe(false);
    expect('salience' in r).toBe(false);
    expect(r.tags).toEqual(expect.arrayContaining(['record:rec_1', 'slot:identity.name']));
    expect(Mem.listEpisodes(u.id, { limit: 10, tiers: ['active'] }).map((x) => x.id)).toEqual([e.id]);
  });
});

describe('④ chat_provisional 登记齐全', () => {
  it('trust 表给 provisional / extracted；遗忘闸挡它', () => {
    expect(Trust.deriveTrust('chat_provisional')).toMatchObject({ authority: 'provisional', provenance: 'extracted', known: true });
    expect(Capture.AUTO_ORIGINS.has('chat_provisional')).toBe(true);
  });
});

describe('⑤ 衰减类枚举与 GMP 一致', () => {
  it('DECAY_CLASSES 与 gmp schema 的 decay_class.enum 同一组', () => {
    // pcp-mapping 读的是 schema 本身；这里只认它导出的那套（不重复解析文件）
    const ep0 = Gmp.pcpEpisodeToGmpEpisode({ id: 'e', type: 'important_info', content_raw: 'x', created_at: '2026-01-01T00:00:00.000Z', decay_class: 'decade' });
    expect(ep0.decay_class).toBe('decade');
    const epBad = Gmp.pcpEpisodeToGmpEpisode({ id: 'e', type: 'important_info', content_raw: 'x', created_at: '2026-01-01T00:00:00.000Z', decay_class: 'forever' });
    expect('decay_class' in epBad).toBe(false);
    for (const d of Types.DECAY_CLASSES) {
      expect(Gmp.pcpEpisodeToGmpEpisode({ id: 'e', type: 'important_info', content_raw: 'x', created_at: '2026-01-01T00:00:00.000Z', decay_class: d }).decay_class).toBe(d);
    }
  });
});
