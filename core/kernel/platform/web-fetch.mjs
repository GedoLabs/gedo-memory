// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 公网网页抓取（来源导入用），带 SSRF 防护：
 *   - 仅 http/https，禁 URL 内嵌凭据
 *   - 主机名 DNS 解析后逐个校验：私网/环回/链路本地/CGNAT/元数据段一律拒绝
 *   - 重定向手动跟进（≤3 跳），每一跳重新校验
 *   - 15s 超时；响应流式读取，超 5MB 截断（正文足够，防拖库）
 *   - content-type 白名单：html / 纯文本 / markdown / json / xhtml
 *
 * 12-06 起（SSRF 计划第 1b 批第 6 步）：拨号走 ./guarded-egress.mjs 的受保护 dispatcher——解析钩子在连接那一刻再判一次，
 * 连的就是判过的地址，原来「校验与连接之间的 DNS 重绑定窗口」关上了；本站（EGRESS_SELF_HOSTS / EGRESS_SELF_IPS）也拒。
 * 下面的 assertPublicHost 留着做提前检查（错误码照旧，调用方与测试不用改）。地址段判定统一转调 ../contract/egress-address.mjs。
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import { isNonPublicAddress, isFakeIpV4, hostnameVerdict, addressVerdict } from '../contract/egress-address.mjs';
import { egressPolicyFromEnv, guardedFetch } from './guarded-egress.mjs';

const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const CONTENT_TYPE_ALLOW = /^(text\/(html|plain|markdown|x-markdown)|application\/(json|xhtml\+xml))\b/i;
/**
 * 我们的服务器去读别人的网页时自报的身份。
 * 产品名 GedoBot —— robots.txt 里认的就是它（lib/robots.mjs）；后面是给站长看的说明页。
 * 导入网址、读页、盯着都用这一个：站长要限制我们，只需要认这一个名字。
 */
export const GEDO_BOT_UA = 'Mozilla/5.0 (compatible; GedoBot/1.0; +https://gedo.ai/help/web-reading)';
const UA = GEDO_BOT_UA;

function err(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const isBenchmarkV4 = (ip) => isFakeIpV4(ip);   // 198.18.0.0/15（fake-ip 模式下按解析来源放行，见 assertPublicHost）

// Clash/Surge 等本机代理的 fake-ip 模式：解析器把一切域名映射到 198.18.0.0/15
// 占位段，真实连接由代理按域名转发。此时按 IP 判 SSRF 会误伤所有域名导入。
// 启动后首次抓取时用公网金丝雀域名探测一次：金丝雀也落在 198.18/15 ⇒ 解析器是
// fake-ip 模式 ⇒ 「域名解析出的」198.18/15 视为公网（环回/RFC1918/链路本地依旧硬拦，
// fake-ip 池不会用这些段）；字面 IP 直填 198.18.x 仍然拒绝。
// 正常部署（无 fake-ip）金丝雀返回真实公网 IP ⇒ 198.18/15 保持拦截。
let fakeIpDnsMode = null; // null=未探测
async function resolverUsesFakeIp() {
  if (fakeIpDnsMode !== null) return fakeIpDnsMode;
  try {
    const addrs = await dns.lookup('example.com', { all: true, verbatim: true });
    fakeIpDnsMode = addrs.some((a) => isBenchmarkV4(a.address));
  } catch {
    fakeIpDnsMode = false;
  }
  return fakeIpDnsMode;
}

/**
 * 私网 / 环回 / 链路本地 / CGNAT / 文档与基准测试段 / 组播与保留（字面 IP）。A2A 推送回程也用这一份（src/a2a/push.mjs）。
 * 12-06 起转调 contract/egress-address.mjs（与 connect 的 address-guard、拨号层同一份口径；多认了 NAT64 / 6to4 内嵌、文档段、2001:db8::/32）。
 */
export function isPrivateIp(ip) {
  return isNonPublicAddress(ip);
}

/** 主机名解析后逐个校验；不通过抛 `SSRF_BLOCKED` / `DNS_FAILED`。A2A 推送回程发出去之前也过这一道。 */
export async function assertPublicHost(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, '');
  // 主机名本身就判得死的（元数据短名、通配 DNS 服务、本站、localhost 一族）不用解析
  if (!net.isIP(bare) && hostnameVerdict(bare, egressPolicyFromEnv(process.env))) throw err('目标地址不允许（内网/保留段/本站）', 'SSRF_BLOCKED');
  if (net.isIP(bare)) {
    if (addressVerdict(bare, egressPolicyFromEnv(process.env))) throw err('目标地址不允许（内网/保留段/本站）', 'SSRF_BLOCKED');
    // 字面 IP：一律按严格名单拦（fake-ip 豁免只给"域名解析出的"地址）
    if (isPrivateIp(bare)) throw err('目标地址不允许（内网/保留段）', 'SSRF_BLOCKED');
    return;
  }
  let addrs;
  try {
    addrs = await dns.lookup(bare, { all: true, verbatim: true });
  } catch {
    throw err('域名解析失败', 'DNS_FAILED');
  }
  if (!addrs.length) throw err('域名无解析结果', 'DNS_FAILED');
  for (const { address } of addrs) {
    if (!isPrivateIp(address)) continue;
    // benchmark 段且解析器处于 fake-ip 模式 → 放行（真实连接由本机代理按域名转发）
    if (isBenchmarkV4(address) && await resolverUsesFakeIp()) continue;
    throw err('目标地址不允许（内网/保留段）', 'SSRF_BLOCKED');
  }
}

/**
 * @param {string} rawUrl
 * @param {{ userAgent?: string, maxRedirects?: number, maxBytes?: number, timeoutMs?: number,
 *           accept?: string, truncate?: boolean, allowContentTypes?: RegExp }} [opts]
 *   `userAgent`：缺省就是 GEDO_BOT_UA；留着这个参数只为调用方能显式写明。
 *   其余几项给「不是网页」的调用方用（授权服务器取客户端元数据文档：不跟跳转、64KB、5 秒；
 *   订阅源要收 xml，换一张内容类型白名单）。
 *   `truncate: false` 时超长直接报错而不是截断——JSON 截一半比没有更糟。
 * @returns {Promise<{ content: string, contentType: string, finalUrl: string, truncated: boolean }>}
 *          目标回了非 2xx 时抛出的错误带 `status`（robots.txt 要分得清 404 与 5xx）
 */
export async function fetchPublicUrl(rawUrl, opts = {}) {
  const maxRedirects = Number.isInteger(opts.maxRedirects) && opts.maxRedirects >= 0 ? opts.maxRedirects : MAX_REDIRECTS;
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_BYTES;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : TIMEOUT_MS;
  let url;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    throw err('URL 无效', 'BAD_URL');
  }
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw err('仅支持 http/https', 'BAD_URL');
    if (url.username || url.password) throw err('URL 不允许内嵌凭据', 'BAD_URL');
    await assertPublicHost(url.hostname);

    let res;
    try {
      // 拨号层再判一次（受保护的 dispatcher）：上面那次解析与这次连接之间 DNS 换了答案也连不到内网。跳转仍由本函数逐跳处理。
      res = await guardedFetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'user-agent': opts.userAgent || UA,
          accept: opts.accept || 'text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.8,*/*;q=0.1',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8,ja;q=0.7',
        },
      }, { policy: { ...egressPolicyFromEnv(process.env), fakeIpResolver: await resolverUsesFakeIp() } });
    } catch (e) {
      if (e?.code === 'EGRESS_BLOCKED' || e?.cause?.code === 'EGRESS_BLOCKED') throw err('目标地址不允许（内网/保留段/本站）', 'SSRF_BLOCKED');
      throw err(`抓取失败: ${e?.message || e}`, e?.name === 'TimeoutError' ? 'FETCH_TIMEOUT' : 'FETCH_FAILED');
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      try { await res.body?.cancel(); } catch { /* noop */ }
      if (!loc || hop === maxRedirects) throw err('重定向过多或缺少目标', 'FETCH_FAILED');
      url = new URL(loc, url); // 相对跳转解析后，下一轮重新过 SSRF 校验
      continue;
    }
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* noop */ }
      throw Object.assign(err(`目标返回 ${res.status}`, 'FETCH_FAILED'), { status: res.status });
    }
    const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    // 调用方可以换一张白名单（订阅源要收 xml：source-parsers/social/blog-feed.mjs）。
    const allow = opts.allowContentTypes instanceof RegExp ? opts.allowContentTypes : CONTENT_TYPE_ALLOW;
    if (contentType && !allow.test(contentType)) {
      try { await res.body?.cancel(); } catch { /* noop */ }
      throw err(`不支持的内容类型 ${contentType}`, 'UNSUPPORTED_CONTENT_TYPE');
    }

    // 流式读，超限截断（保留已读部分——博客正文一般在前面）
    const reader = res.body?.getReader();
    if (!reader) throw err('响应无内容', 'FETCH_FAILED');
    const parts = [];
    let total = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* noop */ }
        if (opts.truncate === false) throw err(`响应超过 ${maxBytes} 字节`, 'TOO_LARGE');
        parts.push(value.subarray(0, value.byteLength - (total - maxBytes)));
        truncated = true;
        break;
      }
      parts.push(value);
    }
    const content = Buffer.concat(parts.map((p) => Buffer.from(p))).toString('utf8');
    return { content, contentType: contentType || 'text/html', finalUrl: url.toString(), truncated };
  }
  throw err('重定向过多', 'FETCH_FAILED');
}
