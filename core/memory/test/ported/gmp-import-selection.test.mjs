// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `.gmp` 逐条勾选。
 *
 * dryRun 此前只回计数：「会新增 47 条」。用户能做的判断只有「47 听起来对不对」——
 * 那不是核对。现在它同时回一张可勾清单，确认时把**取消掉**的 id 发回来。
 *
 * 为什么是黑名单（excludeIds）不是白名单：
 *   · 加在既有端点上的参数就该有「不传它，行为不变」这个性质；
 *   · 传输走 header（body 已经是包本身），黑名单的长度是 O(取消数)，通常是个位数；
 *   · 清单有 200 条上限，而拿一张**不完整**的清单当白名单用，会替用户扔掉他根本
 *     没看见的东西 —— 数据导入这种场合最不能犯的错。黑名单下没列出的保持默认。
 *
 * Run: npx vitest run test/ported/gmp-import-selection.test.mjs
 *
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { importPack } from '../../src/gmp/importer.mjs';
import { addEpisode, listEpisodes } from '../../src/memory/memory-file.service.mjs';

const store = Store();
let source, all, some, none, bogus;
let pack;

const LINES = [
  '在 Northwind 做基础设施工程师',
  '住在深圳南山科苑路',
  '对花生过敏，很严重',
  '女儿叫小满，2019 年出生',
  '每周三晚上打羽毛球',
];

beforeAll(async () => {
  const tag = Math.random().toString(36).slice(2, 8);
  source = store.createUser({ email: `gmp-sel-src-${tag}@example.com` });
  all = store.createUser({ email: `gmp-sel-all-${tag}@example.com` });
  some = store.createUser({ email: `gmp-sel-some-${tag}@example.com` });
  none = store.createUser({ email: `gmp-sel-none-${tag}@example.com` });
  bogus = store.createUser({ email: `gmp-sel-bogus-${tag}@example.com` });
  for (const contentRaw of LINES) {
    addEpisode(source.id, { type: 'important_info', contentRaw, writeOrigin: 'manual' });
  }
  pack = (await buildPack(source.id)).buffer;
});

afterAll(async () => {
  for (const u of [source, all, some, none, bogus]) if (u) await store.wipeUser(u.id);
});

describe('① dryRun 回的是一张可勾清单，不只是一个数', () => {
  let dry;
  it('清单逐条给 id / 类型 / 摘录', async () => {
    dry = await importPack(all.id, pack, { dryRun: true });
    expect(dry.episodes_added).toBe(LINES.length);
    expect(dry.episodes_preview).toHaveLength(LINES.length);
    for (const row of dry.episodes_preview) {
      expect(typeof row.id).toBe('string');
      expect(row.id.length).toBeGreaterThan(0);
      expect(row.type).toBeTruthy();
      // 摘录要能让人认出是哪一条 —— 这是勾选唯一的依据
      expect(LINES).toContain(row.excerpt);
    }
    expect(dry.episodes_preview_truncated).toBe(false);
  });

  it('dryRun 一条都没落库', () => {
    expect(listEpisodes(all.id, { limit: 100 })).toHaveLength(0);
  });
});

describe('② 不传 excludeIds = 全导（加在既有端点上的参数不该改变默认行为）', () => {
  it('老调用方式一字不差', async () => {
    const res = await importPack(all.id, pack, {});
    expect(res.episodes_added).toBe(LINES.length);
    expect(res.episodes_deselected).toBe(0);
    expect(listEpisodes(all.id, { limit: 100 })).toHaveLength(LINES.length);
  });
});

describe('③ 取消掉的那几条真的没进来', () => {
  it('取消 2 条 → 落库 3 条，而且落的正是没被取消的那 3 条', async () => {
    const dry = await importPack(some.id, pack, { dryRun: true });
    const drop = dry.episodes_preview.filter((r) => r.excerpt === LINES[0] || r.excerpt === LINES[2]);
    expect(drop).toHaveLength(2);

    const res = await importPack(some.id, pack, { excludeIds: drop.map((r) => r.id) });
    expect(res.episodes_added).toBe(3);
    // 取消与「你库里已经有了」分开计数：混成一个数字用户看不出自己勾掉了什么
    expect(res.episodes_deselected).toBe(2);
    expect(res.episodes_skipped_duplicate).toBe(0);

    const got = listEpisodes(some.id, { limit: 100 }).map((e) => e.content_raw).sort();
    expect(got).toEqual([LINES[1], LINES[3], LINES[4]].sort());
  });
});

describe('④ 全取消是个合法选择，不是错误', () => {
  it('取消全部 → 零条落库，ok 仍为 true', async () => {
    const dry = await importPack(none.id, pack, { dryRun: true });
    const res = await importPack(none.id, pack, { excludeIds: dry.episodes_preview.map((r) => r.id) });
    // 用户可以只要画像不要碎片。这一路必须走得通，且不该报错。
    expect(res.ok).toBe(true);
    expect(res.episodes_added).toBe(0);
    expect(res.episodes_deselected).toBe(LINES.length);
    expect(listEpisodes(none.id, { limit: 100 })).toHaveLength(0);
  });
});

describe('⑤ 不认识的 id 不影响其余条目', () => {
  it('给一批包里没有的 id → 照常全导（黑名单语义：没点名的保持默认）', async () => {
    const res = await importPack(bogus.id, pack, {
      excludeIds: ['11111111-1111-4111-8111-111111111111', 'not-a-uuid'],
    });
    // 白名单语义下这会变成「零条」—— 那才是危险的：一个拼错的参数静默清空一次导入。
    expect(res.episodes_added).toBe(LINES.length);
    expect(res.episodes_deselected).toBe(0);
  });
});

describe('⑥ 取消掉的那条不占待确认队列', () => {
  it('provisional capture 只给真的导进来的那几条', () => {
    const caps = store.listCaptures(some.id, { status: 'provisional', limit: 1000, maxAgeDays: 36500 });
    // ③ 里 some 只导了 3 条。多出来的 capture 会让用户在待确认页看到他明确取消过的东西。
    expect(caps).toHaveLength(3);
  });
});
