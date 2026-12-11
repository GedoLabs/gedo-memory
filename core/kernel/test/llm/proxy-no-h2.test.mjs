// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 全内核没有绕开 makeProxyAgent 的裸 ProxyAgent（旧树 test/llm-proxy-no-h2.test.mjs 的内核半边，内核换装 11-03 起）：
 * 本机代理下 H2 队头阻塞，makeProxyAgent 一律 allowH2:false，别处自己 new ProxyAgent 就绕开了它。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('`new ProxyAgent(` 只许出现在 llm/proxy.mjs 里', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'test') walk(p); continue; }
      if (!/\.(mjs|js|ts)$/.test(e.name)) continue;
      if (p.endsWith(path.join('llm', 'proxy.mjs'))) continue;
      if (/new\s+ProxyAgent\s*\(/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(ROOT, p));
    }
  };
  walk(ROOT);
  assert.deepEqual(offenders, [], `这些文件自己建了 ProxyAgent，请改用 makeProxyAgent：\n  ${offenders.join('\n  ')}`);
});
