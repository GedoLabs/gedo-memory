// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPERATIONS, ERRORS, DIRECT_CONSUMERS, DROPPED_STORE_PARAM, assertImplements } from '../contract/index.mjs';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { STATIC_OPS } from '../ops/static.mjs';
import { createApi, BUILT } from '../api.mjs';
import { createFake, FAKE_OPERATIONS } from '../contract/fake.mjs';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 迁移账本只在闭源仓里有（开源导出不带 migration/）：没有就不对账
const LEDGER = path.join(PKG, 'migration/ledger.json');
const ledger = fs.existsSync(LEDGER) ? JSON.parse(fs.readFileSync(LEDGER, 'utf8')) : null;

describe('api objects', () => {
  it('static 操作给的就是 src/ 里那一份，名字对得上旧名', async () => {
    const statics = Object.entries(OPERATIONS).filter(([, o]) => o.binding === 'static');
    expect(Object.keys(STATIC_OPS).sort()).toEqual(statics.map(([n]) => n).sort());
    for (const [name, op] of statics) {
      if (ledger) expect(ledger.files[op.file], `${name}: ${op.file} must be in the ledger`).toBeTruthy();
      const mod = await import(path.join(PKG, 'src', op.file));
      expect(STATIC_OPS[name], name).toBe(mod[op.legacy]);
    }
  });

  it('createApi：整个契约都建好了，装在测试台宿主上实现完整、static 的就是 src/ 那一份', async () => {
    const t = await createRealTestHost();
    try {
      const api = createApi(t.host);
      expect(BUILT.length).toBe(Object.keys(OPERATIONS).length);
      expect(() => assertImplements(api, 'real')).not.toThrow();
      for (const name of Object.keys(STATIC_OPS)) expect(api[name], name).toBe(STATIC_OPS[name]);
    } finally { unbindHost(); t.cleanup(); }
  });

  it('createApi 不给宿主就拒', () => {
    expect(() => createApi()).toThrow(/host is required/);
  });

  it('去掉 store 参数的那 5 个：契约签名不带 store（contract/signatures.mjs）', async () => {
    const t = await createRealTestHost();
    try {
      const api = createApi(t.host);
      for (const name of Object.keys(DROPPED_STORE_PARAM)) expect(typeof api[name], name).toBe('function');
      const r = api['capture.write']({ userId: 'sig-u', type: 'important_info', contentRaw: '不用递 store', writeOrigin: 'test' });
      expect(r.episode?.id).toBeTruthy();
      expect(api['tier.coldBudgetFor']('sig-u', {})).toBeDefined();
    } finally { unbindHost(); t.cleanup(); }
  });

  it('createFake 实现了整个契约（函数都是函数、常量都有值）', () => {
    expect(() => assertImplements(createFake(), 'fake')).not.toThrow();
  });

  it('假实现覆盖的有状态操作都是 engine 绑定；没覆盖的点名报 NOT_IN_FAKE', () => {
    const fake = createFake();
    for (const name of FAKE_OPERATIONS) expect(OPERATIONS[name]?.binding, name).toBe('engine');
    const uncovered = Object.entries(OPERATIONS).find(([n, o]) => o.binding === 'engine' && o.kind === 'function' && !FAKE_OPERATIONS.includes(n));
    expect(() => fake[uncovered[0]]()).toThrow(expect.objectContaining({ code: ERRORS.NOT_IN_FAKE }));
  });

  it('被两个以上上层模块直接用的有状态函数，假实现必须覆盖', () => {
    const direct = new Set(DIRECT_CONSUMERS.filter((m) => m !== 'app'));
    const need = Object.entries(OPERATIONS)
      .filter(([, o]) => o.binding === 'engine' && o.kind === 'function' && o.consumers.filter((c) => direct.has(c)).length >= 2)
      .map(([n]) => n);
    expect(need.filter((n) => !FAKE_OPERATIONS.includes(n))).toEqual([]);
  });

  it('connect 按 share.forKey 调（core/blocks/connect/api.mjs）', () => {
    expect(OPERATIONS['share.forKey']?.legacy).toBe('shareForKey');
    expect(createFake()['share.forKey']('u1', null)).toMatchObject({ preset: 'all' });
  });

  it('contract/ 只 import 自己（fake.mjs 例外）——与守卫 core-contract-self-contained 同口径', () => {
    const dir = path.join(PKG, 'contract');
    const bad = [];
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mjs') && x !== 'fake.mjs')) {
      const s = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
      for (const m of s.matchAll(/(?:from\s+|import\(\s*)['"]([^'"]+)['"]/g)) {
        const spec = m[1];
        if (spec.startsWith('node:')) continue;
        const ok = spec.startsWith('./') || /^@gedo\/kernel\/contract/.test(spec) || /core\/kernel\/contract\//.test(path.resolve(dir, spec));
        if (!ok) bad.push(`${f} -> ${spec}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
