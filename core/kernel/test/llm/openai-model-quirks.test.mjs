// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * OpenAI 模型参数怪癖垫片（旧 test/openai-model-quirks.test.mjs 改写成 node:test）。
 * 起因是一个活的、静默的生产缺陷：cheap 车道的 gpt-5.6-luna 对 max_tokens 与 temperature:0.7 都 400，
 * runTask 的路由 fallback 把错误吞掉，23 个首选 cheap 的任务一直静默回落到 primary。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyModelQuirks, usesCompletionTokens, usesFixedTemperature, toolsNeedNoReasoning,
  learnFromError, learnQuirk, _resetLearned,
} from '../../llm/openai-model-quirks.mjs';

const quiet = (fn) => { const w = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = w; } };

test('按模型名判定：gpt-4o 老参数；gpt-5 / gpt-6 / o 系换 max_completion_tokens 且省略 temperature；大小写空格无关', () => {
  _resetLearned();
  assert.deepEqual(applyModelQuirks('gpt-4o', 4096, 0.7), { max_tokens: 4096, temperature: 0.7 });
  assert.deepEqual(applyModelQuirks('gpt-5.6-luna', 4096, 0.7), { max_completion_tokens: 4096 });
  assert.deepEqual(applyModelQuirks('gpt-6-sol', 4096, 0.7), { max_completion_tokens: 4096 });
  assert.equal(usesCompletionTokens('o3-mini'), true);
  assert.equal(usesFixedTemperature('o1'), true);
  assert.deepEqual(applyModelQuirks('o3-mini', 100, 0.2), { max_completion_tokens: 100 });
  assert.equal(usesCompletionTokens('  GPT-5.6-Luna '), true);
  assert.deepEqual(applyModelQuirks('gpt-4o', undefined, undefined), {});
});

test('从错误文本自学：两句 400 各学一条；已学过的返回 false；无关的 400 不当怪癖；按模型隔离', () => {
  _resetLearned();
  quiet(() => {
    const m = 'mystery-v9';
    assert.equal(usesCompletionTokens(m), false);
    assert.equal(learnFromError(m, new Error("400 Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.")), true);
    assert.deepEqual(applyModelQuirks(m, 100, 0.7), { max_completion_tokens: 100, temperature: 0.7 });
    assert.equal(learnFromError(m, new Error("400 Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.")), true);
    assert.deepEqual(applyModelQuirks(m, 100, 0.7), { max_completion_tokens: 100 });
    const err = new Error("Use 'max_completion_tokens' instead.");
    assert.equal(learnFromError('fresh-model', err), true);
    assert.equal(learnFromError('fresh-model', err), false);
    assert.equal(learnFromError('gpt-4o', new Error('400 Invalid value for messages[0].role')), false);
    assert.equal(learnFromError('gpt-4o', new Error('404 model not found')), false);
    learnQuirk('model-a', 'completion_tokens');
    assert.equal(usesCompletionTokens('model-a'), true);
    assert.equal(usesCompletionTokens('model-b'), false);
    assert.equal(learnQuirk('', 'completion_tokens'), false);
  });
});

test('带工具时关推理：gpt-5.6 / gpt-6-sol / gpt-6-luna 显式 reasoning_effort none；astra / 6.1 sol 不加；不带工具不动', () => {
  _resetLearned();
  assert.deepEqual(applyModelQuirks('gpt-5.6-terra', 4096, 0.7, { tools: true }), { max_completion_tokens: 4096, reasoning_effort: 'none' });
  assert.deepEqual(applyModelQuirks('gpt-6-luna', 512, 0.2, { tools: true }), { max_completion_tokens: 512, reasoning_effort: 'none' });
  assert.deepEqual(applyModelQuirks('gpt-6-luna', 512, 0.2), { max_completion_tokens: 512 });
  assert.equal(toolsNeedNoReasoning('gpt-6-astra'), false);
  assert.equal(toolsNeedNoReasoning('gpt-6.1-sol'), false);
  assert.deepEqual(applyModelQuirks('gpt-5.6-terra', 4096, 0.7, { tools: false }), { max_completion_tokens: 4096 });
  assert.deepEqual(applyModelQuirks('gpt-4o', 4096, 0.7, { tools: true }), { max_tokens: 4096, temperature: 0.7 });
  quiet(() => {
    const m = 'gpt-7-mystery';
    assert.equal(learnFromError(m, new Error("400 Function tools with reasoning_effort are not supported for gpt-7-mystery in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.")), true);
    assert.deepEqual(applyModelQuirks(m, 100, 0.7, { tools: true }), { max_tokens: 100, temperature: 0.7, reasoning_effort: 'none' });
    assert.equal(learnFromError(m, new Error("set reasoning_effort to 'none'")), false);
  });
});

test('任务声明 noThink 时关推理（标题任务在 luna 上被推理吃光 token）', () => {
  _resetLearned();
  assert.deepEqual(applyModelQuirks('gpt-5.6-luna', 50, 0.3, { noThink: true }), { max_completion_tokens: 50, reasoning_effort: 'none' });
  assert.deepEqual(applyModelQuirks('gpt-5.6-luna', 50, 0.3, { noThink: false }), { max_completion_tokens: 50 });
  assert.deepEqual(applyModelQuirks('gpt-4o', 50, 0.3, { noThink: true }), { max_tokens: 50, temperature: 0.3 });
});
