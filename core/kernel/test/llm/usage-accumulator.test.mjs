// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 真实用量的归一化与累加（旧 test/usage-accounting.test.mjs 的归一 / 合并 / 累加三组）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage, mergeWithinCall, createUsageAccumulator } from '../../llm/usage-accumulator.mjs';

test('Anthropic：input_tokens 已不含缓存，三项各归各位；1 小时档写入单列', () => {
  assert.deepEqual(
    normalizeUsage({ input_tokens: 120, output_tokens: 400, cache_read_input_tokens: 6200, cache_creation_input_tokens: 300 }),
    { inputTokens: 120, outputTokens: 400, cacheReadTokens: 6200, cacheWriteTokens: 300 },
  );
  const n = normalizeUsage({ input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 300, cache_creation: { ephemeral_1h_input_tokens: 300 } });
  assert.equal(n.cacheWrite1hTokens, 300);
});

test('OpenAI：prompt_tokens 含缓存，减出来才不重复计；不为负', () => {
  const n = normalizeUsage({ prompt_tokens: 7000, completion_tokens: 250, prompt_tokens_details: { cached_tokens: 6800 } });
  assert.equal(n.inputTokens, 200);
  assert.equal(n.cacheReadTokens, 6800);
  assert.equal(n.outputTokens, 250);
  assert.equal(n.cacheWriteTokens, 0);
  assert.equal(normalizeUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 500 } }).inputTokens, 0);
});

test('缺字段 / 非对象一律归零，不抛', () => {
  assert.deepEqual(normalizeUsage(null), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.equal(normalizeUsage({ input_tokens: 'x' }).inputTokens, 0);
  assert.equal(normalizeUsage('nonsense').outputTokens, 0);
});

test('单次调用内按字段取大（Anthropic 分 message_start / message_delta 两回吐）', () => {
  const start = normalizeUsage({ input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 6200 });
  const delta = normalizeUsage({ output_tokens: 480 });
  assert.deepEqual(mergeWithinCall(start, delta), { inputTokens: 120, outputTokens: 480, cacheReadTokens: 6200, cacheWriteTokens: 0 });
  assert.equal(mergeWithinCall({ ...start, cacheWrite1hTokens: 5 }, delta).cacheWrite1hTokens, 5);
});

test('跨轮累加器：多轮相加、normalized 不二次归一、model 记最后一次、hasData', () => {
  const acc = createUsageAccumulator();
  assert.equal(acc.hasData(), false);
  acc.add({ type: 'text', text: 'hi' });
  assert.equal(acc.hasData(), false);
  acc.add({ type: 'usage', normalized: true, provider: 'anthropic', model: 'claude-sonnet-5-5', usage: { inputTokens: 120, outputTokens: 300, cacheReadTokens: 6200, cacheWriteTokens: 0 } });
  acc.add({ type: 'usage', normalized: true, provider: 'anthropic', model: 'claude-sonnet-5-5', usage: { inputTokens: 80, outputTokens: 150, cacheReadTokens: 6200, cacheWriteTokens: 0 } });
  // 未归一的（OpenAI 形状）过 normalizeUsage
  acc.add({ type: 'usage', provider: 'openai', model: 'gpt-6-sol', usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 40 } } });
  const s = acc.snapshot();
  assert.equal(s.inputTokens, 260);
  assert.equal(s.outputTokens, 500);
  assert.equal(s.cacheReadTokens, 12440);
  assert.equal(s.calls, 3);
  assert.equal(s.model, 'gpt-6-sol');
  assert.equal(s.provider, 'openai');
  assert.equal(acc.hasData(), true);
});

test('normalized 的 usage 不得二次归一化（那会静默归零）', () => {
  const acc = createUsageAccumulator();
  acc.add({ type: 'usage', normalized: true, model: 'm', provider: 'anthropic', usage: { inputTokens: 500, outputTokens: 900, cacheReadTokens: 6200, cacheWriteTokens: 0 } });
  assert.equal(acc.snapshot().inputTokens, 500);
  assert.equal(acc.snapshot().outputTokens, 900);
});

test('逐次分账：最大提示、过 100K 的那几次单列、最后一次的大小（QUOTA_NO_CLIFF §3.1.1）', () => {
  const acc = createUsageAccumulator();
  const call = (inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, extra = {}) => acc.add({
    type: 'usage', normalized: true, provider: 'anthropic', model: 'claude-haiku-5-5',
    usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, ...extra },
  });
  // 三次都在线下、合计 12 万：不该有任何一次算「过线」
  call(10, 30_000, 10_000, 500);
  call(10, 40_000, 0, 600);
  call(10, 40_000, 0, 700);
  let s = acc.snapshot();
  assert.equal(s.calls, 3);
  assert.equal(s.maxPromptTokens, 40_010);
  assert.equal(s.longCalls, 0);
  assert.equal(s.long, undefined);
  assert.deepEqual(s.last, { promptTokens: 40_010, outputTokens: 700 });
  // 第四次真过线：只有它进 long
  call(20, 90_000, 15_000, 800, { cacheWrite1hTokens: 15_000 });
  s = acc.snapshot();
  assert.equal(s.longCalls, 1);
  assert.equal(s.maxPromptTokens, 105_020);
  assert.deepEqual(s.long, { inputTokens: 20, outputTokens: 800, cacheReadTokens: 90_000, cacheWriteTokens: 15_000, cacheWrite1hTokens: 15_000 });
  assert.deepEqual(s.last, { promptTokens: 105_020, outputTokens: 800 });
  // 合计照旧
  assert.equal(s.cacheReadTokens, 200_000);
  // 正好 100K 不算过线（「超过」才换价卡）
  const edge = createUsageAccumulator();
  edge.add({ type: 'usage', normalized: true, usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 100_000, cacheWriteTokens: 0 } });
  assert.equal(edge.snapshot().longCalls, 0);
});
