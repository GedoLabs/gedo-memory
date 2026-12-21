// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * llm 子模块的 import 冒烟（AGENTS.md 规矩 6）：子进程、干净 env（没有任何 API key、没有 GEDO_DATA_DIR、没有代理变量），
 * `import('../../llm/index.mjs')` 不抛、不建 SDK 客户端、不读密钥；public.json 口径里的符号与第 1 轮加的四个口都在。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import publicSurface from '../../contract/public.json' with { type: 'json' };

const INDEX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'llm', 'index.mjs');

const ADDED = ['stream', 'createStream', 'registerKeyProvider', 'registerLlmTasks', 'listTasks', 'registerStrictSchema', 'strictSchemaFor', 'registerUsageLedger', 'withUsageAttribution', 'meterUsage', 'meterEmbedding'];

test('干净 env 的子进程里 import llm/index.mjs 不抛，且 import 期不建 router / provider', () => {
  const code = `const m = await import(${JSON.stringify(INDEX)}); console.log('EXPORTS ' + JSON.stringify(Object.keys(m).sort()));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 0, `child failed:\n${r.stderr}`);
  const line = r.stdout.split('\n').find((l) => l.startsWith('EXPORTS '));
  assert.ok(line, `no EXPORTS line in stdout:\n${r.stdout}`);
  const names = JSON.parse(line.slice('EXPORTS '.length));
  for (const n of ADDED) assert.ok(names.includes(n), `missing export ${n}`);
  // provider / router 只在构造时打日志；import 期一行都不该有
  assert.ok(!/\[LLMRouter\]|Provider\] |\[image-provider\]/.test(r.stdout + r.stderr), `something was constructed at import time:\n${r.stdout}${r.stderr}`);
});

test('public.json 口径里 llm 子模块的每个具名符号都从 index.mjs 导出', async () => {
  const m = await import('../../llm/index.mjs');
  const missing = [];
  for (const entries of Object.values(publicSurface.submodules.llm.files)) {
    for (const { symbol } of entries) {
      if (symbol === '*' || symbol === 'default') continue;
      if (!(symbol in m)) missing.push(symbol);
    }
  }
  assert.deepEqual(missing, []);
  for (const n of ADDED) assert.equal(typeof m[n], 'function', n);
});

test('index.mjs 之外的入口文件各自也能单独 import（子模块之间没有环把谁拖进 import 期副作用）', async () => {
  for (const f of ['router', 'tasks', 'strict-schemas', 'stream', 'key-provider', 'outbound-guard', 'lanes', 'shadow', 'image.provider', 'provider', 'proxy']) {
    await assert.doesNotReject(() => import(`../../llm/${f}.mjs`), f);
  }
});
