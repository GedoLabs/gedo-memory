// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * comms 的 import 冒烟（AGENTS.md 规矩 6）：干净 env 的子进程 import index.mjs 要退出 0，
 * 且 import 期不出网（没有 TCP / TLS / DNS 句柄）；公开面与 contract/public.json 的口径一字不差——
 * 口径里 `*` 的文件（services/email.service.mjs）按「该文件的全部具名导出」展开。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import publicSurface from '../../contract/public.json' with { type: 'json' };

const KERNEL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/** public.json 里的旧树路径 → 内核里的文件（comms 子模块）。 */
const FILE_MAP = {
  'services/email.service.mjs': 'comms/email.service.mjs',
  'lib/sms/verify.mjs': 'comms/sms/verify.mjs',
  'lib/email/client.mjs': 'comms/email/client.mjs',
};

function importInCleanChild(entry, extraFiles = [], extraEnv = {}) {
  const code = `
    const out = { index: null, files: {}, resources: null };
    const ns = await import(${JSON.stringify(path.join(KERNEL, entry))});
    out.index = Object.keys(ns).sort();
    for (const f of ${JSON.stringify(extraFiles)}) out.files[f] = Object.keys(await import(${JSON.stringify(KERNEL + '/')} + f)).sort();
    out.resources = process.getActiveResourcesInfo();
    console.log('__OUT__' + JSON.stringify(out));
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: KERNEL, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH, ...extraEnv },   // 干净 env：没有 .env、没有任何密钥；import 期要什么配置都不该等它
  });
}

test('comms/index.mjs：干净 env 子进程 import 退出 0，import 期不出网', () => {
  const r = importInCleanChild('comms/index.mjs');
  assert.equal(r.status, 0, `child exit ${r.status} (signal ${r.signal})\n${r.stderr}`);
  const out = JSON.parse(r.stdout.split('__OUT__')[1]);
  const net = out.resources.filter((x) => /^(TCP|TLS|GetAddrInfo|Connect)/i.test(x));
  assert.deepEqual(net, [], `import 期出了网：${net.join(', ')}`);
});

test('comms/index.mjs 的导出 = public.json 口径（* 展开成该文件全部具名导出）', () => {
  const files = publicSurface.submodules.comms.files;
  for (const f of Object.keys(files)) assert.ok(FILE_MAP[f], `public.json 里的 ${f} 没有映射到内核文件——补 FILE_MAP`);
  // 这条测的是公开面，不是 env 洁净度：email.service → store/index.mjs → data-dir.mjs 在 import 期要 GEDO_DATA_DIR（store 车道有意为之），
  // 给一个空的临时目录，并顺带断言 import 期没往里写任何东西。
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-comms-smoke-'));
  const r = importInCleanChild('comms/index.mjs', Object.values(FILE_MAP), { GEDO_DATA_DIR: dataDir });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(dataDir), [], 'import 期往数据目录写了东西');
  fs.rmSync(dataDir, { recursive: true, force: true });
  const out = JSON.parse(r.stdout.split('__OUT__')[1]);

  const expected = new Set();
  for (const [oldFile, syms] of Object.entries(files)) {
    for (const { symbol } of syms) {
      if (symbol === '*') for (const k of out.files[FILE_MAP[oldFile]]) expected.add(k);
      else expected.add(symbol);
    }
  }
  const missing = [...expected].filter((k) => !out.index.includes(k));
  const extra = out.index.filter((k) => !expected.has(k));
  assert.deepEqual(missing, [], `公开面缺了口径里的符号：${missing.join(', ')}`);
  assert.deepEqual(extra, [], `公开面多出口径外的符号（要加导出先加进 public.json）：${extra.join(', ')}`);
  assert.ok(expected.size >= 18, `口径至少 18 个符号（16 个 send* + 2 个退订 token + sendEmail + isSmsAvailable），实得 ${expected.size}`);
});
