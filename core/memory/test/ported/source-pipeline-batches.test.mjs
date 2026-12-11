// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 导入管线的止血批。
 *
 * 每一条守的都是一个「用户看到完成、其实没做」或「用户什么都没做错、导入却卡死」：
 *   ① 分批提取 —— 提取预算是全有全无的：一份来源要的块数超过一小时的额度，它就**永远**
 *      排不上（就算这一小时一块都没用过）。现在给得出几块跑几块、记游标，下个窗口接着来；
 *   ② 续跑不重新解析 —— 接着跑的那一次不该再解析一遍（清空已补的向量、URL 重抓、
 *      预览勾的块号对不上），原件都删了也照样接得上；
 *   ③ 整批全失败＝服务不可用 —— 记成失败才能重试，游标不前进，用量不记；
 *   ④ 会话读到多少、处理了多少两个数都落库，超出处理上限的要带警告；
 *   ⑤ 凭据先洗再入档 —— 档案、块、送去提取的正文里都不再有原值，资料也不再因此整份失去 AI；
 *   ⑥ 拒绝过第三方 AI 共享的人 —— 照实记「没送去提取」，而不是每一块都失败；
 *   ⑦ 任务与来源对账 —— 熔断判死的任务、没有活任务的「处理中」来源，都要有个结局。
 *
 * 提取模型是桩（与 source-preview 同一手法）；断言一律相对于实际块数，不写死分块结果。
 *
 * Run: npx vitest run test/ported/source-pipeline-batches.test.mjs
 *
 * ../helpers/ported-host.mjs（建账号落在假端口种子上）；TIER_ENTITLEMENTS 与 setAiConsent 不在适配器里（档位表、设置归 account），
 * 换成本文件的小帮手：免费档三项（200 块 / 时、3000 块 / 期、排队权重 0，抄自旧 lib/entitlements.mjs）经 quota.entitlementsForTier
 * 种进假端口，setAiConsent 照旧 ai-consent.mjs 写 settings.ai_consent；用量账本换成照旧行形状的替身（见下）。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';

/**
 * 提取桩：每块回一条高置信记忆，内容彼此毫不相干——管线按近似度去重（阈值 0.66），
 * 「第 1 块的事」「第 2 块的事」这种只差一个字的会被当成同一条，候选就数不准了。
 */
const FACTS = [
  '在 Northwind 做基础设施', '上级是 Dana', '周末常去近郊徒步', '对花生过敏',
  '正在学西班牙语', '每天早上跑五公里', '养了一只叫团子的猫', '明年打算搬去杭州',
  '只喝无糖乌龙茶', '大学读的是物理', '十一月要跑第一个全马', '妹妹在慕尼黑读研',
  '用 Neovim 写代码', '每周三晚上练尤克里里', '不喜欢开会超过半小时', '冬天会去北海道滑雪',
];
const runTaskCalls = [];
let failAll = false;
/** 不随用例清零：同一个人第二个窗口的候选不能与第一个窗口的撞内容。 */
let factCursor = 0;
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    runTask: async (taskId, messages) => {
      const text = messages?.[1]?.content || '';
      runTaskCalls.push({ taskId, text });
      if (failAll) throw new Error('test: extraction unavailable');
      const fact = FACTS[factCursor++ % FACTS.length];
      const items = [{ kind: 'memory', type: 'important_info', content: fact, confidence: 0.9 }];
      return { json: items, content: JSON.stringify(items) };
    },
  }),
}));

const { Store, ported } = await import('../helpers/ported-host.mjs');
const { createFakePorts } = await import('../../host/fake-ports.mjs');
const SourceStore = await import('../../src/memory/source-store.mjs');
const {
  runSourceIngest, onSourceJobFailed, recoverStrandedSources,
} = await import('../../src/services/source-pipeline.service.mjs');
const { wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');
const { recordExtractUsage, getChunkUsage, HOUR_MS } = await import('../../src/lib/ingest-budget.mjs');
const { createBillingService } = await import('../../src/services/billing.service.mjs');
const { WARNINGS } = await import('../../src/services/source-parsers/index.mjs');
const { CONV_MAX_COUNT } = await import('../../src/memory/chunking.mjs');

/** 旧免费档里管线用得到的三项（旧 lib/entitlements.mjs free 档）；档位表归 account，这里种进假端口。 */
const TIER_ENTITLEMENTS = { free: { ...createFakePorts().quota.entitlementsForTier('free'), extractChunksHourly: 200, extractChunksMonthly: 3000, importQueueWeight: 0 } };
/**
 * 用量账本归 account：这里给一个替身，行的形状照旧 billing.recordUsage → store.addUsageEvent（llm_calls、billing_period、
 * created_at）——假端口缺省把 opts 原样摊进行里（llmCalls 驼峰、没有 billing_period），提取预算读出来永远是 0。
 */
const usageRows = [];
const billingPeriodNow = () => { const d = new Date(); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };
await ported.rebind({
  ports: createFakePorts({
    quota: {
      entitlementsForTier: () => TIER_ENTITLEMENTS.free,
      usageEvents: (userId, { limit = 10000 } = {}) => usageRows.filter((e) => e.user_id === userId).slice(-limit),
    },
    metering: {
      recordUsage: (userId, feature, opts = {}) => {
        const event = {
          id: `use_${usageRows.length + 1}`, user_id: userId, feature, model: opts.model || null,
          llm_calls: opts.llmCalls || 0, credits_deducted: opts.credits || 0,
          billing_period: billingPeriodNow(), created_at: new Date().toISOString(),
        };
        usageRows.push(event);
        return { event, warned: false, overLimit: false, firstFreeProfile: false, creditsDeducted: opts.credits || 0 };
      },
    },
  }),
});

const store = Store();
/** 旧 lib/ai-consent.mjs setAiConsent 原样：写 settings.ai_consent（设置归 account，consent 端口按它判）。 */
const setAiConsent = (userId, { granted } = {}) => store.updateSettings(userId, {
  ai_consent: { status: granted ? 'granted' : 'declined', version: null, updated_at: new Date().toISOString(), source: null },
});
const billing = createBillingService(store);
const users = [];
const U = (tag) => {
  const u = store.createUser({ email: `batches-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com` });
  users.push(u.id);
  return u.id;
};
afterAll(async () => {
  for (const id of users) {
    try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ }
  }
});

/** 够长到必然切成好几块的正文；每段开头带编号，好认出喂给模型的是哪一块。 */
const TEXT = Array.from({ length: 8 }, (_, i) =>
  `第 ${i} 段。${'这一段是用来把长度撑过分块阈值的填充文字，内容本身不重要。'.repeat(40)}`,
).join('\n\n');

const mkSource = (userId, text = TEXT, extra = {}) => SourceStore.createSource(userId, {
  type: 'text', title: '分批用', origin: { chars: text.length }, ...extra,
}, Buffer.from(text, 'utf8')).id;

const run = (userId, sourceId) =>
  runSourceIngest({ id: `job-${sourceId}`, user_id: userId, source_id: sourceId }, { isCanceled: () => false });

const pendingOf = (userId, sourceId) =>
  store.listCaptures(userId, { status: 'pending', limit: 500, sourceId }).length;

/** 月中的一个固定时刻：拨钟的测试都从这里起，离计费周期的两头都远。 */
const MID_MONTH = new Date('2026-09-15T12:00:00Z');

beforeEach(() => { runTaskCalls.length = 0; failAll = false; });
afterEach(() => { vi.useRealTimers(); });

describe('① 分批提取：给得出几块跑几块，下一个窗口接着跑', () => {
  it('一小时只剩 3 块额度：先跑 3 块、记游标、回队列；下个窗口跑完剩下的，不重不漏', async () => {
    // 钉在月中：往后拨两小时不能跨进下个计费周期（跨了月度用量清零，测的就不是这件事了）
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(MID_MONTH);
    const u = U('batch');
    const hourly = TIER_ENTITLEMENTS.free.extractChunksHourly;
    recordExtractUsage(u, hourly - 3, { billing });
    const id = mkSource(u);

    await run(u, id);
    const chunks = SourceStore.readChunks(u, id);
    const total = chunks.length;
    expect(total).toBeGreaterThan(3);   // 少于 4 块就测不出「分批」

    let meta = SourceStore.getSource(u, id);
    expect(runTaskCalls).toHaveLength(3);
    // 原来的全有全无闸在这里回 rate_limited、一块都不跑——而且下个窗口还是一样
    expect(meta.status).toBe('queued');
    expect(meta.extract_cursor).toEqual({ next: 3, total });
    expect(meta.progress).toMatchObject({ chunks_done: 3, chunks_total: total });
    expect(meta.stats.throttled).toBe(true);
    expect(pendingOf(u, id)).toBe(3);   // 跑完的那 3 块，候选已经在确认队列里了
    const parsedAt = meta.parsed?.at;
    expect(parsedAt).toBeTruthy();

    // ② 续跑不重新解析：原件删掉也接得上——重新解析的话这里会以 EMPTY_INPUT 失败
    fs.rmSync(SourceStore.rawPath(u, id));

    // 下一个窗口：小时窗滚过去了
    vi.setSystemTime(MID_MONTH.getTime() + 2 * HOUR_MS);
    runTaskCalls.length = 0;
    await run(u, id);

    meta = SourceStore.getSource(u, id);
    expect(runTaskCalls).toHaveLength(total - 3);
    // 喂给模型的正是游标之后那几块，一块不重、一块不漏
    runTaskCalls.forEach((call, k) => {
      expect(chunks[3 + k].text.startsWith(call.text.slice(0, 200))).toBe(true);
    });
    expect(meta.status).toBe('review');
    expect(meta.extract_cursor).toEqual({ next: total, total });
    expect(meta.progress).toMatchObject({ chunks_done: total, chunks_total: total });
    // 进度与计数按整份来源累计，不是按最后这一批
    expect(meta.progress.candidates_created).toBe(total);
    expect(meta.extract_totals.candidates_created).toBe(total);
    expect(meta.stats.throttled).toBe(false);
    expect(meta.parsed.at).toBe(parsedAt);
    expect(pendingOf(u, id)).toBe(total);
  });

  it('月度兜底只剩几块：跑完这几块就停在「已完成」，不写失败、不回队列', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(MID_MONTH);
    const u = U('monthly');
    recordExtractUsage(u, TIER_ENTITLEMENTS.free.extractChunksMonthly - 2, { billing });
    // 这些用量此刻也落在小时窗里：拨过小时窗（仍在同一计费周期），只剩月度这道闸
    vi.setSystemTime(MID_MONTH.getTime() + 2 * HOUR_MS);
    const id = mkSource(u);

    await run(u, id);
    const meta = SourceStore.getSource(u, id);
    expect(runTaskCalls).toHaveLength(2);
    expect(meta.status).toBe('review');          // 跑出来的 2 条候选等着确认
    expect(meta.stats.throttle_reason).toBe('monthly_cap');
    expect(meta.extract_cursor.next).toBe(2);
  });
});

describe('③ 一整批全部失败＝服务不可用', () => {
  it('来源判失败（可重试），游标不前进、用量不记；恢复后从头接着跑完', async () => {
    const u = U('allfail');
    failAll = true;
    const id = mkSource(u);

    await expect(run(u, id)).rejects.toMatchObject({ code: 'EXTRACT_FAILED' });
    let meta = SourceStore.getSource(u, id);
    expect(meta.status).toBe('failed');
    expect(meta.error.code).toBe('EXTRACT_FAILED');
    expect(meta.extract_cursor ?? null).toBeNull();
    // 进度不能显示「全读完了」：一块都没成
    expect(meta.progress.chunks_done).toBe(0);
    // 失败的块不该占用户的提取窗口
    expect(getChunkUsage(u).hour).toBe(0);

    // 服务恢复后重试：不重新解析（原件删了也行），把全部块跑完
    failAll = false;
    fs.rmSync(SourceStore.rawPath(u, id));
    const total = SourceStore.readChunks(u, id).length;
    runTaskCalls.length = 0;
    await run(u, id);
    meta = SourceStore.getSource(u, id);
    expect(meta.status).toBe('review');
    expect(runTaskCalls).toHaveLength(total);
    expect(getChunkUsage(u).hour).toBe(total);
  });
});

describe('④ 会话读到多少、处理了多少', () => {
  /** ChatGPT 官方导出的最小形状：mapping 树里一问一答。 */
  const chatgptConv = (i) => ({
    title: `对话 ${i}`,
    create_time: 1_700_000_000 + i * 60,
    update_time: 1_700_000_000 + i * 60 + 30,
    mapping: {
      a: { message: { author: { role: 'user' }, content: { parts: [`第 ${i} 次问：周末去哪儿徒步比较好？`] }, create_time: 1_700_000_000 + i * 60 } },
      b: { message: { author: { role: 'assistant' }, content: { parts: [`第 ${i} 次答：可以试试近郊的山。`] }, create_time: 1_700_000_000 + i * 60 + 5 } },
    },
  });

  it('超过处理上限：两个数都落库，并带「只处理了最近一部分」的警告', async () => {
    const u = U('convs');
    const n = CONV_MAX_COUNT + 30;
    const raw = Buffer.from(JSON.stringify(Array.from({ length: n }, (_, i) => chatgptConv(i))), 'utf8');
    const id = SourceStore.createSource(u, { type: 'chat_export', platform: 'chatgpt', title: 'ChatGPT' }, raw).id;

    await run(u, id);
    const meta = SourceStore.getSource(u, id);
    expect(meta.stats.conv_total).toBe(n);
    expect(meta.stats.conv_kept).toBe(CONV_MAX_COUNT);
    expect(meta.stats.conv_count).toBe(CONV_MAX_COUNT);
    expect(meta.warnings).toContain(WARNINGS.CONVERSATIONS_TRUNCATED);
  });

  it('没超上限：不带警告', async () => {
    const u = U('convs-ok');
    const raw = Buffer.from(JSON.stringify(Array.from({ length: 5 }, (_, i) => chatgptConv(i))), 'utf8');
    const id = SourceStore.createSource(u, { type: 'chat_export', platform: 'chatgpt', title: 'ChatGPT' }, raw).id;

    await run(u, id);
    const meta = SourceStore.getSource(u, id);
    expect(meta.stats).toMatchObject({ conv_total: 5, conv_kept: 5 });
    expect(meta.warnings || []).not.toContain(WARNINGS.CONVERSATIONS_TRUNCATED);
  });
});

describe('⑤ 凭据先洗再入档', () => {
  it('档案正文、块、送去提取的正文里都没有原值；资料判 private、照常提取', async () => {
    const u = U('scrub');
    const key = ['sk', 'proj', 'abcdefghijklmnopqrstuvwx1234'].join('-'); // 假样例运行时拼（gitleaks 会把整串当真密钥；旧树那份在 .gitleaks.toml 里按行放行）
    const text = `一段工作笔记。测试环境的 key 是 ${key}，先记在这里。\n\n${TEXT}`;
    const id = mkSource(u, text);

    await run(u, id);
    const meta = SourceStore.getSource(u, id);
    expect(SourceStore.readText(u, id)).not.toContain(key);
    expect(SourceStore.readChunks(u, id).some((c) => c.text.includes(key))).toBe(false);
    expect(runTaskCalls.length).toBeGreaterThan(0);
    expect(runTaskCalls.some((c) => c.text.includes(key))).toBe(false);
    // 分级看的是清洗前的正文：它曾经夹带过 key，这个理由要留着
    expect(meta.privacy_level).toBe('private');
    expect(meta.privacy_reasons).toContain('credential');
    // 一处就是一处：正文里一次、它所在的块里又一次，不能数成两处
    expect(meta.stats.secrets_scrubbed).toBe(1);
    // 原件是用户自己的那份，不动
    expect(SourceStore.readRaw(u, id).toString('utf8')).toContain(key);
  });

  it('证件号仍然判 sensitive、整份不送提取、不记用量', async () => {
    const u = U('sensitive');
    const id = mkSource(u, `身份证号 110101199003074514，办签证用。\n\n${TEXT}`);

    await run(u, id);
    const meta = SourceStore.getSource(u, id);
    expect(meta.privacy_level).toBe('sensitive');
    expect(runTaskCalls).toHaveLength(0);
    expect(meta.status).toBe('done');
    expect(meta.stats.extract_skipped_privacy).toBe(1);
    expect(getChunkUsage(u).hour).toBe(0);
  });
});

describe('⑥ 拒绝过第三方 AI 共享的人', () => {
  it('照实记「没送去提取」：零次模型调用、状态已完成、不记用量，档案照旧', async () => {
    const u = U('declined');
    setAiConsent(u, { granted: false });
    const id = mkSource(u);

    await run(u, id);
    const meta = SourceStore.getSource(u, id);
    expect(runTaskCalls).toHaveLength(0);
    expect(meta.status).toBe('done');
    expect(meta.stats.extract_skipped_consent).toBe(1);
    expect(meta.error).toBeNull();
    expect(getChunkUsage(u).hour).toBe(0);
    expect(SourceStore.readChunks(u, id).length).toBeGreaterThan(0);
  });
});

describe('⑦ 任务与来源对账', () => {
  it('熔断判死的任务 → 来源标失败（重试按钮只认失败态）', () => {
    const u = U('crash');
    const id = mkSource(u);
    SourceStore.updateSource(u, id, { status: 'extracting' });
    onSourceJobFailed({ user_id: u, source_id: id }, 'crash_loop_suspect');
    const meta = SourceStore.getSource(u, id);
    expect(meta.status).toBe('failed');
    expect(meta.error).toMatchObject({ code: 'JOB_CRASHED', message: 'crash_loop_suspect' });
  });

  it('已经有结局的来源不被改写', () => {
    const u = U('crash-done');
    const id = mkSource(u);
    SourceStore.updateSource(u, id, { status: 'review' });
    onSourceJobFailed({ user_id: u, source_id: id }, 'crash_loop_suspect');
    expect(SourceStore.getSource(u, id).status).toBe('review');
  });

  it('停在处理中却没有活任务：没任务的重新排队，任务已失败的按失败收尾，其余不动', () => {
    const u = U('stranded');
    const orphan = mkSource(u);                    // 排队中、没有任务（任务文件没落上盘）
    const dead = mkSource(u);
    SourceStore.updateSource(u, dead, { status: 'extracting', job_id: 'job_dead' });
    const live = mkSource(u);
    SourceStore.updateSource(u, live, { status: 'queued', job_id: 'job_live' });
    const settled = mkSource(u);
    SourceStore.updateSource(u, settled, { status: 'review', job_id: 'job_gone' });

    const jobs = { job_dead: { state: 'failed', error: 'boom' }, job_live: { state: 'queued' } };
    const enqueued = [];
    const r = recoverStrandedSources([{ id: u }], {
      getJob: (jid) => jobs[jid] || null,
      enqueueJob: (spec) => { enqueued.push(spec); return { id: `job_new_${enqueued.length}` }; },
    });

    expect(r).toEqual({ requeued: 1, failed: 1 });
    expect(enqueued).toEqual([expect.objectContaining({ type: 'source_ingest', user_id: u, source_id: orphan })]);
    expect(SourceStore.getSource(u, orphan)).toMatchObject({ status: 'queued', job_id: 'job_new_1' });
    expect(SourceStore.getSource(u, dead)).toMatchObject({ status: 'failed', error: { code: 'JOB_CRASHED', message: 'boom' } });
    expect(SourceStore.getSource(u, live)).toMatchObject({ status: 'queued', job_id: 'job_live' });
    expect(SourceStore.getSource(u, settled)).toMatchObject({ status: 'review', job_id: 'job_gone' });
  });
});
