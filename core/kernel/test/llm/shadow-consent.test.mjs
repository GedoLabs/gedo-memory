// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** 影子采样的隐私闸：没有单独同意不采、无痕对话一律不采；两样都过才写 data/shadow。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-shadow-'));
process.env.GEDO_DATA_DIR = DIR;
process.env.GEDO_SHADOW_RATE = '1';
delete process.env.LLM_SOVEREIGN_MODE;

const { getLLMRouter } = await import('../../llm/router.mjs');
const { maybeRunShadow } = await import('../../llm/shadow.mjs');

let asked = 0;
const router = getLLMRouter();
router.getProvider = () => ({ chat: async () => { asked += 1; return { content: '影子回复' }; }, describe: () => ({ model: 'fake' }), supportsVision: () => false });
router.getStatus = () => ({ primaryChat: 'anthropic' });

const turn = (over = {}) => ({ userId: 'u1', messages: [{ role: 'user', content: '这段只有我知道' }], prodText: '好的，知道了', ...over });
const written = () => { try { return fs.readdirSync(path.join(DIR, 'shadow')).length; } catch { return 0; } };

test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));

test('没说同意、同意不是明确的 true：不问影子模型，也不落盘', async () => {
  for (const consent of [undefined, false, null, 'yes', 1]) await maybeRunShadow(turn({ consent, memoryMode: 'standard' }));
  assert.equal(asked, 0);
  assert.equal(written(), 0);
});

test('无痕对话：同意过也不采；没说是哪种对话按不采', async () => {
  await maybeRunShadow(turn({ consent: true, memoryMode: 'temporary' }));
  await maybeRunShadow(turn({ consent: true }));
  assert.equal(asked, 0);
  assert.equal(written(), 0);
});

test('同意过的普通对话照采', async () => {
  await maybeRunShadow(turn({ consent: true, memoryMode: 'standard' }));
  assert.equal(asked, 1);
  assert.equal(written(), 1);
});
