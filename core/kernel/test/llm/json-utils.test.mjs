// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** parseLLMJson：剥围栏 → 截最外层花括号 → parse；失败抛 502 llm_failed，detail 里不带模型输出（旧 test/log-snippet.test.mjs 那条）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLLMJson } from '../../llm/json-utils.mjs';

// 以 CANARY 开头：Node 只引用输入的前 ~20 字符，金丝雀得排在最前面才证明得了「确实被引用了」
const CANARY = 'CANARY5d41402a-model-output';

test('代码围栏里的 JSON 能解出来', () => {
  assert.deepEqual(parseLLMJson('```json\n{ "a": 1, "b": [1, 2] }\n```'), { a: 1, b: [1, 2] });
});

test('前后带解说文字的 JSON 取最外层花括号区间', () => {
  assert.deepEqual(parseLLMJson('好的，结果如下：{"ok":true,"n":{"x":"}"}} 以上。'), { ok: true, n: { x: '}' } });
});

test('没有 JSON 对象：502 llm_failed', () => {
  assert.throws(() => parseLLMJson('nothing here'), (e) => e.code === 'llm_failed' && e.status === 502 && /no JSON object/.test(e.extra?.detail));
  assert.throws(() => parseLLMJson(''), (e) => e.code === 'llm_failed');
});

test('碎 JSON：detail 说是解析错，且不带模型输出', () => {
  let err;
  try { parseLLMJson(`\`\`\`json\n{ "a": ${CANARY} }\n\`\`\``); } catch (e) { err = e; }
  assert.equal(err?.code, 'llm_failed');
  assert.match(String(err.extra?.detail), /JSON parse/);
  assert.doesNotMatch(String(err.extra?.detail), /CANARY/);
});
