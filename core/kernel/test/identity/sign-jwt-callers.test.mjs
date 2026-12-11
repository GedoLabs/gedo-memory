// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 签 JWT 的调用点登记（旧树 test/auth-token-kinds.test.mjs 的内核半边，内核换装 11-03 起）：多一种 JWT，就多一种可能被别处当成别的东西
 * 接受的令牌。新增调用点之前：用派生密钥签（照 identity/tokens.mjs），别直接用 JWT_SECRET；旧树那边的 NON_SESSION_TOKENS 加一行、三个会话守卫都拒它；再登记到这里。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REGISTERED = [
  'comms/email.service.mjs',   // 退订 token：派生密钥 + scope
  'identity/session.mjs',      // 会话 token：JWT_SECRET 直签，claim 只有 sub / v / c / wv
  'identity/tokens.mjs',       // 登录第二步挑战 / 二次验证：各自派生密钥 + typ，10 分钟
];

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return d.name === 'node_modules' || d.name === 'test' ? [] : walk(p);
    return d.name.endsWith('.mjs') ? [p] : [];
  });
}

test('core/kernel 里签 JWT 的文件与登记表逐条相等', () => {
  const callers = walk(ROOT)
    .filter((f) => /(?<!function )\bsignJwt\s*\(/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(ROOT, f).split(path.sep).join('/'))
    .sort();
  assert.deepEqual(callers, [...REGISTERED].sort(), '签 JWT 的文件变了：先照文件头那三条做完，再改登记表');
});
