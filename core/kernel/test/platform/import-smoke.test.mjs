// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * platform 子模块的 import 冒烟（AGENTS.md 规矩 6）：在**真 Node 子进程、干净 env**（只给 PATH / NODE_ENV / GEDO_DATA_DIR）里
 * import 公开面与每一个文件——vitest 会把缺失的具名导出变成 undefined，真 Node 是 SyntaxError；连 redis / 读 .env 这类
 * import 期副作用在这里也会现形（子进程不退出 = 挂着连接）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KERNEL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLATFORM = path.join(KERNEL, 'platform');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-platform-smoke-'));
const cleanEnv = { PATH: process.env.PATH, NODE_ENV: 'test', GEDO_DATA_DIR: path.join(tmp, 'data') };
const href = (p) => pathToFileURL(p).href;

/** 跑一段 ESM 脚本；子进程 30s 不退出算挂住（import 期留了连接 / 定时器）。 */
function runNode(script, { cwd = KERNEL, env = cleanEnv } = {}) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env, encoding: 'utf8', timeout: 30_000 });
  return { ...r, hung: r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM' };
}
/** 子进程用 __RESULT__ 标记交回 JSON（console 可能被 log-guard 接管，所以走 process.stdout.write）。 */
function resultOf(r) {
  const at = String(r.stdout || '').lastIndexOf('__RESULT__');
  assert.ok(at >= 0, `no __RESULT__ in stdout\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  return JSON.parse(r.stdout.slice(at + '__RESULT__'.length));
}

const platformFiles = () => [
  ...fs.readdirSync(PLATFORM).filter((f) => f.endsWith('.mjs')).map((f) => path.join(PLATFORM, f)),
  ...fs.readdirSync(path.join(PLATFORM, 'geo')).filter((f) => f.endsWith('.mjs')).map((f) => path.join(PLATFORM, 'geo', f)),
];

test('platform/index.mjs 在干净 env 的真 Node 子进程里 import 得动、每个导出都有值、进程自己退出', () => {
  const r = runNode(`const ns = await import(${JSON.stringify(href(path.join(PLATFORM, 'index.mjs')))});
const names = Object.keys(ns); const undef = names.filter((n) => ns[n] === undefined);
process.stdout.write('__RESULT__' + JSON.stringify({ count: names.length, undef }));`);
  assert.equal(r.hung, false, 'child did not exit: something in platform keeps the event loop alive at import time');
  assert.doesNotMatch(String(r.stderr), /SyntaxError|ERR_MODULE_NOT_FOUND|does not provide an export named/, r.stderr);
  assert.equal(r.status, 0, r.stderr);
  const out = resultOf(r);
  assert.ok(out.count >= 120, `expected ≥120 exports, got ${out.count}`);
  assert.deepEqual(out.undef, []);
});

test('platform 的每一个文件都能被真 Node 单独装上（含 load-env / log-guard 这两个不在公开面上的）', () => {
  const files = platformFiles();
  assert.ok(files.length >= 40, `expected ≥40 files, got ${files.length}`);
  const r = runNode(`const bad = [];
for (const f of ${JSON.stringify(files.map(href))}) { try { await import(f); } catch (e) { bad.push(f.split('/platform/')[1] + ' :: ' + (e && e.message)); } }
process.stdout.write('__RESULT__' + JSON.stringify({ bad }));`);
  assert.equal(r.hung, false, 'child did not exit');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(resultOf(r).bad, []);
});

test('load-env.mjs 不在 import 期读 .env；显式 loadEnvFile() 才读（规矩 3）', () => {
  const cwd = path.join(tmp, 'envdir');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, '.env'), 'GEDO_PLATFORM_PROBE="from-dotenv"\nANTHROPIC_API_KEY=probe-value-from-dotenv\n');
  const r = runNode(`const m = await import(${JSON.stringify(href(path.join(PLATFORM, 'load-env.mjs')))});
const before = process.env.GEDO_PLATFORM_PROBE ?? null;
const res = m.loadEnvFile();
process.stdout.write('__RESULT__' + JSON.stringify({ before, after: process.env.GEDO_PLATFORM_PROBE ?? null, key: process.env.ANTHROPIC_API_KEY ?? null, loaded: res.loaded }));`,
  // shell 注入的空串在 loadEnvFile 里当作未设，.env 的值才补得进来（旧行为照旧）
  { cwd, env: { ...cleanEnv, ANTHROPIC_API_KEY: '' } });
  assert.equal(r.status, 0, r.stderr);
  const out = resultOf(r);
  assert.equal(out.before, null, 'import alone must not read .env');
  assert.equal(out.after, 'from-dotenv');
  assert.equal(out.key, 'probe-value-from-dotenv');
  assert.equal(out.loaded, true);
});

test('静态面：没有 KERNEL-PORT 标记残留；相对 import 全部落在 core/kernel 内、不碰旧树', () => {
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  const problems = [];
  for (const file of platformFiles()) {
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.includes('KERNEL-PORT')) problems.push(`${path.relative(KERNEL, file)}: KERNEL-PORT mark still present`);
    const src = strip(raw);
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('.')) continue;                       // 第三方包：package.json 管
      const target = path.resolve(path.dirname(file), spec);
      if (!target.startsWith(KERNEL + path.sep)) problems.push(`${path.relative(KERNEL, file)} -> ${spec} escapes core/kernel`);
      else if (!fs.existsSync(target)) problems.push(`${path.relative(KERNEL, file)} -> ${spec} does not exist`);
    }
  }
  assert.deepEqual(problems, []);
});

test('两处反向引用已切到 vault 门面：credential-compensator / upload-blobs 只认 contract/vault-port.mjs', () => {
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  for (const f of ['credential-compensator.mjs', 'upload-blobs.mjs']) {
    const src = strip(fs.readFileSync(path.join(PLATFORM, f), 'utf8'));
    const specs = [...src.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    assert.ok(specs.includes('../contract/vault-port.mjs'), `${f} must import the vault facade; imports: ${specs.join(', ')}`);
    const leaked = specs.filter((s) => /secret-box|vault-uploads|vault-codec|\/vault\.mjs$/.test(s));
    assert.deepEqual(leaked, [], `${f} still imports a sovereignty file`);
    // 门面只许调用时取：顶层不许出现 vaultPort() 的直接求值
    for (const line of src.split('\n')) {
      if (/^(const|let|var)\s.*vaultPort\(\)/.test(line) && !/=>/.test(line)) assert.fail(`${f}: vaultPort() evaluated at import time: ${line.trim()}`);
    }
  }
});
