// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * db 的 import 冒烟（AGENTS.md 规矩 6）：干净 env（没有 DATABASE_URL / POSTGRES_*）的子进程 import index.mjs 要退出 0，
 * import 期不建池、不出网；公开面与 contract/public.json 的口径一字不差（今天只有 getPool）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import publicSurface from '../../contract/public.json' with { type: 'json' };

const KERNEL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function importInCleanChild(entry) {
  const code = `
    const ns = await import(${JSON.stringify(path.join(KERNEL, entry))});
    console.log('__OUT__' + JSON.stringify({ index: Object.keys(ns).sort(), resources: process.getActiveResourcesInfo() }));
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: KERNEL, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH },
  });
}

test('db/index.mjs：干净 env 子进程 import 退出 0，import 期不出网', () => {
  const r = importInCleanChild('db/index.mjs');
  assert.equal(r.status, 0, `child exit ${r.status} (signal ${r.signal})\n${r.stderr}`);
  const out = JSON.parse(r.stdout.split('__OUT__')[1]);
  const net = out.resources.filter((x) => /^(TCP|TLS|GetAddrInfo|Connect)/i.test(x));
  assert.deepEqual(net, [], `import 期出了网：${net.join(', ')}`);
});

test('db/index.mjs 的导出 = public.json 口径', () => {
  const expected = new Set();
  for (const syms of Object.values(publicSurface.submodules.db.files)) for (const { symbol } of syms) expected.add(symbol);
  assert.ok(!expected.has('*'), 'db 的口径里不该有 *');
  const r = importInCleanChild('db/index.mjs');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.split('__OUT__')[1]);
  assert.deepEqual(out.index, [...expected].sort());
});

test('旧 repositories 也能在干净 env 里 import（不引业务、不建池）', () => {
  const r = importInCleanChild('db/repositories/index.mjs');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.split('__OUT__')[1]);
  assert.deepEqual(out.index, ['BaseRepository', 'GoalRepository', 'MemoryRepository', 'TaskRepository', 'default', 'getRepositories']);
});
