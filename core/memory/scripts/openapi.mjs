#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 生成 / 核对本模块的 openapi 片段：
 *   node scripts/openapi.mjs            # 重写 openapi.yaml
 *   node scripts/openapi.mjs --check    # 只比，不写；有出入 exit 1
 * 路由清单的真相源是 routes.mjs（六组 118 条）。旧树总表 里有的操作**逐行照抄**（缩进、键序、
 * 措辞、块内注释一个字不改，顺序照总表）——旧树还在发版，总表那份是在外客户端与一致性闸认的口径，片段与它不能有两份说法。
 * 总表没写的操作按一行流式写法补上、标 `x-master-missing: true`（合成总表时是新增，不盖总表的东西；补进总表后去掉标记改成照抄）。
 * components：照抄的块 $ref 到的 schemas（连同它们再引的）与 securitySchemes 原样带上。
 * 零依赖的文本切块（不用 YAML 解析器）：顶层键第 0 列、路径键第 2 列、操作键第 4 列，更深的行归上一个键。
 * 导出 buildFragment() 给 test/openapi-parity.test.mjs 用（片段必须等于现算出来的这一份）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FRAGMENT = path.join(PKG, 'openapi.yaml');
export const MASTER = path.resolve(PKG, '..', '..', 'services', 'backend-api', 'openapi.yaml');
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
const indentOf = (l) => l.length - l.trimStart().length;
const keyOf = (l) => { const m = /^\s*('[^']*'|"[^"]*"|[^\s#'"][^:]*?):(?:\s|$)/.exec(l); return m ? m[1].replace(/^['"]|['"]$/g, '') : null; };

/** 缩进恰为 indent 的 `键:` 行开一块，更深的行归它；块尾的空行与同级注释不算。回 [键, 行[]][]（保序）。 */
export function blocksAt(lines, indent) {
  const out = []; let cur = null; let blanks = [];
  for (const line of lines) {
    if (line.trim() === '') { if (cur) blanks.push(line); continue; }
    const ind = indentOf(line);
    if (ind > indent) { if (cur) { cur[1].push(...blanks, line); blanks = []; } continue; }
    cur = null; blanks = [];
    if (ind === indent && !line.trimStart().startsWith('#')) { const k = keyOf(line); if (k !== null) { cur = [k, [line]]; out.push(cur); } }
  }
  return out;
}

export const toOpenapiPath = (p) => p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

/** routes：[{ method, path, auth, scope? }]（routes.mjs 的结果）。回片段全文。 */
export function buildFragment(routes, masterText = fs.existsSync(MASTER) ? fs.readFileSync(MASTER, 'utf8') : '') {
  const lines = masterText.replace(/\r\n/g, '\n').split('\n');
  const top = new Map(blocksAt(lines, 0));
  const masterPaths = blocksAt((top.get('paths') ?? []).slice(1), 2);
  const want = new Map();   // openapi 路径 → Map(method → route)
  for (const r of routes) { const p = toOpenapiPath(r.path); if (!want.has(p)) want.set(p, new Map()); want.get(p).set(r.method.toLowerCase(), r); }

  const out = []; const copied = []; const missing = []; const refs = new Set();
  const noteRefs = (ls) => { for (const l of ls) for (const m of l.matchAll(/#\/components\/schemas\/([A-Za-z0-9_]+)/g)) refs.add(m[1]); };
  // ① 总表里有的：按总表的路径顺序、操作顺序照抄；路径级的 parameters 等（不是 method 的第 4 列键）一并带上
  for (const [p, block] of masterPaths) {
    if (!want.has(p)) continue;
    const ops = blocksAt(block.slice(1), 4);
    const mine = ops.filter(([k]) => !METHODS.includes(k) || want.get(p).has(k));
    if (!mine.some(([k]) => METHODS.includes(k))) continue;
    out.push(block[0]);
    for (const [k, ls] of mine) { out.push(...ls); noteRefs(ls); if (METHODS.includes(k)) { copied.push(`${k} ${p}`); want.get(p).delete(k); } }
  }
  // ② 总表没写的：补一行流式写法
  const rest = [...want.entries()].filter(([, m]) => m.size).sort(([a], [b]) => a.localeCompare(b));
  if (rest.length) out.push('', '  # ── 旧树总表没写的操作（x-master-missing）：补进总表之后去掉标记、改成逐行照抄 ──');
  for (const [p, m] of rest) {
    out.push(`  ${p}:`);
    const params = [...p.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((x) => `{ name: ${x[1]}, in: path, required: true, schema: { type: string } }`);
    for (const k of METHODS) {
      const r = m.get(k); if (!r) continue;
      missing.push(`${k} ${p}`);
      const sec = r.auth === 'public' ? '' : ', security: [{ bearerAuth: [] }]';
      const scope = r.scope ? `, x-pat-scope: ${r.scope}` : '';
      out.push(`    ${k}: { tags: [Memory], summary: '${k.toUpperCase()} ${p}', x-master-missing: true${scope}${params.length ? `, parameters: [${params.join(', ')}]` : ''}${sec}, responses: { '200': { description: OK } } }`);
    }
  }
  // ③ components：照抄的块引用到的 schemas（递归）+ bearerAuth
  const comp = new Map(blocksAt((top.get('components') ?? []).slice(1), 2));
  const schemas = new Map(blocksAt((comp.get('schemas') ?? []).slice(1), 4));
  const need = new Set(); const queue = [...refs];
  while (queue.length) { const n = queue.pop(); if (need.has(n) || !schemas.has(n)) continue; need.add(n); for (const l of schemas.get(n)) for (const mm of l.matchAll(/#\/components\/schemas\/([A-Za-z0-9_]+)/g)) queue.push(mm[1]); }
  const sec = new Map(blocksAt((comp.get('securitySchemes') ?? []).slice(1), 4));
  const head = [
    '# core/memory/openapi.yaml · 记忆（memory）的接口片段 —— 由 scripts/openapi.mjs 生成，别手改（改了 test/openapi-parity 会红）。',
    '# 路由清单的真相源是 routes.mjs；旧树总表里有的操作逐行照抄，没有的标 x-master-missing。合成总表时只取 paths 与 components。',
    `# ${copied.length + missing.length} 个操作：照抄 ${copied.length}，总表没写 ${missing.length}。`,
    'openapi: 3.0.3',
    'info:',
    '  title: GEDO.AI Backend API · memory',
    '  version: 0.1.0',
    "  description: 'Gedo Memory: episodes, capture inbox, entities, sources and collections, knowledge, profile and engines, export / import, and the memory-as-a-service API.'",
    'paths:',
  ];
  const tail = ['components:', '  securitySchemes:', ...(sec.get('bearerAuth') ?? ['    bearerAuth:', '      type: http', '      scheme: bearer'])];
  if (need.size) { tail.push('  schemas:'); for (const [n, ls] of schemas) if (need.has(n)) tail.push(...ls); }
  return { text: [...head, ...out, ...tail, ''].join('\n'), copied, missing, schemas: [...need] };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // 路由表要一个宿主才拼得出来：借测试用的那个宿主（test/helpers/real-host.mjs：假内核 + 假端口；只取 method / path / auth，不调任何路由）
  process.env.GEDO_DATA_DIR ||= fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'gedo-memory-openapi-'));
  const [{ createRealTestHost }, { createRoutes }, { unbindHost }] = await Promise.all([import('../test/helpers/real-host.mjs'), import('../routes.mjs'), import('../src/_host/binding.mjs')]);
  const t = await createRealTestHost();
  const routes = createRoutes(t.host).map((r) => ({ method: r.method, path: r.path, auth: r.auth ?? 'user', scope: r.scope ?? null }));
  unbindHost();
  const f = buildFragment(routes);
  if (process.argv.includes('--check')) {
    const cur = fs.existsSync(FRAGMENT) ? fs.readFileSync(FRAGMENT, 'utf8') : '';
    if (cur !== f.text) { console.error('openapi.yaml 与现算的不一致：node scripts/openapi.mjs 重生成'); process.exit(1); }
    console.log(`openapi --check: 一致（照抄 ${f.copied.length}，总表没写 ${f.missing.length}）`);
  } else {
    fs.writeFileSync(FRAGMENT, f.text);
    console.log(`openapi.yaml：${f.copied.length + f.missing.length} 个操作（照抄 ${f.copied.length}，总表没写 ${f.missing.length}：${f.missing.slice(0, 8).join('、')}${f.missing.length > 8 ? ' …' : ''}），schemas ${f.schemas.length}`);
  }
  process.exit(0);
}
