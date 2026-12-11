// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 受保护的出站：在**拨号那一刻**校验要连的地址。
 *
 * 为什么不是「先解析、校验、再 fetch」：fetch 会自己再解析一次，两次之间 DNS 可以换答案（重绑定：第一次给公网、第二次给
 * 169.254.169.254）。12-04 / 05 的探测用过 rbndr.us、1u.ms 这类专门干这个的域名。这里把校验挂在 undici 连接器的解析钩子上：
 * 连的就是判过的那个地址。
 *
 *   · `guardedDispatcher(policy)`：undici Agent。`connect.lookup` 取全部解析结果，任何一个落在禁止段就拒（混着公网与内网答案的
 *     主机名整个拒，不挑一个公网的连——那种解析结果本身就可疑）。主机名本身是 IP 时 net 不走 lookup，连接器在拨号前单独判。
 *   · `guardedFetch(url, init, opts)`：用上面那个 dispatcher 发请求；跳转手动跟（最多 3 跳），每跳重判协议、端口、主机；
 *     不许 https → http 降级；跨源时去掉 authorization / cookie。`init.redirect` 是 'manual' / 'error' 时照调用方的意思。
 *   · 地址与主机名的判定是纯函数，在 ../contract/egress-address.mjs（契约可直接 import，这里再导出一份）。
 *
 * 拒绝时抛 `EgressBlockedError`（code `EGRESS_BLOCKED`，reason `blocked_address` / `self_address_blocked`）；
 * ../contract/egress-error.mjs 把它归成枚举码 `blocked_address`。
 *
 * 配了代理（`proxyUrl`，只有本机开发用，生产不走代理）时拨号在代理那头，解析钩子够不着：先自己解析校验一次再交给代理——
 * 这是尽力而为，挡不住重绑定。生产不设代理，所以生产的边界在解析钩子上。
 *
 * 测试的接缝：调用方可传 `fetchImpl`；没传时，若进程里的全局 fetch 被换过（测试桩）且不是生产，就交给那个桩（不出网，dispatcher 无从谈起）。
 * 生产（NODE_ENV=production）一律走本模块的 undici fetch，不认换过的全局 fetch。
 */

import dns from 'node:dns';
import net from 'node:net';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';
import { makeProxyAgent } from '../llm/proxy.mjs';
import {
  DEFAULT_SELF_HOSTS, addressVerdict, hostnameVerdict, normalizeHostname, parseList, portAllowed,
} from '../contract/egress-address.mjs';

export {
  addressVerdict, hostnameVerdict, isBlockedAddress, isBlockedHostname, classifyAddress, classifyHostname,
  isNonPublicAddress, DEFAULT_SELF_HOSTS, REBIND_SERVICE_SUFFIXES,
} from '../contract/egress-address.mjs';

const MAX_REDIRECTS = 3;
const NATIVE_FETCH = globalThis.fetch;

/** 拨号层的拒绝。 */
export class EgressBlockedError extends Error {
  constructor(reason = 'blocked_address', detail = '') {
    super(`egress blocked (${reason})${detail ? `: ${detail}` : ''}`);
    this.name = 'EgressBlockedError';
    this.code = 'EGRESS_BLOCKED';
    this.reason = reason;
  }
}
export const isEgressBlockedError = (e) => e?.code === 'EGRESS_BLOCKED';

/**
 * 环境变量 → 策略。`EGRESS_SELF_HOSTS`（逗号分隔，`*.x` 匹配子域；没设用缺省）、`EGRESS_SELF_IPS`（生产写服务器公网 IP）。
 * allowPrivate 由调用方按自己的口径给（MCP：非生产放行；网页读取：从不放行）。
 * @param {Record<string, string | undefined>} [env]
 * @param {{ allowPrivate?: boolean }} [extra]
 * @returns {import('../contract/egress-address.mjs').EgressPolicy}
 */
export function egressPolicyFromEnv(env = process.env, extra = {}) {
  const hosts = parseList(env?.EGRESS_SELF_HOSTS);
  return {
    selfHosts: hosts.length ? hosts : [...DEFAULT_SELF_HOSTS],
    selfIps: parseList(env?.EGRESS_SELF_IPS),
    allowPrivate: extra.allowPrivate === true,
    fakeIpResolver: extra.fakeIpResolver === true,
  };
}

const blockedErr = (reason, detail) => new EgressBlockedError(reason, detail);

/**
 * 拨号用的解析钩子：拿全部结果，任何一个不许连就整体拒。net 开着 autoSelectFamily 时按 { all: true } 调、要一组地址；
 * 没开时要单个地址——两种都照答。
 * @param {object} policy
 * @param {Function} [dnsLookup] 缺省 dns.lookup（测试换成假的，把一个正常外观的主机名指到回环上）
 */
export function createGuardedLookup(policy = {}, dnsLookup = dns.lookup) {
  return function guardedLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) };
    const byName = hostnameVerdict(hostname, policy);
    if (byName) { callback(blockedErr(byName, normalizeHostname(hostname))); return; }
    dnsLookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) { callback(err); return; }
      const list = (Array.isArray(addresses) ? addresses : []).filter((a) => a && a.address);
      if (!list.length) { callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' })); return; }
      for (const a of list) {
        const v = addressVerdict(a.address, policy, { resolved: true });
        if (v) { callback(blockedErr(v, `${normalizeHostname(hostname)} → ${a.address}`)); return; }
      }
      if (opts.all) callback(null, list);
      else callback(null, list[0].address, list[0].family ?? (net.isIPv6(list[0].address) ? 6 : 4));
    });
  };
}

/**
 * undici 连接器：IP 字面量拨号前判（net 不为它调 lookup），主机名交给受保护的 lookup。
 * @param {object} policy
 * @param {{ dnsLookup?: Function, connectTimeout?: number }} [opts]
 */
export function createGuardedConnector(policy = {}, { dnsLookup, connectTimeout } = {}) {
  const base = buildConnector({ lookup: createGuardedLookup(policy, dnsLookup), timeout: connectTimeout ?? 10_000, allowH2: false });
  return function guardedConnect(opts, callback) {
    const host = normalizeHostname(opts?.hostname);
    if (net.isIP(host)) {
      const v = addressVerdict(host, policy);
      if (v) { callback(blockedErr(v, host), null); return; }
    } else {
      const v = hostnameVerdict(host, policy);
      if (v) { callback(blockedErr(v, host), null); return; }
    }
    base(opts, callback);
  };
}

const DISPATCHERS = new Map();
const policyKey = (p, extra) => JSON.stringify([
  parseList(p?.selfHosts).sort(), parseList(p?.selfIps).sort(), p?.allowPrivate === true, p?.fakeIpResolver === true, extra,
]);

/**
 * 按策略缓存的 undici Agent（同一策略一份连接池）。一律 HTTP/1.1：长流会堵住同站的其它请求（见 llm/proxy.mjs）。
 * 传了 dnsLookup（测试）时不缓存。
 * @param {object} policy
 * @param {{ dnsLookup?: Function, connectTimeout?: number }} [opts]
 */
export function guardedDispatcher(policy = {}, opts = {}) {
  const make = () => new Agent({ connect: createGuardedConnector(policy, opts), allowH2: false });
  if (opts.dnsLookup) return make();
  const key = policyKey(policy, opts.connectTimeout ?? null);
  let d = DISPATCHERS.get(key);
  if (!d) { d = make(); DISPATCHERS.set(key, d); }
  return d;
}

const proxies = new Map();
function proxyFor(uri) {
  let p = proxies.get(uri);
  if (!p) { p = makeProxyAgent(uri); proxies.set(uri, p); }
  return p;
}

/** 走代理之前自己解析校验一次（尽力而为，见文件头）。 */
async function precheckForProxy(hostname, policy, dnsLookup) {
  const host = normalizeHostname(hostname);
  if (net.isIP(host)) return;
  const lookup = createGuardedLookup(policy, dnsLookup);
  await new Promise((resolve, reject) => lookup(host, { all: true }, (err) => (err ? reject(err) : resolve())));
}

/**
 * 单跳校验：协议、凭据、端口、主机名（IP 字面量按地址判）。不通过抛。
 * @param {URL} url
 * @param {object} policy
 * @param {{ requireHttps?: boolean, allowCredentials?: boolean }} opts
 */
export function assertEgressUrl(url, policy = {}, opts = {}) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw blockedErr('blocked_address', `protocol ${url.protocol}`);
  if (opts.requireHttps && url.protocol !== 'https:') throw blockedErr('blocked_address', 'https required');
  if (!opts.allowCredentials && (url.username || url.password)) throw blockedErr('blocked_address', 'credentials in url');
  if (!portAllowed(url.port)) throw blockedErr('blocked_address', `port ${url.port}`);
  const v = hostnameVerdict(url.hostname, policy);
  if (v) throw blockedErr(v, normalizeHostname(url.hostname));
}

function pickFetch(opts) {
  if (typeof opts.fetchImpl === 'function') return { fetch: opts.fetchImpl, stub: true };
  const g = globalThis.fetch;
  if (g !== NATIVE_FETCH && typeof g === 'function' && process.env.NODE_ENV !== 'production') return { fetch: g, stub: true };
  return { fetch: undiciFetch, stub: false };
}

const REPLAYABLE = (body) => body === undefined || body === null || typeof body === 'string'
  || body instanceof URLSearchParams || ArrayBuffer.isView(body) || body instanceof ArrayBuffer;

function headersObject(h) {
  if (!h) return {};
  if (typeof h.forEach === 'function' && !Array.isArray(h)) { const o = {}; h.forEach((v, k) => { o[k] = v; }); return o; }
  if (Array.isArray(h)) return Object.fromEntries(h);
  return { ...h };
}
const SENSITIVE_ON_CROSS_ORIGIN = ['authorization', 'cookie', 'proxy-authorization'];

/**
 * 受保护的 fetch。
 * @param {string | URL | Request} input
 * @param {RequestInit & { dispatcher?: never }} [init]
 * @param {{ policy?: object, maxRedirects?: number, requireHttps?: boolean, allowCredentials?: boolean,
 *           proxyUrl?: string, dnsLookup?: Function, fetchImpl?: Function, connectTimeout?: number }} [opts]
 *   policy 缺省按 egressPolicyFromEnv(process.env)（不放行内网）；requireHttps：每一跳都只许 https。
 * @returns {Promise<Response>}
 */
export async function guardedFetch(input, init = {}, opts = {}) {
  const policy = opts.policy ?? egressPolicyFromEnv(process.env);
  const maxRedirects = Number.isInteger(opts.maxRedirects) && opts.maxRedirects >= 0 ? opts.maxRedirects : MAX_REDIRECTS;
  const callerRedirect = init?.redirect ?? 'follow';
  const { fetch: doFetch, stub } = pickFetch(opts);

  // Request 对象：拆成 url + init（SDK 一般给字符串或 URL）
  let url;
  let reqInit = { ...(init || {}) };
  if (typeof input === 'object' && input !== null && !(input instanceof URL) && typeof input.url === 'string') {
    url = new URL(input.url);
    reqInit = {
      method: input.method, headers: input.headers, body: input.body ?? undefined, signal: input.signal,
      ...(input.body ? { duplex: 'half' } : {}), ...reqInit,
    };
  } else {
    url = new URL(String(input));
  }
  let method = String(reqInit.method || 'GET').toUpperCase();
  let body = reqInit.body;
  let headers = headersObject(reqInit.headers);
  const startedHttps = url.protocol === 'https:';

  for (let hop = 0; ; hop += 1) {
    assertEgressUrl(url, policy, { requireHttps: opts.requireHttps, allowCredentials: opts.allowCredentials });
    if (hop > 0 && startedHttps && url.protocol !== 'https:') throw blockedErr('blocked_address', 'https → http downgrade');

    const hopInit = { ...reqInit, method, headers, body, redirect: 'manual' };
    if (body === undefined || body === null) delete hopInit.body;
    if (!stub) {
      if (opts.proxyUrl) {
        await precheckForProxy(url.hostname, policy, opts.dnsLookup);
        hopInit.dispatcher = proxyFor(opts.proxyUrl);
      } else {
        hopInit.dispatcher = guardedDispatcher(policy, { dnsLookup: opts.dnsLookup, connectTimeout: opts.connectTimeout });
      }
    }
    const res = await doFetch(url.toString(), hopInit);

    const isRedirect = res.status >= 300 && res.status < 400 && res.status !== 304 && res.headers?.get?.('location');
    if (!isRedirect || callerRedirect === 'manual') return res;
    try { await res.body?.cancel?.(); } catch { /* noop */ }
    if (callerRedirect === 'error') throw Object.assign(new TypeError('redirect not allowed'), { code: 'REDIRECT_NOT_ALLOWED', status: res.status });
    if (hop >= maxRedirects) throw Object.assign(new TypeError('too many redirects'), { code: 'TOO_MANY_REDIRECTS', status: res.status });

    const next = new URL(res.headers.get('location'), url);
    if (next.origin !== url.origin) for (const k of Object.keys(headers)) if (SENSITIVE_ON_CROSS_ORIGIN.includes(k.toLowerCase())) delete headers[k];
    // 303 一律改 GET；301 / 302 对 POST 改 GET（与浏览器一致）；307 / 308 原样重发，正文要能重放
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = method === 'HEAD' ? 'HEAD' : 'GET';
      body = undefined;
      for (const k of Object.keys(headers)) if (/^content-(type|length|encoding|language|location)$/i.test(k)) delete headers[k];
    } else if (!REPLAYABLE(body)) {
      throw Object.assign(new TypeError('cannot replay request body on redirect'), { code: 'REDIRECT_BODY' });
    }
    url = next;
  }
}

/**
 * 给只认「(input, init) => Response」的库（MCP SDK 的 transport、OAuth 发现）用的 fetch：把策略与选项绑进去。
 * @param {() => object} policyFn 每次请求现取策略（开关、环境可在进程里变）
 * @param {object} [opts] 同 guardedFetch 的 opts（不含 policy）
 */
export function makeGuardedFetch(policyFn, opts = {}) {
  return (input, init) => guardedFetch(input, init, { ...opts, policy: policyFn() });
}

/**
 * 登记时的提前检查（A6）：字面判 + 解析一次判全部结果。拨号层才是边界，这里只是让用户当场看到错误。
 * @returns {Promise<{ ok: true } | { ok: false, reason: 'blocked_address' | 'self_address_blocked' | 'dns_failed' | 'invalid_url' }>}
 */
export async function preflightEgressUrl(raw, policy = {}, { dnsLookup = dns.lookup, requireHttps = false } = {}) {
  let url;
  try { url = new URL(String(raw)); } catch { return { ok: false, reason: 'invalid_url' }; }
  try {
    assertEgressUrl(url, policy, { requireHttps, allowCredentials: true });
  } catch (e) {
    return { ok: false, reason: e?.reason || 'blocked_address' };
  }
  const host = normalizeHostname(url.hostname);
  if (net.isIP(host)) return { ok: true };
  const lookup = createGuardedLookup(policy, dnsLookup);
  return new Promise((resolve) => {
    lookup(host, { all: true }, (err) => {
      if (!err) resolve({ ok: true });
      else if (err.code === 'EGRESS_BLOCKED') resolve({ ok: false, reason: err.reason || 'blocked_address' });
      else resolve({ ok: false, reason: 'dns_failed' });
    });
  });
}

/** 测试钩子：清掉缓存的 dispatcher（换了策略的测试之间用）。 */
export async function _resetGuardedDispatchers() {
  const all = [...DISPATCHERS.values(), ...proxies.values()];
  DISPATCHERS.clear(); proxies.clear();
  await Promise.all(all.map((d) => d.close().catch(() => {})));
}
