// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 内核第 2 轮补的几个门面口（index.mjs）：llm.isSovereignMode / hasProvider / defaultModelOf、http.fetch、
 * 合同目录的共用常量与内核各处是同一个对象、off 垫片的 rmSync / rmdirSync、cron 缺省时区。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-round2-'));
process.env.GEDO_DATA_DIR = dir;
delete process.env.GEDO_SOVEREIGN_MODE;

const { createKernel } = await import('../../index.mjs');
const { useOffVaultPort, vaultPort } = await import('../../contract/vault-port.mjs');
const shapes = await import('../../contract/shapes.mjs');
const twin = await import('../../llm/twin.provider.mjs');
const { createJobBinder } = await import('../../jobs/binder.mjs');

test('llm 的三个窄口：断供开关现读环境；端点有无与缺省模型不抛', async () => {
  const k = await createKernel({ requireDataDir: false });
  assert.equal(k.llm.isSovereignMode(), false);
  process.env.GEDO_SOVEREIGN_MODE = 'on';
  try { assert.equal(k.llm.isSovereignMode(), true); } finally { delete process.env.GEDO_SOVEREIGN_MODE; }
  assert.equal(typeof k.llm.hasProvider('anthropic'), 'boolean');
  assert.equal(k.llm.hasProvider('no-such-endpoint'), false);
  assert.equal(k.llm.defaultModelOf('no-such-endpoint'), null);
  const m = k.llm.defaultModelOf('anthropic');
  assert.ok(m === null || typeof m === 'string');
});

test('http.fetch 就是全局 fetch 的转发（测试里换掉全局的它跟着换）', async () => {
  const k = await createKernel({ requireDataDir: false });
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => ({ url, method: init?.method });
  try { assert.deepEqual(await k.http.fetch('https://api.example.test/x', { method: 'POST' }), { url: 'https://api.example.test/x', method: 'POST' }); }
  finally { globalThis.fetch = real; }
});

test('合同目录的共用常量：内核日志、twin 端点用的就是那一份；内核的 twinEndpointConfig 缺省读 process.env', () => {
  assert.equal(twin.ADAPTER_NAME_RE, shapes.ADAPTER_NAME_RE);
  assert.ok(shapes.ADAPTER_NAME_RE.test('twin-0123abcd-ef01-v3'));
  assert.ok(!shapes.ADAPTER_NAME_RE.test('twin-short-v3'));
  assert.ok(shapes.ID_SHAPE.test('account.wipe.done'));
  assert.ok(!shapes.ID_SHAPE.test('有中文'));
  process.env.TWIN_LLM_BASE_URL = 'http://twin.test/v1'; process.env.TWIN_LLM_API_KEY = 'k';
  try {
    assert.equal(twin.twinEndpointConfig().configured, true);
    assert.equal(shapes.twinEndpointConfig().configured, false, '合同那一份不给 env 不读 process.env');
  } finally { delete process.env.TWIN_LLM_BASE_URL; delete process.env.TWIN_LLM_API_KEY; }
});

test('整目录删除是可选挂点：合同里登记了名字；off 缺省刻意不给（调用方按 typeof 判，走逐个文件删的降级路）', async () => {
  const { VAULT_HOOKS_OPTIONAL } = await import('../../contract/vault-port.mjs');
  assert.deepEqual(VAULT_HOOKS_OPTIONAL.sealFs, ['rmSync', 'rmdirSync']);
  await useOffVaultPort();
  assert.equal(typeof vaultPort().seal.fs.rmSync, 'undefined');
});

test('没写时区的 cron 按 SCHEDULER_TZ 登记；任务自己写了的照它', async () => {
  const seen = [];
  const binder = createJobBinder({ scheduler: { register: async (name, _e, _r, opts) => { seen.push([name, opts]); return { mode: 'node-cron' }; } }, env: { SCHEDULER_TZ: 'Asia/Singapore' } });
  binder.bind([{ name: 'a', schedule: '0 3 * * *', run() {} }, { name: 'b', schedule: '0 3 * * *', timezone: 'UTC', run() {} }]);
  await binder.ready();
  assert.deepEqual(seen, [['a', { timezone: 'Asia/Singapore' }], ['b', { timezone: 'UTC' }]]);
  const none = []; const b2 = createJobBinder({ scheduler: { register: async (n, _e, _r, o) => { none.push(o); return { mode: 'node-cron' }; } }, env: {} });
  b2.bind([{ name: 'c', schedule: '0 3 * * *', run() {} }]); await b2.ready();
  assert.deepEqual(none, [{}]);
});

test('数据层句柄带钟：真引擎的 s.now 与 platform.clock 是同一个钟（config.clock 可换）；测试台的内存引擎跟着假钟走', async () => {
  let t = Date.parse('2026-12-22T00:00:00.000Z');
  const k = await createKernel({ requireDataDir: false, config: { clock: { now: () => t } } });
  const s = k.store.scoped('clock-probe', { probe_rows: { ownerKey: 'user_id', seal: 'plain' } });
  assert.equal(s.now(), t);
  assert.equal(k.platform.clock.now(), t);
  t += 1000;
  assert.equal(s.now(), t, '换了钟，句柄现读');
  assert.equal(k.platform.clock.iso(), '2026-12-22T00:00:01.000Z');
  const wall = await createKernel({ requireDataDir: false });
  assert.ok(Math.abs(wall.store.scoped('clock-probe', {}).now() - Date.now()) < 1000, '不给 config.clock 就是墙钟');

  const { createFakeKernel } = await import('../../../testkit/fake-kernel.mjs');
  const fk = createFakeKernel({ now: Date.parse('2026-11-03T00:00:00Z') });
  const fs2 = fk.store.scoped('clock-probe', { probe_rows: { ownerKey: 'user_id', seal: 'plain' } });
  assert.equal(fs2.now(), fk.platform.clock.now());
  fk.platform.clock.advance(5);
  assert.equal(fs2.now(), Date.parse('2026-11-03T00:00:00.005Z'));
});

test('阶段 B 给 skills 的口（11-17）：llm.isAvailable 回布尔、不抛；rawMessages 没有这家 / 不支持原样请求时回 null，有时只交三个函数；events 与 http 入口多导出四个名字', async () => {
  const k = await createKernel({ requireDataDir: false });
  assert.equal(typeof k.llm.isAvailable(), 'boolean');
  assert.equal(k.llm.rawMessages('no-such-endpoint'), null);
  const raw = k.llm.rawMessages();
  if (raw !== null) assert.deepEqual(Object.keys(raw).sort(), ['describe', 'isDirect', 'messagesRaw']);
  const ev = await import('../../events/index.mjs');
  assert.ok(ev.JOB_PHASES.includes('needs_you'));
  assert.ok(ev.JOB_FAIL_REASONS.includes('quota'));
  assert.ok(ev.TERMINAL_JOB_PHASES.every((p) => ev.JOB_PHASES.includes(p)));
  const http = await import('../../http/index.mjs');
  assert.equal(typeof http.isActiveUpload, 'function');
});

test('阶段 B 给 chat 的口（11-17）：llm.chatSupportsVision 回布尔、不抛；jobs.getQueuePosition 是函数', async () => {
  const k = await createKernel({ requireDataDir: false });
  assert.equal(typeof k.llm.chatSupportsVision(), 'boolean');
  assert.equal(typeof k.jobs.getQueuePosition, 'function');
});
