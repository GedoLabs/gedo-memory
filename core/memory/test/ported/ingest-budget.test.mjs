// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * T1 摄取预算：速率闸 + 月度兜底 + 任务延后。
 *
 * 设计红线（AI_PLATFORM_MEMORY_INTEROP §8）：**提取不向用户计费**，超速率是
 * 「排队等下一个窗口」而不是「额度用完请付费」。所以这里锁两件事：
 *   ① 速率超限返回 rate_limited（可重试），不是硬失败；
 *   ② 记的用量事件 credits 恒 0 —— 一旦有人给它挂上扣点，本文件立刻红。
 *
 * Run: npx vitest run test/ported/ingest-budget.test.mjs
 *
 * 档位表归 account（lib/entitlements.mjs 适配器不导出 TIER_ENTITLEMENTS）——本文件抄了旧表里提取那两列（free 200 / 3000、
 * pro 1000 / 30000、ultra 2000 / 100000），经 ported.rebind 覆盖 quota.entitlementsForTier 种进去；
 * 「档位阶梯单调」两条不搬——测的是 account 的档位表本身。「计费周期口径」那条给 recordUsage 加了 force：假计量端口不按功能表算点。
 * 用量事件归 account 的 metering：假端口记下的事件行没有旧 addUsageEvent 的 llm_calls / credits_deducted / billing_period，
 * 引擎的 getChunkUsage 数不到块，依赖它的几条 it.skip（待修（适配器））。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  checkExtractBudget, getChunkUsage, recordExtractUsage, createExtractMeter,
  currentPeriod, EXTRACT_FEATURE, HOUR_MS,
} from '../../src/lib/ingest-budget.mjs';
import { Store, ported } from '../helpers/ported-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import { createBillingService } from '../../src/services/billing.service.mjs';

// 旧 lib/entitlements.mjs TIER_ENTITLEMENTS 里提取那两列（档位表归 account，这里只是种子）。
const TIER_ENTITLEMENTS = {
  free: { extractChunksHourly: 200, extractChunksMonthly: 3000 },
  pro: { extractChunksHourly: 1000, extractChunksMonthly: 30000 },
  ultra: { extractChunksHourly: 2000, extractChunksMonthly: 100000 },
};
await ported.rebind({ ports: createFakePorts({ quota: { entitlementsForTier: (tier) => TIER_ENTITLEMENTS[tier] ?? TIER_ENTITLEMENTS.free } }) });

const store = Store();
const billing = createBillingService(store);
const uid = () => `u_budget_${Math.random().toString(36).slice(2)}`;

const ORIGINAL_EDITION = process.env.GEDO_EDITION;
afterEach(() => {
  if (ORIGINAL_EDITION === undefined) delete process.env.GEDO_EDITION;
  else process.env.GEDO_EDITION = ORIGINAL_EDITION;
});

describe('计费周期口径不许与 billing 漂移', () => {
  it('currentPeriod 与 billing 落库的 billing_period 一致', () => {
    const u = uid();
    // 假计量端口不按功能表算点（旧树 chat.normal 是 1 点、所以落行），这里给 force 让它照样落一行
    const res = billing.recordUsage(u, 'chat.normal', { force: true });
    expect(res?.event?.billing_period).toBe(currentPeriod());
  });
});

describe('recordExtractUsage', () => {
  it('落库且 credits 恒 0 —— 提取算运营成本，不向用户计费', () => { // 待修（适配器）：假 metering.recordUsage 记的事件行不是旧 addUsageEvent 的形状（缺 llm_calls / credits_deducted / billing_period）
    const u = uid();
    const res = recordExtractUsage(u, 40, { billing });
    expect(res?.event).toBeTruthy();
    expect(res.event.feature).toBe(EXTRACT_FEATURE);
    expect(res.event.llm_calls).toBe(40);          // 块数 = LLM 调用数
    expect(res.event.credits_deducted).toBe(0);    // ← 有人给提取挂扣点的话这里红
  });

  it('0 块不记账（空来源不该占预算）', () => {
    expect(recordExtractUsage(uid(), 0, { billing })).toBeNull();
  });

  // 导入成本（12-06）：交给计量端口的 opts。行的形状（token、按价目表估的成本、source_id）归 account，
  // 在 与旧树 test/ingest-budget.test.mjs 里测。
  it('带计量器：按模型分几笔交给计量端口，每笔带 usage 与 sourceId；没覆盖到的块另记一笔；块数合计不变', () => {
    const calls = [];
    const rec = { recordUsage: (userId, feature, opts) => { calls.push({ feature, opts }); return { event: { feature } }; } };
    const meter = createExtractMeter();
    meter.add({ usage: { input_tokens: 1000, output_tokens: 200 }, provenance: { model: 'claude-sonnet-5-5' } });
    meter.add({ usage: { input_tokens: 600, output_tokens: 50, cache_read_input_tokens: 300 }, provenance: { model: 'claude-sonnet-5-5' } });
    meter.add({ usage: { prompt_tokens: 900, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 } }, provenance: { model: 'gpt-5-mini' } });
    meter.add({ content: '[]' });                    // 没回用量：不进计量器
    recordExtractUsage(uid(), 5, { billing: rec, meter, sourceId: 'src_x' });
    expect(calls.map((c) => c.feature)).toEqual([EXTRACT_FEATURE, EXTRACT_FEATURE, EXTRACT_FEATURE]);
    for (const c of calls) expect(c.opts).toMatchObject({ credits: 0, force: true, sourceId: 'src_x' });
    expect(calls.reduce((n, c) => n + c.opts.llmCalls, 0)).toBe(5);
    expect(calls[0].opts.usage).toEqual({ input_tokens: 1600, output_tokens: 250, cache_read_tokens: 300, cache_write_tokens: 0, calls: 2, model: 'claude-sonnet-5-5' });
    // OpenAI 形状：prompt_tokens 含缓存命中，减出来
    expect(calls[1].opts.usage).toEqual({ input_tokens: 800, output_tokens: 30, cache_read_tokens: 100, cache_write_tokens: 0, calls: 1, model: 'gpt-5-mini' });
    expect(calls[2].opts).not.toHaveProperty('usage');
    expect(calls[2].opts.llmCalls).toBe(2);
  });

  it('不带计量器与 sourceId：照旧一笔、只有块数', () => {
    const calls = [];
    const rec = { recordUsage: (userId, feature, opts) => { calls.push(opts); return { event: {} }; } };
    recordExtractUsage(uid(), 3, { billing: rec, model: 'm' });
    expect(calls).toEqual([{ credits: 0, force: true, llmCalls: 3, model: 'm' }]);
  });

  it('getChunkUsage 同时算出小时窗与本周期', () => { // 待修（适配器）：假 metering.recordUsage 记的事件行不是旧 addUsageEvent 的形状（缺 llm_calls / credits_deducted / billing_period）
    const u = uid();
    recordExtractUsage(u, 30, { billing });
    recordExtractUsage(u, 12, { billing });
    expect(getChunkUsage(u)).toEqual({ hour: 42, month: 42 });
  });
});

describe('checkExtractBudget', () => {
  it('额度之内放行', () => {
    expect(checkExtractBudget(uid(), 50, { tier: 'free' })).toEqual({ ok: true });
  });

  it('超小时窗 → rate_limited（可重试），**不是**硬失败', () => { // 待修（适配器）：假 metering.recordUsage 记的事件行不是旧 addUsageEvent 的形状（缺 llm_calls / credits_deducted / billing_period）
    const u = uid();
    const hourly = TIER_ENTITLEMENTS.free.extractChunksHourly; // 200
    recordExtractUsage(u, hourly - 10, { billing });
    const r = checkExtractBudget(u, 50, { tier: 'free' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('rate_limited');
    expect(r.retryAfterMs).toBeGreaterThan(0);
    expect(r.retryAfterMs).toBeLessThanOrEqual(HOUR_MS);
  });

  it('超月度兜底 → monthly_cap，且**先于**速率判定（排队也没用，早说早停）', () => { // 待修（适配器）：假 metering.recordUsage 记的事件行不是旧 addUsageEvent 的形状（缺 llm_calls / credits_deducted / billing_period）
    const u = uid();
    recordExtractUsage(u, TIER_ENTITLEMENTS.free.extractChunksMonthly, { billing });
    const r = checkExtractBudget(u, 10, { tier: 'free' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('monthly_cap');
  });

  it('会员窗口更大 —— 同样的用量 free 被限速、pro 放行（升级的体感来源）', () => { // 待修（适配器）：假 metering.recordUsage 记的事件行不是旧 addUsageEvent 的形状（缺 llm_calls / credits_deducted / billing_period）
    const u = uid();
    recordExtractUsage(u, 250, { billing });
    expect(checkExtractBudget(u, 10, { tier: 'free' }).ok).toBe(false);
    expect(checkExtractBudget(u, 10, { tier: 'pro' }).ok).toBe(true);
  });

  it('0 块直接放行（不该为空来源查预算）', () => {
    expect(checkExtractBudget(uid(), 0, { tier: 'free' })).toEqual({ ok: true });
  });

  it('自托管版不设限 —— 算力是运营者自己的', () => {
    process.env.GEDO_EDITION = 'oss';
    const u = uid();
    recordExtractUsage(u, 999_999, { billing });
    expect(checkExtractBudget(u, 10_000, { tier: 'free' })).toEqual({ ok: true });
  });
});
