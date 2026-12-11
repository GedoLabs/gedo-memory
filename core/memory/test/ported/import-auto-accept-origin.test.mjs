// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 导入「自动收下」的写入路径（信任面 V1 §3.1 / V2 §2.3）。
 *
 * 缺陷（09-07 → 09-30）：`approveCaptureWithEdits` 靠 `capture.status === 'saved'` 推断
 * 这次是不是自动收下，可导入管线是**先物化、后标 saved** —— 调用那一刻候选还是
 * pending，于是写入路径一律落成 `inbox_confirm`：
 *   ① 用户从没见过的记忆，徽标成了「我确认过的」（应为 auto_saved）；
 *   ② `inbox_confirm` 不过遗忘闸，用户勾过「以后也别再记这个」的内容照样写进来。
 * 两个模块各自的单测都是绿的，错在两步的先后 —— 所以这里走**真管线**
 * （runSourceIngest + 假模型），不在测试里把那两步重新拼一遍。
 *
 * 撞上遗忘时候选**留待确认**（09-30 拍板）：不落库、计一次拦截，候选留在收件箱等用户
 * 亲手决定 —— 与自动收下关着时同一份导入的结果一致。亲手收下走 inbox_confirm，
 * 不受遗忘闸挡。
 *
 * Run: npx vitest run test/ported/import-auto-accept-origin.test.mjs
 *
 * 走真管线的五条 it.skip（待修（适配器））：假端口 quota.entitlementsForTier 给的提取上限是 null，引擎 ingest-budget 当 0 算，
 * 来源一块都不抽就收尾（stats.throttle_reason = monthly_cap）；approveCaptureWithEdits 两条照跑。
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

/** 每次 ingest 排一份假提取结果（只有一块，所以只调一次模型）。 */
const replies = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    runTask: async () => {
      const next = replies.length ? replies.shift() : [];
      return { json: next, content: JSON.stringify(next) };
    },
  }),
}));

const { Store } = await import('../helpers/ported-host.mjs');
const SourceStore = await import('../../src/memory/source-store.mjs');
const { runSourceIngest } = await import('../../src/services/source-pipeline.service.mjs');
const { approveCaptureWithEdits, processCaptureDecisions } = await import('../../src/memory/inbox.service.mjs');
const { listEpisodes, wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');
const { forget, forgottenStats } = await import('../../src/memory/forgotten.mjs');

const store = Store();
const users = [];
const U = ({ autoAccept = true } = {}) => {
  const u = store.createUser({ email: `auto-origin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com` });
  users.push(u.id);
  if (autoAccept) store.updateSettings(u.id, { memory_settings: { auto_accept_imports: true } });
  return u.id;
};
afterAll(async () => {
  for (const id of users) {
    try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ }
  }
});
beforeEach(() => { replies.length = 0; });

// 一块就够：要测的是「提出来的那条怎么落库」，不是分块器。
const TEXT = '我的博客。随手记一些关于自己的事。';
/** 过得了自动收下三道闸的一条：显式置信、≥ 0.8。 */
const HIGH = (content) => ({ kind: 'memory', type: 'important_info', content, confidence: 0.95 });

const ingest = async (userId, items) => {
  replies.push(items);
  const id = SourceStore.createSource(userId, {
    type: 'text', title: '自动收下', origin: { chars: TEXT.length },
  }, Buffer.from(TEXT, 'utf8')).id;
  await runSourceIngest({ id: `job-${id}`, user_id: userId, source_id: id }, { isCanceled: () => false });
  return id;
};
const capturesOf = (userId, sourceId) => store.listCaptures(userId, { sourceId, limit: 50 });
const episodesOf = (userId) => listEpisodes(userId, { includeExcluded: true, limit: 100 });

describe('自动收下的写入路径是 import_auto', () => {
  it('徽标是「自动收下」，不是「我确认过的」', async () => { // 待修（适配器）：假 quota.entitlementsForTier 的提取上限是 null，ingest-budget 当 0 算，导入一块都不抽（throttle_reason monthly_cap）
    const u = U();
    const sid = await ingest(u, [HIGH('周末在社区图书馆做志愿者')]);

    const [cap] = capturesOf(u, sid);
    expect(cap.status).toBe('saved');   // 前提：确实走了自动收下，而不是留在收件箱
    const ep = episodesOf(u).find((e) => e.id === cap.episode_id);
    expect(ep.authority).toBe('auto_saved');
    expect(ep.provenance.kind).toBe('extracted');
    expect(SourceStore.getSource(u, sid)).toMatchObject({ status: 'done', stats: { accepted: 1 } });
  });

  it('对照：自动收下关着 → 候选待确认，用户点了收下才是「我确认过的」', async () => { // 待修（适配器）：假 quota.entitlementsForTier 的提取上限是 null，ingest-budget 当 0 算，导入一块都不抽（throttle_reason monthly_cap）
    const u = U({ autoAccept: false });
    const sid = await ingest(u, [HIGH('每周二晚上练书法')]);

    const [cap] = capturesOf(u, sid);
    expect(cap.status).toBe('pending');
    const res = await processCaptureDecisions({ id: u }, [{ id: cap.id, decision: 'approve' }]);
    expect(res.confirmed).toEqual([cap.id]);
    expect(episodesOf(u)[0].authority).toBe('user_confirmed');
  });
});

describe('遗忘指纹挡得住自动收下', () => {
  it('不落库、计一次拦截，候选留待确认 —— 且不是被当成故障吞掉的', async () => { // 待修（适配器）：假 quota.entitlementsForTier 的提取上限是 null，ingest-budget 当 0 算，导入一块都不抽（throttle_reason monthly_cap）
    const u = U();
    const content = '我以前在一家咨询公司上班';
    forget(u, { type: 'important_info', contentRaw: content });
    const warn = vi.spyOn(console, 'warn');
    try {
      const sid = await ingest(u, [HIGH(content)]);

      expect(episodesOf(u)).toHaveLength(0);
      expect(store.searchMemory(u, '咨询公司')).toHaveLength(0);   // 旧层 item 也没写
      expect(forgottenStats(u).hits).toBe(1);

      const [cap] = capturesOf(u, sid);
      expect(cap.status).toBe('pending');
      expect(cap.episode_id).toBeNull();
      expect(SourceStore.getSource(u, sid)).toMatchObject({ status: 'review', stats: { accepted: 0 } });
      // 撞遗忘是预期内的「不收」。此前走到这里是 approveCaptureWithEdits 读 null.id 抛
      // TypeError，再被 catch 吞成这行 —— 结果碰巧对，日志却在说「出故障了」。
      expect(warn.mock.calls.some((args) => String(args[0]).includes('auto-accept failed'))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('用户在收件箱亲手收下仍写得进去（inbox_confirm 不过遗忘闸，也就不计拦截）', async () => { // 待修（适配器）：假 quota.entitlementsForTier 的提取上限是 null，ingest-budget 当 0 算，导入一块都不抽（throttle_reason monthly_cap）
    const u = U();
    const content = '我对花生过敏';
    forget(u, { type: 'important_info', contentRaw: content });
    const sid = await ingest(u, [HIGH(content)]);
    expect(forgottenStats(u).hits).toBe(1);

    const [cap] = capturesOf(u, sid);
    const res = await processCaptureDecisions({ id: u }, [{ id: cap.id, decision: 'approve' }]);
    expect(res.confirmed).toEqual([cap.id]);
    const eps = episodesOf(u);
    expect(eps).toHaveLength(1);
    expect(eps[0].authority).toBe('user_confirmed');
    expect(forgottenStats(u).hits).toBe(1);
  });

  it('同一块里没被遗忘的那条照常自动收下', async () => { // 待修（适配器）：假 quota.entitlementsForTier 的提取上限是 null，ingest-budget 当 0 算，导入一块都不抽（throttle_reason monthly_cap）
    const u = U();
    const forgotten = '我住在城西那片老小区';
    forget(u, { type: 'important_info', contentRaw: forgotten });
    const sid = await ingest(u, [HIGH(forgotten), HIGH('养了一只叫年糕的橘猫')]);

    const caps = capturesOf(u, sid);
    expect(caps.find((c) => c.payload.content === forgotten).status).toBe('pending');
    expect(caps.find((c) => c.payload.content !== forgotten).status).toBe('saved');
    expect(episodesOf(u).map((e) => e.content_raw)).toEqual(['养了一只叫年糕的橘猫']);
    expect(SourceStore.getSource(u, sid)).toMatchObject({ status: 'review', stats: { accepted: 1 } });
  });
});

describe('approveCaptureWithEdits：「自动」由调用方显式给', () => {
  const mkCapture = (u, content) => store.createCapture(u, {
    kind: 'memory', source: 'import', source_id: 'src_unit',
    confidence: 0.95, confidence_explicit: true,
    payload: { type: 'important_info', content, tags: [] },
  });

  it('{ auto: true } → auto_saved；不传 → user_confirmed', async () => {
    const u = U({ autoAccept: false });
    const auto = await approveCaptureWithEdits({ id: u }, mkCapture(u, '周六早上去游泳'), {}, { auto: true });
    const manual = await approveCaptureWithEdits({ id: u }, mkCapture(u, '最近在读一本讲城市规划的书'), {});
    const byId = new Map(episodesOf(u).map((e) => [e.id, e]));
    expect(byId.get(auto.episode_id).authority).toBe('auto_saved');
    expect(byId.get(manual.episode_id).authority).toBe('user_confirmed');
  });

  it('自动收下撞上遗忘：抛 MEMORY_FORGOTTEN，什么都没写', async () => {
    const u = U({ autoAccept: false });
    const content = '去年搬过一次家';
    forget(u, { type: 'important_info', contentRaw: content });
    await expect(approveCaptureWithEdits({ id: u }, mkCapture(u, content), {}, { auto: true }))
      .rejects.toMatchObject({ code: 'MEMORY_FORGOTTEN' });
    expect(episodesOf(u)).toHaveLength(0);
    expect(store.searchMemory(u, '搬过一次家')).toHaveLength(0);
  });
});
