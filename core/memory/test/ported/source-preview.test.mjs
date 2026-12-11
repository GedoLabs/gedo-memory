// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 抽取前预览。
 *
 * 记忆导入此前是「传进去，等着看收件箱里冒出什么」：选择发生在 LLM **之后**，
 * 一个长会话导出能产约 800 条候选，用户面对的是一面墙。v0.15.1 的记录表早就把
 * 「先看再写」做对了，这一批是把它搬到记忆导入。
 *
 * 预览 = 块清单（决定勾哪几块）+ 首块候选样例（决定要不要继续）。
 * 只有清单不算预览：那份资料本来就是用户自己传的，他早看过了；真正的未知是
 * 「模型会从里面提出什么」。
 *
 * 这组测试钉四件：
 *   ① 管线停在 status:'preview'，**一条候选都没落**；
 *   ② 样例来自真正的提取调用，只跑第一块，且不入库；
 *   ③ 勾了几块就只跑几块 —— 进度分母也跟着走（勾 2 块的进度条不该停在 2/7）；
 *   ④ 一块都不勾是合法选择（只留档案不提记忆），不是失败。
 *
 * 断言一律**相对于实际块数**，不写死数字：分块是按字数攒的（DOC_TARGET_CHARS
 * 1800 + 200 重叠），块数随正文和参数浮动。写死一个 3 只会让这组测试在下次调
 * 分块参数时红，而它要守的根本不是分块器。
 *
 * Run: npx vitest run test/ported/source-preview.test.mjs
 *
 * 免费档的提取闸（旧 lib/entitlements.mjs free 档 200 块 / 时、3000 块 / 期）经 quota.entitlementsForTier 种回假端口——
 * 假端口缺省给 null（不限），引擎的算术把 null 当 0，一块都不跑。
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

/** 排队的假提取结果；队列空了看 fallback —— null 表示抛错（用来测样例失败那一路）。 */
const replies = [];
let fallback = [];
const runTaskCalls = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    runTask: async (taskId, messages) => {
      runTaskCalls.push({ taskId, text: messages?.[1]?.content || '' });
      const next = replies.length ? replies.shift() : fallback;
      if (next == null) throw new Error('test: extraction unavailable');
      return { json: next, content: JSON.stringify(next) };
    },
  }),
}));

const { Store, ported } = await import('../helpers/ported-host.mjs');
const { createFakePorts } = await import('../../host/fake-ports.mjs');

/** 旧免费档里管线用得到的三项（旧 lib/entitlements.mjs free 档）；档位表归 account，这里种进假端口。 */
const FREE = { ...createFakePorts().quota.entitlementsForTier('free'), extractChunksHourly: 200, extractChunksMonthly: 3000, importQueueWeight: 0 };
await ported.rebind({ ports: createFakePorts({ quota: { entitlementsForTier: () => FREE } }) });
const SourceStore = await import('../../src/memory/source-store.mjs');
const { runSourceIngest } = await import('../../src/services/source-pipeline.service.mjs');
const { wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
const U = (tag) => {
  const u = store.createUser({ email: `preview-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com` });
  users.push(u.id);
  return u.id;
};
afterAll(async () => {
  for (const id of users) {
    try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ }
  }
});

/** 够长到必然切成好几块的正文（具体几块交给分块器，断言不依赖这个数）。 */
const TEXT = Array.from({ length: 6 }, (_, i) =>
  `第 ${i} 段。${`这一段是用来把长度撑过分块阈值的填充文字，内容本身不重要。`.repeat(40)}`,
).join('\n\n');

const mkSource = (userId, extra = {}) => SourceStore.createSource(userId, {
  type: 'text', title: '预览用', origin: { chars: TEXT.length }, ...extra,
}, Buffer.from(TEXT, 'utf8')).id;

const run = (userId, sourceId) =>
  runSourceIngest({ id: `job-${sourceId}`, user_id: userId, source_id: sourceId }, { isCanceled: () => false });

/** 走一趟预览，回 { id, chunks }。 */
const upToPreview = async (userId) => {
  const id = mkSource(userId, { preview: { state: 'requested' } });
  await run(userId, id);
  return { id, chunks: SourceStore.readChunks(userId, id) };
};

beforeEach(() => { replies.length = 0; runTaskCalls.length = 0; fallback = []; });

describe('① 停在预览，一条候选都没落', () => {
  it('status=preview，块切好了，待确认队列是空的', async () => {
    const u = U('stop');
    const { id, chunks } = await upToPreview(u);

    const meta = SourceStore.getSource(u, id);
    expect(meta.status).toBe('preview');
    expect(meta.preview.state).toBe('ready');
    expect(meta.preview.chunk_selection).toBe(true);
    expect(chunks.length).toBeGreaterThan(1);   // 只有一块的话「勾块」无从谈起
    // 预览**不制造既成事实**：预览阶段就往确认队列里塞东西，等于预览本身成了一次导入
    expect(store.listCaptures(u, { status: 'pending', limit: 500, sourceId: id })).toHaveLength(0);
  });
});

describe('② 样例来自真提取，只跑第一块，且不入库', () => {
  it('样例是模型的输出，喂进去的正是第 0 块', async () => {
    const u = U('sample');
    replies.push([
      { kind: 'memory', type: 'important_info', content: '在 Northwind 做基础设施', confidence: 0.9 },
      { kind: 'memory', type: 'important_info', content: '上级是 Dana', confidence: 0.7 },
    ]);
    const { id, chunks } = await upToPreview(u);

    const { preview } = SourceStore.getSource(u, id);
    expect(preview.sample).toHaveLength(2);
    expect(preview.sample[0].content).toBe('在 Northwind 做基础设施');
    expect(preview.sample[0].confidence).toBe(0.9);
    expect(preview.sampled_chunk).toBe(0);
    // 样例的用途是判断成色，不是穷举结果 —— 全跑一遍就把「预览」跑成了「导入」
    expect(runTaskCalls).toHaveLength(1);
    expect(chunks[0].text.startsWith(runTaskCalls[0].text.slice(0, 200))).toBe(true);
  });

  it('样例失败不拖垮整次导入 —— 清单照给', async () => {
    const u = U('samplefail');
    fallback = null;                      // 让 mock 抛错
    const { id, chunks } = await upToPreview(u);
    const meta = SourceStore.getSource(u, id);
    expect(meta.status).toBe('preview');
    expect(meta.preview.sample_skipped).toBe('error');
    expect(chunks.length).toBeGreaterThan(1);
  });
});

describe('③ 勾了几块就只跑几块', () => {
  it('勾 2 块 → 只调 2 次模型，喂的正是那两块，进度分母也是 2', async () => {
    const u = U('pick');
    const { id, chunks } = await upToPreview(u);
    const last = chunks.length - 1;
    runTaskCalls.length = 0;

    SourceStore.updateSource(u, id, {
      preview: { state: 'confirmed', chunks: [0, last] },
      status: 'queued',
    });
    await run(u, id);

    // 一块一次调用。跑满全部就说明勾选没生效，而用户会为没勾的那些付出提取预算。
    expect(runTaskCalls).toHaveLength(2);
    expect(chunks[0].text.startsWith(runTaskCalls[0].text.slice(0, 200))).toBe(true);
    expect(chunks[last].text.startsWith(runTaskCalls[1].text.slice(0, 200))).toBe(true);

    // 进度分母跟着勾选走，否则勾 2 块的进度条永远停在 2/7
    expect(SourceStore.getSource(u, id).progress.chunks_total).toBe(2);
  });
});

describe('④ 一块都不勾是合法选择', () => {
  it('空数组 → 零次模型调用、status=done、档案还在', async () => {
    const u = U('nopick');
    const { id, chunks } = await upToPreview(u);
    runTaskCalls.length = 0;

    SourceStore.updateSource(u, id, {
      preview: { state: 'confirmed', chunks: [] },
      status: 'queued',
    });
    await run(u, id);

    expect(runTaskCalls).toHaveLength(0);
    const meta = SourceStore.getSource(u, id);
    // 「只留档案不提记忆」是用户明确选的结果，不是失败
    expect(meta.status).toBe('done');
    expect(meta.stats.extract_skipped_unselected).toBe(chunks.length);
    expect(SourceStore.readChunks(u, id).length).toBe(chunks.length);   // 档案层照旧可检索
  });
});

describe('⑤ 不要预览的来源一字未变', () => {
  it('没有 preview 键 → 直接跑完每一块，与改动前同一条路', async () => {
    const u = U('nopreview');
    const id = mkSource(u);
    await run(u, id);
    const chunks = SourceStore.readChunks(u, id);
    expect(runTaskCalls).toHaveLength(chunks.length);
    expect(SourceStore.getSource(u, id).status).toBe('done');
    expect(SourceStore.getSource(u, id).preview).toBeUndefined();
  });
});
