// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// vitest 会把缺失的 ESM 具名导出变成 undefined，真 Node 是 SyntaxError（记忆笔记 vitest-hides-missing-esm-exports-1021）——
// 所以引擎文件与适配器都在一个真 node 子进程里 import 一遍。
const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(PKG, 'src');
// 迁移账本只在闭源仓里有（开源导出不带 migration/）：没有就跳过对账那一条
const HAS_LEDGER = fs.existsSync(path.join(PKG, 'migration/ledger.json'));
const ledger = HAS_LEDGER ? JSON.parse(fs.readFileSync(path.join(PKG, 'migration/ledger.json'), 'utf8')) : null;
const adapters = HAS_LEDGER ? JSON.parse(fs.readFileSync(path.join(PKG, 'migration/adapters.json'), 'utf8')).adapters : {};
const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
const allSrc = [];
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.mjs')) allSrc.push(path.relative(SRC, p).replaceAll('\\', '/')); } })(SRC);
const code = (f) => fs.readFileSync(path.join(SRC, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
const specs = (f) => [...code(f).matchAll(/(?:from\s+|import\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
const run = (script) => spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: PKG, encoding: 'utf8', timeout: 120_000, env: { ...process.env } });

describe('src loads in real Node', () => {
  it.skipIf(!HAS_LEDGER)('每个引擎文件都有账（166 个；12-22 + memory/episode-page.mjs；12-11 − cloud/engines/inbound-mail.mjs、cloud/routes/inbound-mail.mjs（搬去闭源的 core/cloud/memory）；12-06 + services/source-parsers/social/{chat-text-common,whatsapp,line}.mjs；11-29 + memory/rollups.mjs；11-15 + memory/entity-usage.mjs；11-25 + memory/engines/dimension-confirm.mjs；11-26 + memory/engines/life-conflicts.mjs；11-26 + memory/engines/reason-evidence.mjs、memory/reason-sweep.mjs、memory/annotation-backfill.mjs；11-27 + memory/ask-bank.mjs、memory/asks.service.mjs；11-27 + memory/guess-rules.mjs；11-27 + memory/guess-store.mjs、memory/guess-night.mjs；11-28 + memory/background.mjs；11-28 + memory/relative-time.mjs），每个适配器都在（65 个）', () => {
    expect(Object.keys(ledger.files).length).toBe(166);
    for (const f of Object.keys(adapters)) expect(fs.existsSync(path.join(SRC, f)), f).toBe(true);
  });

  it('引擎文件、适配器、宿主绑定在真 Node 里都能装上（没绑宿主也不炸）', () => {
    const script = allSrc.map((f) => `await import(${JSON.stringify(pathToFileURL(path.join(SRC, f)).href)});`).join('\n') + '\nconsole.log("ok");';
    const r = run(script);
    expect(r.stderr).not.toMatch(/SyntaxError|ERR_MODULE_NOT_FOUND/);
    expect(r.status, r.stderr.slice(0, 2000)).toBe(0);
  });

  it('契约、api、假实现在真 Node 里能装上；真引擎绑上测试台宿主能写能读', () => {
    const u = (p) => JSON.stringify(pathToFileURL(path.join(PKG, p)).href);
    const script = `const C = await import(${u('contract/index.mjs')});
const A = await import(${u('api.mjs')});
const F = await import(${u('contract/fake.mjs')});
const H = await import(${u('test/helpers/real-host.mjs')});
C.assertImplements(F.createFake());
const t = await H.createRealTestHost();
const api = A.createApi(t.host);
C.assertImplements(api);
const { episode } = api['capture.write']({ userId: 'load-u', type: 'important_info', contentRaw: 'hello world', writeOrigin: 'test' });
if (api['episodes.search']('load-u', 'hello')[0]?.id !== episode.id) process.exit(4);
t.cleanup(); console.log('ok');`;
    const r = run(script);
    expect(r.status, r.stderr.slice(0, 2000)).toBe(0);
  });

  it('src 里的相对 import 都落在 src 里（引擎文件或适配器）或内核的公开子模块入口，外部依赖只有 node: 与 package.json 里登记的', () => {
    const deps = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
    const bad = [];
    for (const f of allSrc) {
      for (const spec of specs(f)) {
        if (spec.startsWith('node:')) continue;
        if (spec.startsWith('.')) {
          const t = path.normalize(path.join(path.dirname(path.join(SRC, f)), spec));
          const inPkg = t.startsWith(PKG + path.sep);
          const inSrc = t.startsWith(SRC + path.sep);
          // 只有宿主层（_host/）可以读本包的 contract/；引擎文件与适配器不许出 src
          const hostReadsContract = f.startsWith('_host/') && t.startsWith(path.join(PKG, 'contract') + path.sep);
          // llm 适配器读本包的 llm-tasks.mjs（任务定义表，manifest 也装它）
          const llmTasks = t === path.join(PKG, 'llm-tasks.mjs');
          // 内核纯函数适配器换成再导出（11-16）：只许指内核的公开子模块入口 core/kernel/<子模块>/index.mjs
          const kernelIndex = /^(http|identity|store|llm|jobs|events|notify|comms|vault|platform|db)\/index\.mjs$/.test(path.relative(path.resolve(PKG, '..', 'kernel'), t).split(path.sep).join('/'));
          if (!inSrc && !kernelIndex && !(inPkg && (hostReadsContract || llmTasks))) bad.push(`${f} -> ${spec}`);
          continue;
        }
        const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
        if (!deps.has(name)) {
          // 引擎原样带着的可选依赖：rerank 里 import('node-fetch') 失败就退回 globalThis.fetch
          if (name === 'node-fetch' && f === 'memory/retrieval/rerank.mjs') continue;
          bad.push(`${f} -> ${spec} (not in package.json)`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
