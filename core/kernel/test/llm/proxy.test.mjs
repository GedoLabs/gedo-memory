// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 经代理出去的请求一律 HTTP/1.1（旧 test/llm-proxy-no-h2.test.mjs，仓库规矩）：
 *   ① makeProxyAgent 造出来的连接器确实关了 H2；
 *   ② llm/ 里没有绕开它的裸 `new ProxyAgent(`。
 * 另：applyProxy 对 localhost 端点不走代理；resolveProxyUrl 认 off / none / false 与配置优先。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeProxyAgent, applyProxy, resolveProxyUrl, maskProxy, proxyFetchFor } from '../../llm/proxy.mjs';

const LLM_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'llm');

/** undici 把选项收在内部属性上；不猜名字，把对象图里出现过的 allowH2 都找出来（见旧测试的判据）。 */
function allowH2ValuesOf(agent) {
  const seen = new Set();
  const found = [];
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || seen.has(o) || depth > 4) return;
    seen.add(o);
    for (const k of [...Object.getOwnPropertyNames(o), ...Object.getOwnPropertySymbols(o)]) {
      let v;
      try { v = o[k]; } catch { continue; }
      if (String(k).includes('allowH2')) found.push(v);
      if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(agent, 0);
  return found;
}

test('makeProxyAgent 关掉了 HTTP/2', async () => {
  const agent = makeProxyAgent('http://127.0.0.1:9');
  try {
    const values = allowH2ValuesOf(agent);
    assert.ok(values.length > 0, '在连接器里找不到 allowH2 —— undici 的内部结构变了，这条测试要跟着改');
    assert.ok(values.some((v) => v === false) && !values.some((v) => v === true), `allowH2 = ${JSON.stringify(values)}`);
  } finally {
    await agent.close().catch(() => {});
  }
});

test('llm/ 里没有裸 new ProxyAgent(（只许 proxy.mjs 的 makeProxyAgent 建）', () => {
  const offenders = [];
  for (const f of fs.readdirSync(LLM_DIR)) {
    if (!f.endsWith('.mjs') || f === 'proxy.mjs') continue;
    const text = fs.readFileSync(path.join(LLM_DIR, f), 'utf8');
    if (/new\s+ProxyAgent\s*\(/.test(text)) offenders.push(f);
  }
  assert.deepEqual(offenders, []);
  const proxySrc = fs.readFileSync(path.join(LLM_DIR, 'proxy.mjs'), 'utf8');
  assert.match(proxySrc, /new ProxyAgent\(\{[^}]*allowH2: false/);
});

test('applyProxy：没代理 / localhost 端点不动 clientOpts；有代理装上 fetch 与 dispatcher', () => {
  const quiet = console.log; console.log = () => {};
  try {
    const a = {};
    assert.equal(applyProxy(a, { proxyUrl: null, baseURL: undefined, label: 't' }), false);
    assert.deepEqual(a, {});
    const b = {};
    assert.equal(applyProxy(b, { proxyUrl: 'http://127.0.0.1:7897', baseURL: 'http://localhost:11434/v1', label: 't' }), false);
    assert.deepEqual(b, {});
    const c = {};
    assert.equal(applyProxy(c, { proxyUrl: 'http://127.0.0.1:7897', baseURL: undefined, label: 't' }), true);
    assert.equal(typeof c.fetch, 'function');
    assert.ok(c.fetchOptions?.dispatcher);
    const vals = allowH2ValuesOf(c.fetchOptions.dispatcher);
    assert.ok(vals.some((v) => v === false) && !vals.some((v) => v === true));
  } finally { console.log = quiet; }
});

test('resolveProxyUrl：配置优先（off/none/false 关），再专用 env，再通用 env；maskProxy 不带凭据', () => {
  const KEYS = ['__T_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  try {
    for (const k of KEYS) delete process.env[k];
    assert.equal(resolveProxyUrl({ explicitEnvVar: '__T_PROXY' }), null);
    assert.equal(resolveProxyUrl({ configProxyUrl: 'off' }), null);
    assert.equal(resolveProxyUrl({ configProxyUrl: 'http://p:1' }), 'http://p:1');
    process.env.HTTPS_PROXY = 'http://g:2';
    assert.equal(resolveProxyUrl({ explicitEnvVar: '__T_PROXY' }), 'http://g:2');
    process.env.__T_PROXY = 'none';
    assert.equal(resolveProxyUrl({ explicitEnvVar: '__T_PROXY' }), null);
    process.env.__T_PROXY = 'http://e:3';
    assert.equal(resolveProxyUrl({ explicitEnvVar: '__T_PROXY' }), 'http://e:3');
    assert.equal(maskProxy('http://user:pass@host:7897'), 'http://host:7897');
    assert.equal(maskProxy('garbage'), 'configured');
  } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

test('proxyFetchFor：没配代理 / 本机端点回 null；配了回带 dispatcher 的 fetch，同一代理地址共用一个连接器', async () => {
  const quiet = (fn) => { const a = console.log; console.log = () => {}; try { return fn(); } finally { console.log = a; } };
  assert.equal(proxyFetchFor({ configProxyUrl: 'off', baseURL: 'https://api.openai.com/v1' }), null);
  assert.equal(proxyFetchFor({ configProxyUrl: 'http://127.0.0.1:9', baseURL: 'http://localhost:11434/v1' }), null);
  const f1 = quiet(() => proxyFetchFor({ configProxyUrl: 'http://127.0.0.1:9', baseURL: 'https://api.openai.com/v1', label: 't' }));
  assert.equal(typeof f1, 'function');
  assert.equal(f1.Response, globalThis.Response);
  // 发出去会连 127.0.0.1:9（拒连）：要的是它真走了代理连接器而不是直连目标站
  await assert.rejects(() => f1('https://api.openai.com/v1/models'));
  const f2 = quiet(() => proxyFetchFor({ configProxyUrl: 'http://127.0.0.1:9', baseURL: 'https://api.openai.com/v1' }));
  assert.notEqual(f1, f2);
});
