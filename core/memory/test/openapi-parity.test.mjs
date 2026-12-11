// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * openapi 片段对拍：core/memory/openapi.yaml 要同时对得上两头——
 *   · routes.mjs：片段里每个操作都是真路由，真路由在片段里都有（137 条，一条不多一条不少）；
 *   · 旧树总表：片段由 scripts/openapi.mjs 从总表**逐行照抄**出来，这里现算一遍，
 *     与落盘的那份必须逐字相同（总表或路由一改而片段没重生成 → 红；手改了片段 → 红）。
 * 旧总表不在（旧树退役）时「与现算的相同」那一条跳过，片段从此以自己为准。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { createRealTestHost } from './helpers/real-host.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { createRoutes } from '../routes.mjs';
import { buildFragment, blocksAt, toOpenapiPath, FRAGMENT, MASTER } from '../scripts/openapi.mjs';

let t; let routes;
beforeAll(async () => { t = await createRealTestHost(); routes = createRoutes(t.host).map((r) => ({ method: r.method, path: r.path, auth: r.auth ?? 'user', scope: r.scope ?? null })); });
afterAll(() => { unbindHost(); t?.cleanup(); });

const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
function opsOf(text) {
  const lines = text.split('\n');
  const paths = new Map(blocksAt(lines, 0)).get('paths') ?? [];
  const out = [];
  for (const [p, block] of blocksAt(paths.slice(1), 2)) for (const [k, ls] of blocksAt(block.slice(1), 4)) if (METHODS.includes(k)) out.push({ key: `${k} ${p}`, lines: ls });
  return out;
}

describe('openapi 片段', () => {
  it('片段里的操作与路由表一一对应：137 个，不多不少', () => {
    const ops = opsOf(fs.readFileSync(FRAGMENT, 'utf8')).map((o) => o.key).sort();
    const want = routes.map((r) => `${r.method.toLowerCase()} ${toOpenapiPath(r.path)}`).sort();
    expect(ops).toEqual(want);
    expect(ops).toHaveLength(137);
    expect(new Set(ops).size).toBe(137);
  });

  it.skipIf(!fs.existsSync(MASTER))('与从旧树总表现算出来的逐字相同（node scripts/openapi.mjs 重生成）', () => {
    const f = buildFragment(routes);
    expect(fs.readFileSync(FRAGMENT, 'utf8')).toBe(f.text);
    // 今天总表把记忆的 137 条都写了；哪天多出没写的，片段会给它们标 x-master-missing
    expect(f.missing).toEqual([]);
    expect(f.copied).toHaveLength(137);
  });

  // 鉴权不逐条断言：旧树总表有一批「migrated」操作不写 security（照抄就也不写），鉴权档以 routes.mjs 的 auth 为准（test/routes.test.mjs 守着）
  it('components 里引用到的 schema 都在', () => {
    const text = fs.readFileSync(FRAGMENT, 'utf8');
    const defined = new Set(blocksAt((new Map(blocksAt((new Map(blocksAt(text.split('\n'), 0)).get('components') ?? []).slice(1), 2)).get('schemas') ?? []).slice(1), 4).map(([k]) => k));
    const used = new Set([...text.matchAll(/#\/components\/schemas\/([A-Za-z0-9_]+)/g)].map((m) => m[1]));
    expect([...used].filter((n) => !defined.has(n))).toEqual([]);
  });
});
