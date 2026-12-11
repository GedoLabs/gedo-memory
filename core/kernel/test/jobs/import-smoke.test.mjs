// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * jobs 子模块的 import 冒烟（core/kernel/AGENTS.md 规矩 6）：子进程、干净 env、import('../../jobs/index.mjs') 不抛。
 * 顺带钉三件事：公开面齐（public.json 的 jobs 口径 + boss.mjs 的六个）、import 期不落盘、import 期不留 ref 着的定时器
 * ——子进程要能自己退出；留了 ref 定时器它就挂住，execFile 的 timeout 把它杀掉后这条就红。
 * 没有 DATABASE_URL：没人会去连库（pg-boss 只在 getBoss() 时才动态 import）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import publicSurface from '../../contract/public.json' with { type: 'json' };

const run = promisify(execFile);
const INDEX = fileURLToPath(new URL('../../jobs/index.mjs', import.meta.url));
/** boss.mjs 不在 public.json 的口径里：这六个按主会话点名。*/
const BOSS_EXPORTS = ['getQueueMode', 'getBoss', 'scheduleRecurring', 'work', 'sendOnce', 'stopBoss'];

test('干净 env（无 DATABASE_URL）里 import jobs/index.mjs：不抛、导出齐、不落盘、进程能自己退出', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-jobs-smoke-'));
  try {
    // 数据根必须给：store/data-dir 在 import 期解析它，没有就拒起（那是 store 子模块的规矩，不是 jobs 的副作用）
    const env = { PATH: process.env.PATH, GEDO_DATA_DIR: dataDir };
    const script = `const m = await import(${JSON.stringify(pathToFileURL(INDEX).href)}); process.stdout.write(JSON.stringify(Object.keys(m).sort()));`;
    const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', script], { env, cwd: path.dirname(INDEX), timeout: 15_000 });
    assert.equal(stderr, '', 'import 期不该有任何输出');
    const keys = JSON.parse(stdout);
    const expected = new Set(BOSS_EXPORTS);
    for (const syms of Object.values(publicSurface.submodules.jobs.files)) for (const { symbol } of syms) expected.add(symbol);
    for (const s of expected) assert.ok(keys.includes(s), `缺导出 ${s}`);
    assert.deepEqual(fs.readdirSync(dataDir), [], 'import 期不该在数据根里建任何东西（jobs/ 目录到 initJobQueue / 首次入队才建）');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
