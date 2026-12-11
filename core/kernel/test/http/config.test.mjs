// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * env 派生的进程级开关：import 期定死（所以先设 env 再 import），resolveRole 与 writerGateDecision 是纯函数。
 * 老家：test/role-config.test.mjs 的两组纯函数用例（真起进程的那组留在旧树）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ENABLE_LLM = 'false';
process.env.ROLE = ' Api ';
const { ENABLE_LLM, ROLE, RUNS_API, RUNS_JOBS, resolveRole, writerGateDecision } = await import('../../http/config.mjs');

test('进程级开关按 import 时的 env 定死：ENABLE_LLM 只有字面 "false" 关；ROLE 去空白、小写；api 角色只服务 HTTP', () => {
  assert.equal(ENABLE_LLM, false);
  assert.equal(ROLE, 'api');
  assert.equal(RUNS_API, true);
  assert.equal(RUNS_JOBS, false);
});

test('resolveRole：缺省 all；大小写与空白容忍；非法值抛错', () => {
  assert.equal(resolveRole({}), 'all');
  assert.equal(resolveRole({ ROLE: ' Worker ' }), 'worker');
  assert.equal(resolveRole({ ROLE: 'api' }), 'api');
  assert.throws(() => resolveRole({ ROLE: 'batch' }), /\[config\] ROLE must be all \| api \| worker \(got "batch"\)/);
});

test('writerGateDecision：json 后端 all 静默，api / worker 允许但告警 last-writer-wins', () => {
  assert.deepEqual(writerGateDecision({ role: 'all', backend: 'json', listenerStatus: 'n/a' }), { ok: true, warn: null });
  const w = writerGateDecision({ role: 'worker', backend: 'json', listenerStatus: 'n/a' });
  assert.equal(w.ok, true);
  assert.match(w.warn, /last-writer-wins/);
});

test('writerGateDecision：pg + 监听在线，任何角色都允许且不告警', () => {
  for (const role of ['all', 'api', 'worker']) {
    assert.deepEqual(writerGateDecision({ role, backend: 'postgres', listenerStatus: 'listening' }), { ok: true, warn: null }, role);
  }
});

test('writerGateDecision：pg + 监听不在线，all 退回单写者并告警；api / worker 拒绝', () => {
  const a = writerGateDecision({ role: 'all', backend: 'postgres', listenerStatus: 'reconnecting' });
  assert.equal(a.ok, true);
  assert.match(a.warn, /单写者/);
  const w = writerGateDecision({ role: 'worker', backend: 'postgres', listenerStatus: 'failed' });
  assert.equal(w.ok, false);
  assert.match(w.warn, /变更监听/);
  assert.equal(writerGateDecision({ role: 'api', backend: 'postgres', listenerStatus: 'off' }).ok, false);
});
