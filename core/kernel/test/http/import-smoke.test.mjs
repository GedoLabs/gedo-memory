// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * http 子模块的 import 冒烟（core/kernel/AGENTS.md 规矩 6）：子进程、干净 env，import 不抛。
 * 另外逐文件各 import 一次——index.mjs 一炸只报第一条，逐文件才看得出坏的是哪一个、是不是别人的子模块。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HTTP_DIR = fileURLToPath(new URL('../../http/', import.meta.url));
const PUBLIC_JSON = fileURLToPath(new URL('../../contract/public.json', import.meta.url));
const FILES = fs.readdirSync(HTTP_DIR).filter((f) => f.endsWith('.mjs')).sort();

/**
 * 干净 env：只留 PATH / HOME，不带 .env、不带任何密钥、cwd 放在临时目录。外加一个临时 GEDO_DATA_DIR——
 * store/data-dir 在 import 期定数据根，没设而 cwd 又不是旧包目录就拒绝（那是它防「在错误的地方另建 data/」的守卫，
 * 不是 http 的事）。import 成功就 exit 0：别赌每个子模块的 timer 都 unref 了。
 */
function importInChild(file) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-http-smoke-'));
  try {
    return spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(file)}); process.exit(0);`], {
      cwd: os.tmpdir(),
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GEDO_DATA_DIR: dataDir },
      encoding: 'utf8',
      timeout: 30_000,
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}
const firstLine = (s) => String(s || '').split('\n').find((l) => l.trim()) || '(no stderr)';

test('http/index.mjs 在干净 env 里 import 不抛（子进程）', () => {
  const r = importInChild(path.join(HTTP_DIR, 'index.mjs'));
  assert.equal(r.status, 0, `index.mjs import 失败：${firstLine(r.stderr)}`);
});

test('http/ 下每个文件单独 import 不抛（定位哪一个坏了）', async (t) => {
  for (const f of FILES) {
    await t.test(f, () => {
      const r = importInChild(path.join(HTTP_DIR, f));
      assert.equal(r.status, 0, `${f}: ${firstLine(r.stderr)}`);
    });
  }
});

test('index.mjs 的导出面 = public.json 的 http 口径 + 搬入后新开的口径（RAW_PAGE_CSP、serve-upload 五件、memoryWriteAllow、announceWrite；静态比对，不依赖别的子模块能不能 import）', () => {
  const src = fs.readFileSync(path.join(HTTP_DIR, 'index.mjs'), 'utf8');
  const exported = new Map();   // symbol → 来源文件
  for (const m of src.matchAll(/export\s*\{([^}]*)\}\s*from\s*'\.\/([^']+)'/g)) {
    for (const raw of m[1].split(',')) {
      const name = raw.trim().split(/\s+as\s+/).pop();
      if (name) exported.set(name, m[2]);
    }
  }
  const files = JSON.parse(fs.readFileSync(PUBLIC_JSON, 'utf8')).submodules.http.files;
  const expected = new Set();
  for (const syms of Object.values(files)) for (const { symbol } of syms) if (symbol !== '*dynamic') expected.add(symbol);
  assert.ok(expected.size >= 40, `public.json 的 http 口径应有几十个符号，拿到 ${expected.size}`);
  const missing = [...expected].filter((s) => !exported.has(s));
  assert.deepEqual(missing, [], `public.json 里有、index.mjs 没导出：${missing.join(', ')}`);
  const extra = [...exported.keys()].filter((s) => !expected.has(s));
  // 口径之外只许多出下面点名的这几处（别的要先加进 public.json）：下沉的 RAW_PAGE_CSP，和 11-10 认领的上传件回发（serve-upload.mjs：avatar / chat 点名的 http.serveUpload）
  const SERVE_UPLOAD = ['PAGE_WRAP_MAX_BYTES', 'createServeUpload', 'createUploadRoutes', 'registerPageWrap', 'uploadDisplayName'];
  // 11-17 阶段 B：skills 换装要 isActiveUpload（壳页判「这个上传件会被当文档直开」，与 serve-upload 同一判据）
  // 12-22：手动写入记忆的按人限速（记忆引擎的两条写入路由用，Free 记忆不设上限之后由它挡脚本）
  assert.deepEqual(extra.sort(), ['RAW_PAGE_CSP', 'announceWrite', 'isActiveUpload', 'memoryWriteAllow', ...SERVE_UPLOAD].sort(), '口径之外只许多出下沉的 RAW_PAGE_CSP、serve-upload 五件、isActiveUpload、memoryWriteAllow 与 announceWrite');
  assert.equal(exported.get('RAW_PAGE_CSP'), 'csp.mjs');
  for (const s of SERVE_UPLOAD) assert.equal(exported.get(s), 'serve-upload.mjs', s);
  // 每个源文件都真的存在
  for (const file of new Set(exported.values())) assert.ok(fs.existsSync(path.join(HTTP_DIR, file)), file);
});
