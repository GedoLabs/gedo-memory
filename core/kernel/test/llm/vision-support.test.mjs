// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 端点「看不看得见图」的判定：名字表只作缺省、认不出一律 false；环境变量三态（旧 test/chat-attachment-vision.test.mjs 那几条）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { modelSupportsVision, envVisionFlag, resolveVisionFlag } from '../../llm/vision-support.mjs';

test('认得出的视觉模型族', () => {
  for (const m of ['claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-4o', 'gpt-4.1-mini', 'gpt-5.6-luna', 'gpt-6-astra', 'o3-mini', 'qwen2.5-vl:7b', 'qwen3-vl', 'llava:13b', 'gemma3:4b', 'gemini-2.5-pro', 'some-vision-model']) {
    assert.equal(modelSupportsVision(m), true, m);
  }
});

test('认不出的一律 false（漏判只多花一次 cheap 调用，误判会让模型编故事）', () => {
  for (const m of ['qwen3:14b', 'deepseek-chat', 'text-embedding-3-small', 'llama3', 'gpt-oss-120b', '', undefined, null]) {
    assert.equal(modelSupportsVision(m), false, String(m));
  }
});

test('环境变量三态：开 / 关 / 没说；显式 config 优先于环境变量', () => {
  const KEY = '__GEDO_TEST_VISION';
  const saved = process.env[KEY];
  try {
    delete process.env[KEY];
    assert.equal(envVisionFlag(KEY), null);
    assert.equal(resolveVisionFlag(undefined, KEY), null);
    process.env[KEY] = '1';
    assert.equal(resolveVisionFlag(undefined, KEY), true);
    process.env[KEY] = 'off';
    assert.equal(resolveVisionFlag(undefined, KEY), false);
    process.env[KEY] = 'maybe';
    assert.equal(envVisionFlag(KEY), null);
    process.env[KEY] = '   ';
    assert.equal(envVisionFlag(KEY), null);
    process.env[KEY] = '0';
    assert.equal(resolveVisionFlag(true, KEY), true);
    assert.equal(resolveVisionFlag(false, 'NOT_SET_AT_ALL'), false);
    assert.equal(resolveVisionFlag(undefined, undefined), null);
  } finally {
    if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved;
  }
});
