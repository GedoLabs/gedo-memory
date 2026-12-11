// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * events 子模块的 import 冒烟（AGENTS.md 规矩 6）：
 *   ① 干净 env 的子进程里 import('events/index.mjs') 不抛，public.json 口径里的符号一个不少；
 *   ② events/ 下每个文件只 import node:* 与内核内文件——不 import 任何模块、不 import 旧树（规矩 1 的本地形态）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KERNEL = path.resolve(HERE, '..', '..');
const EVENTS_DIR = path.join(KERNEL, 'events');
const publicSurface = JSON.parse(fs.readFileSync(path.join(KERNEL, 'contract', 'public.json'), 'utf8'));

describe('events · import 冒烟', () => {
  it('干净 env 的子进程里 import 不抛，导出齐全', () => {
    const script = `const m = await import(${JSON.stringify(path.join(EVENTS_DIR, 'index.mjs'))}); process.stdout.write(JSON.stringify(Object.keys(m)));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20_000 });
    const exported = new Set(JSON.parse(out));
    // public.json 口径（实测别的模块今天拿走的符号）一个不少
    const wanted = Object.values(publicSurface.submodules.events.files).flat().map((e) => e.symbol).filter((s) => s !== '*');
    assert.ok(wanted.length >= 10, `public.json events 口径像是空的（${wanted.length} 个）`);
    for (const s of wanted) assert.ok(exported.has(s), `public.json 口径里的 ${s} 没有导出`);
    // 第 1 轮新定的契约面
    for (const s of ['emit', 'on', 'off', 'LIVE_EVENTS', 'LIVE_FRAME_EVENTS', 'assertLiveEventPayload', 'checkLiveEventPayload', 'userEventStats']) assert.ok(exported.has(s), `${s} 没有导出`);
  });

  it('events/ 下的文件只 import node:* 与内核内文件', () => {
    const files = fs.readdirSync(EVENTS_DIR).filter((f) => f.endsWith('.mjs'));
    assert.deepEqual(files.sort(), ['index.mjs', 'live-bus.mjs', 'live-contract.mjs', 'user-events.service.mjs']);
    for (const f of files) {
      const src = fs.readFileSync(path.join(EVENTS_DIR, f), 'utf8');
      assert.ok(!/KERNEL-PORT/.test(src), `${f} 还留着 KERNEL-PORT 标记`);
      for (const m of src.matchAll(/^\s*(?:import|export)\s[^;]*?\sfrom\s+'([^']+)'/gm)) {
        const spec = m[1];
        if (spec.startsWith('node:')) continue;
        assert.ok(spec.startsWith('.'), `${f} import 了裸包 ${spec}（events 应是零依赖）`);
        const target = path.resolve(EVENTS_DIR, spec);
        assert.ok(target.startsWith(KERNEL + path.sep), `${f} import 越出内核：${spec}`);
        assert.ok(!/\/(services|blocks|memory|runtime)\//.test(target.slice(KERNEL.length)), `${f} import 了模块或旧树：${spec}`);
        assert.ok(fs.existsSync(target), `${f} import 的 ${spec} 不存在`);
      }
    }
  });
});
