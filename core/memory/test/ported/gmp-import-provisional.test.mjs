// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * `.gmp` 导入落「未确认」而不是「已生效」。
 *
 * 改之前：importer 不传 status，`createEpisode` 落默认的 `active`。后果是一份
 * **谁都能手写**的 .gmp 包，导进来就与用户亲口确认过的记忆平起平坐 —— 注入时不带
 * 任何标注，检索里没有任何区别。信任面 V2 §4.1 白纸黑字写着这批该以 `provisional`
 * 入库（「已入库、可检索、注入带标注，但用户还没点过头」），只是一直没落。
 *
 * 这组测试钉三件：
 *   ① 导进来的 episode 是 `provisional`，且 authority 仍是 `external`
 *      —— status 与 authority 是两根轴，包里自称的权威一个字都不认；
 *   ② 每条 episode 都配一条**自己的** provisional capture。没有它，这批记忆会
 *      永远停在未确认：待确认页的未确认组读的是 capture 不是 episode，转正与驳回
 *      两条通路也都以 capture 为入口；
 *   ③ 注入时带「未经确认」—— `provisional` 的全部意义就在这四个字上。
 *
 * Run: npx vitest run test/ported/gmp-import-provisional.test.mjs
 *
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { importPack } from '../../src/gmp/importer.mjs';
import { addEpisode, listEpisodes } from '../../src/memory/memory-file.service.mjs';

const store = Store();
let source, target;

const LINES = [
  '在 Northwind 做基础设施工程师',
  '住在深圳南山科苑路',
  '对花生过敏，很严重',
  '女儿叫小满，2019 年出生',
];

beforeAll(async () => {
  const tag = Math.random().toString(36).slice(2, 8);
  source = store.createUser({ email: `gmp-prov-src-${tag}@example.com` });
  target = store.createUser({ email: `gmp-prov-dst-${tag}@example.com` });
  for (const contentRaw of LINES) {
    addEpisode(source.id, { type: 'important_info', contentRaw, writeOrigin: 'manual' });
  }
});

afterAll(async () => {
  for (const u of [source, target]) if (u) await store.wipeUser(u.id);
});

describe('① 导进来的是「未确认」，不是「已生效」', () => {
  let imported;

  it('导入成功且条数对得上', async () => {
    const { buffer } = await buildPack(source.id);
    const res = await importPack(target.id, buffer);
    expect(res.ok).toBe(true);
    expect(res.episodes_added).toBe(LINES.length);
    // 包里没有措辞极近的条目，所以一条都不该退回 active
    expect(res.episodes_without_review).toBe(0);
    imported = listEpisodes(target.id, { limit: 100 });
    expect(imported).toHaveLength(LINES.length);
  });

  it('每条都是 status=provisional', () => {
    for (const ep of imported) {
      expect(ep.status, ep.content_raw).toBe('provisional');
    }
  });

  it('authority 仍是 external —— 包里自称的权威一个字都不认', () => {
    // status 与 authority 是两根轴：「外来的」且「还没过审」。哪天有人把
    // writeOrigin 改成别的、或者开始收包里的 authority，这条会红。
    for (const ep of imported) {
      expect(ep.authority, ep.content_raw).toBe('external');
    }
  });
});

describe('② 每条都配了自己的 provisional capture', () => {
  it('capture 数与 episode 数一致，且逐条对得上 episode_id', () => {
    const caps = store.listCaptures(target.id, { status: 'provisional', limit: 1000, maxAgeDays: 36500 });
    expect(caps).toHaveLength(LINES.length);
    const epIds = new Set(listEpisodes(target.id, { limit: 100 }).map((e) => e.id));
    for (const c of caps) {
      // 一一对应：没有 episode_id 的 capture 转正时什么也升不了，
      // 指向别人 episode 的 capture 会把另一条记忆升权威。
      expect(c.episode_id, c.payload?.content).toBeTruthy();
      expect(epIds.has(c.episode_id), `capture ${c.id} 指向了不存在的 episode`).toBe(true);
    }
    expect(new Set(caps.map((c) => c.episode_id)).size).toBe(LINES.length);
  });

  it('confidence_explicit 不给 —— 否则包能给自己盖「建议采纳」的章', () => {
    // 「建议采纳」档带一键全收。让导出方的自我评级决定这件事，等于任何人都能
    // 让自己的数据被一次点击全盘收下（与 importer 不收包里 authority 同一条红线）。
    for (const c of store.listCaptures(target.id, { status: 'provisional', limit: 1000, maxAgeDays: 36500 })) {
      expect(c.confidence_explicit).toBe(false);
    }
  });

  it('待确认页把它们分进「未确认」组而不是聊天组', async () => {
    const { buildInboxSnapshot } = await import('../../src/memory/inbox.service.mjs');
    const snap = buildInboxSnapshot({ id: target.id }, { itemsLimit: 500 });
    expect(snap.counts.provisional).toBe(LINES.length);
    expect(snap.counts.chat).toBe(0);
    for (const it of snap.items) expect(it.origin).toBe('provisional');
  });
});

describe('③ 注入时带「未经确认」—— provisional 的全部意义', () => {
  it('上下文里这批条目前面挂着标注', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('../../src/memory/context-builder.mjs', import.meta.url)), 'utf8');
    // 标注是 status 驱动的（不是 authority）——importer 改的正是 status 那一根轴。
    expect(src).toContain("ep.status === 'provisional' ? ' ⚠未经确认'");
  });
});

describe('④ 转正走既有通路，不重新物化', () => {
  it('收下一条 → episode 升到 active / user_confirmed，且不多出一条记忆', async () => {
    const { decideInboxBatch } = await import('../../src/memory/inbox.service.mjs');
    const before = listEpisodes(target.id, { limit: 100 }).length;
    const cap = store.listCaptures(target.id, { status: 'provisional', limit: 1000, maxAgeDays: 36500 })[0];
    const res = await decideInboxBatch({ id: target.id }, [{ id: cap.id, decision: 'approve' }]);
    expect(res.confirmed).toContain(cap.id);
    const after = listEpisodes(target.id, { limit: 100 });
    // 转正 ≠ 再写一条：重新物化会写出第二条一模一样的记忆
    expect(after).toHaveLength(before);
    const ep = after.find((e) => e.id === cap.episode_id);
    expect(ep.status).toBe('active');
    expect(ep.authority).toBe('user_confirmed');
  });
});
