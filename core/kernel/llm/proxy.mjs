// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Shared HTTP-proxy support for LLM providers (Anthropic / OpenAI).
 *
 * Why this exists: in region-restricted networks the providers' official
 * endpoints must be reached through a local proxy (e.g. Clash 127.0.0.1:7897).
 * Node's built-in fetch does NOT read HTTPS_PROXY, so the SDKs connect directly
 * and get 403 "Request not allowed". We inject a proxy only when one is
 * configured, so production (no proxy env) connects directly — unchanged.
 *
 * Critical gotcha #1: you must pass undici's OWN `fetch` together with its
 * `ProxyAgent`. Handing the npm-undici ProxyAgent to Node's built-in fetch
 * throws `UND_ERR_INVALID_ARG (invalid onRequestStart)` on newer Node, because
 * the bundled-undici and npm-undici dispatcher handler interfaces differ
 * (re-verified 2026-09-18 on Node 22.23 / bundled undici 6.28 vs npm undici 8.5).
 *
 * Critical gotcha #2 (the other half of #1): npm-undici's fetch only serialises
 * npm-undici's OWN `FormData`. A body built from the *global* `FormData` class
 * (Node's bundled undici) is stringified to "[object FormData]". The OpenAI SDK
 * builds every multipart upload from the global `FormData` / `File`, and its
 * preflight probes `fetch.Response` with a global FormData to detect exactly
 * this mismatch — so with a bare `undiciFetch` injected, `audio.transcriptions`
 * (the first multipart OpenAI call in this codebase) died with "The provided
 * fetch function does not support file uploads with the current global
 * FormData class" (voice transcription, 2026-09-18). JSON bodies never hit
 * this, which is why chat completions worked behind the proxy for months.
 * `proxyFetch` below repacks a global-FormData body into undici's FormData and
 * advertises the global `Response` class so the SDK preflight passes.
 */

import { fetch as undiciFetch, ProxyAgent, FormData as UndiciFormData } from 'undici';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/** True when the URL points at the local machine (e.g. an Ollama endpoint). */
function isLocalhost(url) {
  if (!url) return false;
  try { return LOCAL_HOSTS.has(new URL(url).hostname); }
  catch { return false; }
}

/**
 * Resolve a proxy URL.
 * Priority: per-provider override env (e.g. ANTHROPIC_PROXY / OPENAI_PROXY,
 * where "off"/"none"/"false" force-disables) → generic HTTPS_PROXY / ALL_PROXY.
 * `configProxyUrl` (when defined) wins over everything — used by tests.
 * Returns null when nothing is configured → caller connects directly.
 */
export function resolveProxyUrl({ explicitEnvVar, configProxyUrl } = {}) {
  if (configProxyUrl !== undefined) {
    const v = String(configProxyUrl).toLowerCase();
    return (v === 'off' || v === 'none' || v === 'false' || !configProxyUrl) ? null : configProxyUrl;
  }
  const explicit = explicitEnvVar ? process.env[explicitEnvVar]?.trim() : '';
  if (explicit) {
    const v = explicit.toLowerCase();
    return (v === 'off' || v === 'none' || v === 'false') ? null : explicit;
  }
  return (
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy ||
    null
  );
}

/**
 * Is `body` a FormData from the global (bundled-undici) realm rather than the
 * npm-undici one? Only that combination needs repacking; if the two classes
 * ever coincide (a polyfilled global) nothing has to change.
 */
function isForeignFormData(body) {
  return typeof FormData === 'function' && body instanceof FormData && !(body instanceof UndiciFormData);
}

/**
 * The fetch we hand to the SDKs when a proxy is configured (gotcha #2 above).
 * Same call signature as `fetch`; the only difference is that a global
 * `FormData` body is repacked into npm-undici's `FormData` before dispatch —
 * npm-undici's `FormData.append` accepts Node's `File`/`Blob` values as-is, so
 * entries are copied verbatim (filename included). Every other body kind
 * (JSON string, bytes, stream, undefined) is passed through untouched.
 */
async function proxyFetch(url, init) {
  if (init && isForeignFormData(init.body)) {
    const repacked = new UndiciFormData();
    for (const [name, value] of init.body) {
      if (typeof value === 'string') repacked.append(name, value);
      else repacked.append(name, value, value.name);
    }
    return undiciFetch(url, { ...init, body: repacked });
  }
  return undiciFetch(url, init);
}
// The OpenAI/Anthropic SDKs decide whether a custom fetch can carry file
// uploads by building `new fetch.Response(new FormData())` and checking it
// doesn't stringify. Advertise the global Response — the class that pairs with
// the global FormData this wrapper accepts. Without this the SDK falls back to
// `(await fetch('data:,')).constructor`, i.e. undici's Response, and refuses.
proxyFetch.Response = globalThis.Response;

/** Mask any credentials in a proxy URL for safe logging (protocol//host only). */
export function maskProxy(url) {
  try { const u = new URL(url); return `${u.protocol}//${u.host}`; }
  catch { return 'configured'; }
}

/**
 * Mutate `clientOpts` to route the SDK through `proxyUrl`, when appropriate.
 * Skips silently when no proxy is configured, or when `baseURL` is localhost
 * (a local Ollama-compatible endpoint must stay direct). Returns true if a
 * proxy was applied.
 */
/**
 * 建一个走代理的连接器。**一律关掉 HTTP/2。**
 *
 * ── 为什么（2026-09-21，一个藏了很久的坑）────────────────────────────────
 * undici 8 默认会协商 HTTP/2。经本机代理（CONNECT 隧道）出去时，同一个目标站的所有请求于是
 * 挤在**同一条** H2 连接上——而只要其中有一条是长时间的流（模型的流式输出就是），后面的请求
 * 就排在它后头干等，等它结束才放行。实测：一条 15 秒的流在跑，三条本该 1 秒的短请求各等了
 * 13–15 秒；`allowH2: false` 之后各走各的连接，三条都是 1 秒（`connections` 调大没用，是 H2 的事）。
 *
 * 后果比看上去大得多：后端所有 Anthropic 请求共用一个连接器，所以**任何一个长的模型流**
 *（深度执行一跑 3 分钟、夜间记忆整理 250 秒）在跑的时候，整个进程的其它模型请求全部串行。
 * 通话首当其冲——它要的是 1 秒内开口：用户说完话，回合排在深度执行后面等了 96 秒，
 * 电话那头只听到几声垫话然后一片安静，挂断之后回复才生成出来。
 *
 * 只影响走代理的环境（本机开发）；生产直连、不经这里。
 */
export function makeProxyAgent(proxyUrl, opts = {}) {
  return new ProxyAgent({ ...opts, uri: proxyUrl, allowH2: false });
}

export function applyProxy(clientOpts, { proxyUrl, baseURL, label }) {
  if (!proxyUrl || isLocalhost(baseURL)) return false;
  try {
    clientOpts.fetch = proxyFetch;
    clientOpts.fetchOptions = { ...(clientOpts.fetchOptions || {}), dispatcher: makeProxyAgent(proxyUrl) };
    console.log(`[${label}] Routing via proxy ${maskProxy(proxyUrl)}`);
    return true;
  } catch (err) {
    console.warn(`[${label}] Proxy init failed (${err.message}); using direct connection`);
    return false;
  }
}

/**
 * 给自己发 HTTP 的调用方（runtime 的转写 / 合成，11-16 点名）一个现成的 fetch：配了代理就是走代理的那一个，没配 / 本机端点回 null（直连）。
 *   proxyFetchFor({ explicitEnvVar: 'OPENAI_PROXY', baseURL, label }) → fetch | null
 * 代理地址的取法与 SDK 那条路同一份（resolveProxyUrl：专用变量 → HTTPS_PROXY / ALL_PROXY；专用变量写 off 关掉）；
 * 连接器按代理地址记住、进程内共用一个（每次新建一个 ProxyAgent 等于每次新开一池连接）；回的 fetch 带上 dispatcher，
 * 全局 FormData 照 proxyFetch 重打包，`.Response` 是全局那个（SDK 的上传自检认它）。
 */
const _agents = new Map();
export function proxyFetchFor({ explicitEnvVar, baseURL, label = 'llm', configProxyUrl } = {}) {
  const proxyUrl = resolveProxyUrl({ explicitEnvVar, configProxyUrl });
  if (!proxyUrl || isLocalhost(baseURL)) return null;
  let agent = _agents.get(proxyUrl);
  if (!agent) {
    try { agent = makeProxyAgent(proxyUrl); }
    catch (err) { console.warn(`[${label}] Proxy init failed (${err.message}); using direct connection`); return null; }
    _agents.set(proxyUrl, agent);
    console.log(`[${label}] Routing via proxy ${maskProxy(proxyUrl)}`);
  }
  const f = (url, init) => proxyFetch(url, { ...(init || {}), dispatcher: agent });
  f.Response = globalThis.Response;
  return f;
}
