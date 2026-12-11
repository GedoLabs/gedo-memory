// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 注入预算诊断。
 *
 * 此前每一处截断都是静默的：某一层写多了就在句子中间被切掉，后面几层的预算被吃掉，
 * 而调用方 / `/metrics` / 探针集全都看不见。这组测试守两件事：
 *   ① 超限**说话**（truncated / warnings 有内容且数字对得上）；
 *   ② 不超限时**闭嘴**（不制造噪音），且**行为不变**（诊断是观测，不是调参）。
 *
 * Run: npx vitest run test/ported/context-budget-diagnostics.test.mjs
 *
 * （暂停记忆的设置落在假端口 identity 上）。「C23 · 接线」里「orchestrator 把诊断上报到 /metrics」一条不搬——读的是
 * domains/chat/orchestrator.mjs，归 chat。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { updateProfile, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { buildMemoryContext } from '../../src/memory/context-builder.mjs';
import { Store } from '../helpers/ported-host.mjs';

const store = Store();
const U = (suffix) => `c23-${suffix}-${Date.now()}`;
const users = [];
function user(suffix) {
  const id = U(suffix);
  users.push(id);
  return id;
}
afterAll(() => { for (const u of users) { try { wipeUserMemory(u); } catch { /* best effort */ } } });

/** 把核心身份写到远超 l1 预算（800 tokens）的长度。 */
function bloatCoreIdentity(userId) {
  updateProfile(userId, {
    core_identity: {
      name: '张三',
      profession: '产品经理',
      // traits 渲染成「性格特质：a、b、c」，用它撑体积最直接。
      traits: Array.from({ length: 600 }, (_, i) => `特质${i}耐心细致有条理`),
    },
  });
}

describe('C23 · 不超限时不制造噪音', () => {
  it('空画像：诊断存在，但 truncated / warnings 都是空', async () => {
    const u = user('quiet');
    const ctx = await buildMemoryContext(u, { query: '你好' });
    expect(ctx.diagnostics).toBeDefined();
    expect(ctx.diagnostics.truncated).toEqual([]);
    expect(ctx.diagnostics.warnings).toEqual([]);
    expect(ctx.diagnostics.budget_total).toBeGreaterThan(0);
    expect(ctx.diagnostics.tokens_used).toBe(ctx.tokensUsed);
  });

  it('暂停记忆时形状一致——调用方读 diagnostics 不必先判空', async () => {
    const u = user('paused');
    store.updateSettings(u, { privacy_settings: { pause_memory: true } });
    const ctx = await buildMemoryContext(u, { query: '你好' });
    expect(ctx.contextText).toBe('');
    expect(ctx.diagnostics).toBeDefined();
    expect(ctx.diagnostics.truncated).toEqual([]);
    expect(ctx.diagnostics.warnings).toEqual([]);
  });
});

describe('C23 · 超限时说话', () => {
  it('核心身份写爆预算 → 记一条 truncated，数字自洽', async () => {
    const u = user('bloat');
    bloatCoreIdentity(u);
    const ctx = await buildMemoryContext(u, { query: '你好' });
    const row = ctx.diagnostics.truncated.find(t => t.layer === 'core_identity');
    expect(row, '核心身份超限却没有诊断').toBeDefined();
    expect(row.wanted).toBeGreaterThan(row.budget);
    expect(row.kept).toBeLessThanOrEqual(row.budget);
    expect(row.dropped).toBe(row.wanted - row.kept);
    expect(row.dropped).toBeGreaterThan(0);
  });

  it('截断照旧发生——诊断只观测，不改行为', async () => {
    const u = user('behaviour');
    bloatCoreIdentity(u);
    const ctx = await buildMemoryContext(u, { query: '你好' });
    const row = ctx.diagnostics.truncated.find(t => t.layer === 'core_identity');
    expect(ctx.layers.core_identity.tokens).toBeLessThanOrEqual(row.budget);
  });

  it('当前状态与成长叙事各自按自己的上限报层名', async () => {
    const u = user('two-layers');
    const long = '状态'.repeat(2000);
    const ctx = await buildMemoryContext(u, {
      query: '你好', stateText: long, narrativeText: long,
    });
    const st = ctx.diagnostics.truncated.find(t => t.layer === 'current_state');
    const nr = ctx.diagnostics.truncated.find(t => t.layer === 'narrative');
    expect(st, '当前状态层缺诊断').toBeDefined();
    expect(nr, '成长叙事层缺诊断').toBeDefined();
    // 两者预算不同（400 / 300）；报成同一个数说明常量被抽错了。
    expect(st.budget).toBe(400);
    expect(nr.budget).toBe(300);
  });

  it('总量超预算 → 记一条 total_budget_exceeded', async () => {
    // 各层都在自己预算内，加起来仍可能超总额。这一条不截断任何东西，
    // 只把「本轮注入其实比总预算大」摆出来。
    const u = user('total');
    const ctx = await buildMemoryContext(u, {
      query: '你好', stateText: '状态'.repeat(300), narrativeText: '叙事'.repeat(300),
      budgetOverride: { total_context: 100 },
    });
    expect(ctx.diagnostics.warnings.map(w => w.code)).toContain('total_budget_exceeded');
    expect(ctx.diagnostics.tokens_used).toBeGreaterThan(100);
  });
});

describe('C23 · 接线', () => {
  it('每一处按预算裁剪都走 fitToBudget（源码级断言）', async () => {
    const fs = await import('node:fs/promises');
    const src = await fs.readFile(
      new URL('../../src/memory/context-builder.mjs', import.meta.url), 'utf8');
    // truncateToTokens 只应剩两处：定义本身，与 fitToBudget 内部那一次调用。
    const raw = src.split('truncateToTokens(').length - 1;
    expect(raw, '有裁剪点绕过了 fitToBudget，那一层的超限会重新变成静默的').toBe(2);
    expect(src).toContain('function fitToBudget(');
  });
});
