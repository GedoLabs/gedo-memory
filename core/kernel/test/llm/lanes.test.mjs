// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 模型三档的纯函数（旧 test/llm-lanes.test.mjs ① 与模型能力表那几条）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LANES, normalizeLane, resolveLane, laneEffort, laneMaxTokens, isDeepLaneConfigured, fastModel,
  supportsForcedToolChoice, supportsEffort, hasPreservedThinking, wantsServerFallback, thinkingOffParam,
  economyContextManagement,
} from '../../llm/lanes.mjs';

const ENV_KEYS = ['ANTHROPIC_DEEP_MODEL', 'ANTHROPIC_DEEP_EFFORT', 'ANTHROPIC_DEEP_MAX_TOKENS', 'ANTHROPIC_STANDARD_EFFORT', 'ANTHROPIC_FAST_MODEL', 'ANTHROPIC_FAST_EFFORT', 'ANTHROPIC_SERVER_FALLBACKS', 'ECONOMY_MODEL', 'ECONOMY_EFFORT', 'ECONOMY_CONTEXT_EDITING'];
function withEnv(patch, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  try {
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, patch);
    return fn();
  } finally {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('深档没配置 → deep 退回 standard；fast 照收；没给 → standard', () => {
  withEnv({}, () => {
    assert.deepEqual([...LANES], ['fast', 'standard', 'deep', 'economy']);
    assert.equal(isDeepLaneConfigured(), false);
    assert.equal(normalizeLane('deep'), 'standard');
    assert.equal(normalizeLane('fast'), 'fast');
    assert.equal(normalizeLane(undefined), 'standard');
    assert.equal(normalizeLane('nonsense'), 'standard');
  });
  withEnv({ ANTHROPIC_DEEP_MODEL: 'claude-opus-5-5' }, () => {
    assert.equal(isDeepLaneConfigured(), true);
    assert.equal(normalizeLane('deep'), 'deep');
  });
});

test('resolveLane：深档已配置 → 模型 / effort medium / 32k；标准档不发 effort；快档 Haiku 5.5 + low；显式 model 不被档位改写', () => {
  withEnv({ ANTHROPIC_DEEP_MODEL: 'claude-opus-5-5' }, () => {
    const deep = resolveLane({ lane: 'deep' }, { model: 'claude-sonnet-5', maxTokens: 4096 });
    assert.deepEqual(deep, { lane: 'deep', model: 'claude-opus-5-5', effort: 'medium', maxTokens: 32000, explicitModel: false });
    const std = resolveLane({}, { model: 'claude-sonnet-5', maxTokens: 4096 });
    assert.deepEqual(std, { lane: 'standard', model: 'claude-sonnet-5', effort: null, maxTokens: 4096, explicitModel: false });
    const fast = resolveLane({ lane: 'fast' }, { model: 'claude-sonnet-5', maxTokens: 4096 });
    assert.deepEqual(fast, { lane: 'fast', model: 'claude-haiku-5-5', effort: 'low', maxTokens: 4096, explicitModel: false });
    const explicit = resolveLane({ lane: 'deep', model: 'claude-haiku-5-5', maxTokens: 300 }, { model: 'claude-sonnet-5', maxTokens: 4096 });
    assert.deepEqual(explicit, { lane: 'deep', model: 'claude-haiku-5-5', effort: null, maxTokens: 300, explicitModel: true });
    assert.equal(laneEffort('deep'), 'medium');
    assert.equal(laneMaxTokens('deep', 4096), 32000);
    assert.equal(laneMaxTokens('standard', 4096), 4096);
  });
  withEnv({ ANTHROPIC_FAST_MODEL: 'claude-haiku-4-5', ANTHROPIC_FAST_EFFORT: 'medium', ANTHROPIC_STANDARD_EFFORT: 'low' }, () => {
    assert.equal(fastModel(), 'claude-haiku-4-5');
    assert.equal(laneEffort('fast'), 'medium');
    assert.equal(laneEffort('standard'), 'low');
  });
});

test('省流档（QUOTA_NO_CLIFF §3.1）：缺省跟快档同一个模型、effort low、max_tokens 跟调用方；ECONOMY_MODEL / ECONOMY_EFFORT 可单独换', () => {
  withEnv({}, () => {
    assert.equal(normalizeLane('economy'), 'economy');
    const eco = resolveLane({ lane: 'economy' }, { model: 'claude-sonnet-5-5', maxTokens: 4096 });
    assert.deepEqual(eco, { lane: 'economy', model: 'claude-haiku-5-5', effort: 'low', maxTokens: 4096, explicitModel: false });
    assert.equal(laneMaxTokens('economy', 4096), 4096);
  });
  withEnv({ ANTHROPIC_FAST_MODEL: 'claude-haiku-4-5' }, () => {
    // 没单独配省流档 → 跟快档走
    assert.equal(resolveLane({ lane: 'economy' }, { model: 'claude-sonnet-5-5' }).model, 'claude-haiku-4-5');
  });
  withEnv({ ANTHROPIC_FAST_MODEL: 'claude-haiku-4-5', ECONOMY_MODEL: 'claude-haiku-5-5', ECONOMY_EFFORT: 'medium' }, () => {
    const eco = resolveLane({ lane: 'economy' }, { model: 'claude-sonnet-5-5', maxTokens: 2048 });
    assert.equal(eco.model, 'claude-haiku-5-5');
    assert.equal(eco.effort, 'medium');
    // 快档不受省流档的配置影响
    assert.equal(resolveLane({ lane: 'fast' }, { model: 'claude-sonnet-5-5' }).model, 'claude-haiku-4-5');
  });
});

test('模型能力表：强制 tool_choice / effort / preserved thinking / 服务端兜底 / 关思考', () => {
  assert.equal(supportsForcedToolChoice('claude-sonnet-5'), true);
  assert.equal(supportsForcedToolChoice('claude-sonnet-5-5'), false);
  assert.equal(supportsForcedToolChoice('claude-opus-5-5'), false);
  assert.equal(supportsForcedToolChoice('claude-fable-5-1'), false);
  assert.equal(supportsEffort('claude-haiku-4-5'), false);
  assert.equal(supportsEffort('claude-haiku-5-5'), true);
  assert.equal(supportsEffort('claude-sonnet-4-5'), false);
  assert.equal(hasPreservedThinking('claude-opus-5-5'), true);
  assert.equal(hasPreservedThinking('claude-sonnet-5-5'), false);
  // 5.6：强制 tool_choice 400；历史校验对所有账号强制，所以 Sonnet 也要声明绑定；思考关不掉
  for (const m of ['claude-sonnet-5-6', 'claude-opus-5-6']) {
    assert.equal(supportsForcedToolChoice(m), false, m);
    assert.equal(hasPreservedThinking(m), true, m);
    assert.equal(supportsEffort(m), true, m);
    assert.equal(thinkingOffParam(m, 'low'), null, m);
    withEnv({}, () => assert.equal(wantsServerFallback(m), true, m));
  }
  withEnv({}, () => {
    assert.equal(wantsServerFallback('claude-sonnet-5-5'), true);
    assert.equal(wantsServerFallback('claude-haiku-5-5'), false);
  });
  withEnv({ ANTHROPIC_SERVER_FALLBACKS: '0' }, () => assert.equal(wantsServerFallback('claude-sonnet-5-5'), false));
  assert.deepEqual(thinkingOffParam('claude-haiku-5-5', 'low'), { type: 'disabled' });
  assert.equal(thinkingOffParam('claude-haiku-5-5', 'xhigh'), null);
  assert.equal(thinkingOffParam('claude-sonnet-5-5', 'low'), null);
  assert.equal(thinkingOffParam('claude-haiku-4-5', 'low'), null);
});

test('省流档上下文清理：ECONOMY_CONTEXT_EDITING=1 且带工具的省流档请求才开，计划 / 步骤类工具不清', () => {
  withEnv({}, () => {
    assert.equal(economyContextManagement('economy', { hasTools: true }), null);
  });
  withEnv({ ECONOMY_CONTEXT_EDITING: '1' }, () => {
    assert.equal(economyContextManagement('standard', { hasTools: true }), null);
    assert.equal(economyContextManagement('economy', { hasTools: false }), null);
    const cm = economyContextManagement('economy', { hasTools: true });
    assert.equal(cm.edits.length, 1);
    const e = cm.edits[0];
    assert.equal(e.type, 'clear_tool_uses_20250919');
    assert.deepEqual(e.trigger, { type: 'input_tokens', value: 80_000 });
    assert.ok(e.exclude_tools.includes('deep_work_step'));
    assert.ok(!e.exclude_tools.includes('web_read'));
  });
});
