// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity 的 import 冒烟（AGENTS.md 规矩 6）：
 *   ① index.mjs 在只有 PATH + JWT_SECRET 的干净 env 里、在子进程里 import 不抛，而且进程自己退出
 *     （import 期不许起 ref 住进程的定时器、不许连网）；
 *   ② 每个文件单独 import 同样成立；被别的子模块还没解决的旧树反向引用挡住的（缺的模块不在 identity 里）
 *     只记录不算错——那是兄弟车道的账；
 *   ③ index.mjs 的再导出与 contract/public.json 点名的 identity 符号一一对应，且每个源文件真有这个导出。
 *
 * Run: cd core/kernel && node --test "test/identity/*.test.mjs"
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IDENTITY_DIR, KERNEL_DIR, identityFiles, importIdentity, isIdentityPath, missingModuleOf, relKernel } from './_support.mjs';

const CLEAN_ENV = { PATH: process.env.PATH, JWT_SECRET: 'test' };

function importInChild(file) {
  const url = pathToFileURL(path.join(IDENTITY_DIR, file)).href;
  return spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)});`], {
    env: CLEAN_ENV, encoding: 'utf8', timeout: 20_000,
  });
}

/** 子进程结果 → 'ok' | { blocked } | { failed } */
function classify(r) {
  if (r.status === 0 && !r.stderr.trim()) return 'ok';
  const info = r.status !== 0 ? missingModuleOf(r.stderr) : null;
  if (info && !isIdentityPath(info.importer)) return { blocked: `${relKernel(info.importer)} → ${relKernel(info.missing)}` };
  return { failed: `exit=${r.status}${r.error ? ` (${r.error.code})` : ''}\n${(r.stderr || r.stdout || '').trim()}` };
}

/** 只经 node:*、npm 包与 identity 自己的文件——今天就必须装得上，没有「被别人挡住」这一说。 */
const SELF_CONTAINED = [
  'crypto.mjs', 'devices.mjs', 'email-code.mjs', 'login-guard.mjs', 'oauth.mjs', 'password-policy.mjs',
  'phone.mjs', 'refresh-cookie.mjs', 'request-user.mjs', 'rules.mjs', 'tokens.mjs', 'totp.mjs',
];

test('identity/index.mjs：干净 env 下子进程 import 不抛、不留输出、自行退出', (t) => {
  const c = classify(importInChild('index.mjs'));
  if (c === 'ok') return;
  if (c.blocked) { t.skip(`被兄弟车道未解决的缺失挡住：${c.blocked}`); return; }
  assert.fail(`identity/index.mjs import 失败：${c.failed}`);
});

test('identity 的每个文件单独 import：不抛、自行退出；被兄弟车道挡住的只记录', (t) => {
  const files = identityFiles();
  for (const must of ['auth.mjs', 'index.mjs', 'mfa.mjs', 'service.mjs', 'session.mjs', ...SELF_CONTAINED]) assert.ok(files.includes(must), must);
  const failed = [];
  const blocked = [];
  for (const f of files) {
    const c = classify(importInChild(f));
    if (c === 'ok') continue;
    if (c.blocked) blocked.push(`${f}（${c.blocked}）`);
    else failed.push(`${f}: ${c.failed}`);
  }
  for (const b of blocked) t.diagnostic(`blocked by sibling lane: ${b}`);
  assert.deepEqual(failed, [], 'identity 自己装不上的文件');
  for (const f of SELF_CONTAINED) assert.ok(!blocked.some((b) => b.startsWith(f)), `${f} 不该被任何人挡住`);
});

test('index.mjs 的再导出 = public.json 点名的 identity 符号（default 除外），且每个源文件真有这个导出', async (t) => {
  const pub = JSON.parse(fs.readFileSync(path.join(KERNEL_DIR, 'contract', 'public.json'), 'utf8'));
  const want = new Set();
  for (const syms of Object.values(pub.submodules.identity.files)) for (const s of syms) if (s.symbol !== 'default') want.add(s.symbol);

  const idx = fs.readFileSync(path.join(IDENTITY_DIR, 'index.mjs'), 'utf8');
  const got = new Map(); // symbol → 源文件
  for (const m of idx.matchAll(/export \{([^}]+)\} from '\.\/([a-z-]+)\.mjs'/g)) {
    for (const n of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      assert.ok(!got.has(n), `index.mjs 重复导出 ${n}`);
      got.set(n, m[2]);
    }
  }
  assert.deepEqual([...got.keys()].sort(), [...want].sort());
  assert.equal(got.size, 98);   // 12-17 +2：requireInviteNow、openRegMaxUsersNow（注册闸每次现读，运营台开关页能改）。12-04 +13：账号封禁 identity/ban.mjs（ACCOUNT_BAN_AND_APPEAL_2026-12）。11-26 +2：currentRequestCountry、setRequestCountry（通话的所在地，COUNTRY_DIFFERENTIATION §2.1）

  // 静态：源文件里有这条导出声明
  for (const [name, file] of got) {
    const src = fs.readFileSync(path.join(IDENTITY_DIR, `${file}.mjs`), 'utf8');
    const declared = new RegExp(`^export (?:async )?(?:function|const|let|class) ${name}\\b`, 'm').test(src)
      || new RegExp(`^export \\{[^}]*\\b${name}\\b[^}]*\\};`, 'm').test(src);
    assert.ok(declared, `${file}.mjs 没有导出 ${name}`);
  }
  // 运行时：装得上的源文件，导出真不是 undefined（vitest 会把缺失的具名导出变成 undefined，真 Node 才报错）
  const byFile = new Map();
  for (const [name, file] of got) byFile.set(file, [...(byFile.get(file) || []), name]);
  for (const [file, names] of byFile) {
    const r = await importIdentity(`${file}.mjs`);
    if (r.blocked) { t.diagnostic(`runtime export check skipped for ${file}.mjs: ${r.blocked}`); continue; }
    for (const n of names) assert.notEqual(typeof r.mod[n], 'undefined', `${file}.mjs 的 ${n} 在运行时是 undefined`);
  }
});
