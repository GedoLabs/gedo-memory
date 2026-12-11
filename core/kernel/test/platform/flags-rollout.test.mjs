// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * flags / rollout / ai-consent / analytics-store：这几个文件 import 时要经 store 子模块（Store 单例按需取、数据目录按 env 解析），
 * 所以 GEDO_DATA_DIR 先设好再动态 import。Store 引擎还没搬到位时 rollout 的 beta 查询按「不在名单」处理（旧代码 try/catch 同一路径）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-platform-flags-'));
process.env.GEDO_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.GEDO_DATA_DIR, { recursive: true });
for (const k of ['FEATURE_SKILLS_V1', 'FEATURE_CALL_MODE', 'FEATURE_SHELL_V3', 'FEATURE_GOALS_EMERGE', 'SHELL_V3_USERS', 'GOALS_EMERGE_USERS', 'GOALS_EMERGE_MODE', 'TASK_CLOSEOUT_USERS', 'TASK_CLOSEOUT_MODE']) delete process.env[k];

const { inRollout, rolloutList, BETA_TOKEN } = await import('../../platform/rollout.mjs');
const Flags = await import('../../platform/flags.mjs');
const AiConsent = await import('../../platform/ai-consent.mjs');
const Analytics = await import('../../platform/analytics-store.mjs');

test('rollout：* / id / 邮箱 / beta（注入判据）/ 空名单', () => {
  assert.equal(BETA_TOKEN, 'beta');
  assert.deepEqual(rolloutList(' A@x.com, u1 ,,beta'), ['a@x.com', 'u1', 'beta']);
  const user = { id: 'U1', email: 'A@x.com' };
  assert.equal(inRollout('*', user), true);
  assert.equal(inRollout('u1', user), true);
  assert.equal(inRollout('a@x.com', user), true);
  assert.equal(inRollout('a@x.com', { id: 'u1' }, { emailOf: () => 'a@x.com' }), true, 'email looked up by id when the list names an email');
  assert.equal(inRollout('a@x.com', { id: 'u1' }), false);
  assert.equal(inRollout('beta', user, { isBeta: () => true }), true);
  assert.equal(inRollout('beta', user, { isBeta: () => false }), false);
  assert.equal(inRollout('beta', user), false, 'default beta lookup degrades to false when the store cannot answer');
  assert.equal(inRollout('', user), false); assert.equal(inRollout(undefined, user), false); assert.equal(inRollout('*', null), false);
});

test('flags：缺省值、逐用户覆盖、名单型开关每次现读 env', () => {
  assert.equal(Flags.isEnabled('FEATURE_SKILLS_V1'), true);
  assert.equal(Flags.isEnabled('FEATURE_CALL_MODE'), false);
  assert.equal(Flags.isEnabled('FEATURE_UNKNOWN'), false);
  Flags.setUserFlag('u9', 'FEATURE_CALL_MODE', true);
  assert.equal(Flags.isEnabled('FEATURE_CALL_MODE', 'u9'), true); assert.equal(Flags.isEnabled('FEATURE_CALL_MODE', 'u8'), false);
  assert.equal(Flags.getAllFlags('u9').FEATURE_CALL_MODE, true); assert.equal(Flags.getAllFlags().FEATURE_CALL_MODE, false);
  const user = { id: 'u1', email: 'a@x.com' };
  assert.equal(Flags.shellV3For(user, {}), false);
  assert.equal(Flags.shellV3For(user, { SHELL_V3_USERS: 'u1' }), true);
  assert.equal(Flags.shellV3For(null, { SHELL_V3_USERS: '*' }), false);
  assert.equal(Flags.roleLooksFor(user, { ROLE_LOOKS_USERS: 'a@x.com' }), true);
  assert.equal(Flags.goalsEmergeMode(user, {}), 'off');
  assert.equal(Flags.goalsEmergeMode(user, { GOALS_EMERGE_USERS: '*' }), 'shadow');
  assert.equal(Flags.goalsEmergeMode(user, { GOALS_EMERGE_USERS: '*', GOALS_EMERGE_MODE: 'on' }), 'on');
  assert.equal(Flags.taskCloseoutMode(user, { TASK_CLOSEOUT_USERS: 'u1' }), 'shadow');
  assert.equal(Flags.taskCloseoutMode(user, { TASK_CLOSEOUT_USERS: 'u1', TASK_CLOSEOUT_MODE: 'ON' }), 'on');
  assert.equal(Flags.taskCloseoutMode(user, { FEATURE_GOALS_EMERGE: 'true' }), 'off', 'closeout only honors the list');
});

test('ai-consent：错误类型与判别是纯的；import 不碰 store', () => {
  const err = new AiConsent.AiConsentRequiredError();
  assert.equal(err.code, 'ai_consent_required'); assert.equal(err.status, 403); assert.equal(err.message, 'ai_consent_required');
  assert.equal(AiConsent.isAiConsentRequiredError(err), true);
  assert.equal(AiConsent.isAiConsentRequiredError({ code: 'ai_consent_required' }), true);
  assert.equal(AiConsent.isAiConsentRequiredError(new Error('x')), false);
  assert.equal(AiConsent.AI_CONSENT_VERSION, 3);
  assert.equal(typeof AiConsent.aiConsentState, 'function');
});

test('analytics-store：按月追加 JSONL 到 <data>/analytics，读回', () => {
  const row = { id: 'ev_1', ts: '2026-11-03T01:02:03.000Z', event: 'landing_view' };
  Analytics.appendAnalyticsEvent(row);
  const file = path.join(process.env.GEDO_DATA_DIR, 'analytics', 'events-2026-11.jsonl');
  assert.ok(fs.existsSync(file));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8').trim()), row);
  const since = Analytics.listAnalyticsEventsSince('2026-11-01T00:00:00.000Z');
  assert.ok(since.some((r) => r.id === 'ev_1'));
});
