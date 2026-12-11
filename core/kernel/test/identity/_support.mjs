// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity 测试共用的一点点东西（不是测试文件：名字不带 .test.）。
 *   fakeRes / bearerReq   http/respond.mjs 的 sendJson 只调 writeHead / end，这里把状态码、头、JSON 体记下来
 *   withEnv               改几个环境变量跑一段，跑完还原（同步 / 异步都行）
 *   importIdentity        import 一个 identity 文件；若被**别的子模块**还没解决的旧树反向引用挡住
 *                         （ERR_MODULE_NOT_FOUND，且 import 它的不是 identity 自己的文件），回 { blocked }，
 *                         测试据此 skip 并把「谁 → 缺谁」印出来；identity 自己装不上照样抛。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const KERNEL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const IDENTITY_DIR = path.join(KERNEL_DIR, 'identity');

/** identity 目录里的全部 .mjs（含 index.mjs）。 */
export function identityFiles() {
  return fs.readdirSync(IDENTITY_DIR).filter((f) => f.endsWith('.mjs')).sort();
}

export function fakeRes() {
  return {
    status: 0,
    headers: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers || null; },
    end(chunk) { this.body = chunk ? JSON.parse(String(chunk)) : null; },
  };
}

export function bearerReq(token, { method = 'GET', url = '/v1/settings', headers = {} } = {}) {
  return { method, url, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } };
}

export async function withEnv(patch, fn) {
  const saved = Object.fromEntries(Object.keys(patch).map((k) => [k, process.env[k]]));
  const apply = (obj) => { for (const [k, v] of Object.entries(obj)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  apply(patch);
  try { return await fn(); } finally { apply(saved); }
}

/** 换掉 console.warn 跑一段，收集打出来的行（测试里不想看到预期内的告警刷屏）。 */
export async function captureWarn(fn) {
  const lines = [];
  const orig = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  try { const result = await fn(); return { result, lines }; } finally { console.warn = orig; }
}

/** 解析 ERR_MODULE_NOT_FOUND 的文案：缺的是谁、谁在 import 它。认不出回 null。 */
export function missingModuleOf(errOrText) {
  const text = String(errOrText?.message || errOrText || '');
  const m = /Cannot find module '([^']+)' imported from (\S+)/.exec(text);
  return m ? { missing: m[1], importer: m[2] } : null;
}

export function relKernel(p) {
  return path.relative(KERNEL_DIR, String(p).replace(/^file:\/\//, ''));
}

export function isIdentityPath(p) {
  return String(p).replace(/^file:\/\//, '').startsWith(`${IDENTITY_DIR}${path.sep}`);
}

export async function importIdentity(file) {
  const url = pathToFileURL(path.join(IDENTITY_DIR, file)).href;
  try {
    return { mod: await import(url) };
  } catch (e) {
    if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
    const info = missingModuleOf(e);
    if (!info || isIdentityPath(info.importer)) throw e;
    return { blocked: `${relKernel(info.importer)} → ${relKernel(info.missing)}` };
  }
}
