// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 用户给的地址能不能从后端连过去：地址段与主机名的判定。
 * 纯函数，零依赖（连 node: 内置都不用）：旧树、新树、各模块的契约都能直接 import。拨号那一半在 ../platform/guarded-egress.mjs。
 *
 * 此前三份各写一套：内核 web-fetch 的 isPrivateIp、connect 契约的 address-guard、旧树 validateMcpUrl 的正则，口径互不相同
 *（web-fetch 不认 NAT64 / 6to4，address-guard 不认文档段，旧正则连 0.0.0.0 都放）。现在都转调这一份。
 *
 * 地址分三类：
 *   · forbidden——任何部署都不许连：未指定（0.0.0.0/8、::）、链路本地（169.254/16、fe80::/10，云元数据就在这里）、组播、保留、
 *     GCE 元数据的 IPv6 地址 fd20:ce::254；
 *   · private——内网、回环、运营商 NAT、文档与基准测试段：生产不许，开发与自托管（allowPrivate）放行；
 *   · null——公网。
 * 内嵌 IPv4 的几种 IPv6 写法（映射 ::ffff:0:0/96、兼容 ::/96、NAT64 64:ff9b::/96、6to4 2002::/16）取出里面那个 IPv4 再判。
 *
 * 主机名：先去掉结尾的点、转小写。
 *   · forbidden：`metadata`、`metadata.goog`、`metadata.google.internal`（含子域）——容器的 resolv.conf 带 `search … google.internal`，
 *     短名 `metadata` 会被补成元数据服务器；以及公开的「通配 DNS / 重绑定」服务（nip.io、sslip.io、rbndr.us、1u.ms…）：
 *     它们存在的意义就是让任意主机名解析到你指定的地址，正经的服务不会架在上面。
 *   · self：本站（A10，`EGRESS_SELF_HOSTS`，缺省 gedo.ai 与 gedolabs.com 及其子域）——后端回头打自己时来源是服务器自己的公网 IP，
 *     任何「信任本机」的名单都会被绕过。
 *   · private：localhost 一族、`*.local`、`*.internal`、`*.localdomain`、没有点的短名（docker 服务名、search 域补全）。
 */

/** IPv4 点分十进制 → 32 位无符号数；不是合法四段回 null。URL 解析器已把 0x7f000001、2130706433、127.1 归一成四段。 */
export function ipv4ToInt(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s));
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

const cidr = (list) => list.map(([a, bits]) => [ipv4ToInt(a), bits]);
const inV4 = (n, list) => list.some(([base, bits]) => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((n & mask) >>> 0) === ((base & mask) >>> 0);
});

/** 任何部署都不许连的 IPv4 段。 */
const V4_FORBIDDEN = cidr([
  ['0.0.0.0', 8],        // 「本网络」：0.0.0.0 在 Linux 上就是连本机
  ['169.254.0.0', 16],   // 链路本地（云元数据 169.254.169.254）
  ['224.0.0.0', 4],      // 组播
  ['240.0.0.0', 4],      // 保留与广播
]);
/** 生产不许、开发 / 自托管放行的 IPv4 段。 */
const V4_PRIVATE = cidr([
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],    // 运营商级 NAT（云厂商内网常用）
  ['127.0.0.0', 8],      // 整个回环段，不只 .1
  ['172.16.0.0', 12],    // 含 docker 网桥 172.17/16、compose 网 172.18/16
  ['192.0.0.0', 24],     // IETF 协议分配
  ['192.0.2.0', 24],     // 文档段 TEST-NET-1（12-04 探测用过 192.0.2.1）
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],    // 基准测试段（本机 Clash / Surge 的 fake-ip 池也在这里，见 isFakeIpV4）
  ['198.51.100.0', 24],  // 文档段 TEST-NET-2
  ['203.0.113.0', 24],   // 文档段 TEST-NET-3
]);

/** 198.18.0.0/15：本机代理 fake-ip 模式的占位段。拨号层只对「域名解析出的」这一段按需豁免，字面量一律不放。 */
export function isFakeIpV4(ip) {
  const n = ipv4ToInt(ip);
  return n !== null && inV4(n, cidr([['198.18.0.0', 15]]));
}

function classifyV4(n) {
  if (inV4(n, V4_FORBIDDEN)) return 'forbidden';
  if (inV4(n, V4_PRIVATE)) return 'private';
  return null;
}

/** IPv6 文本 → 8 个 16 位组；不合法回 null。收尾带点分 IPv4 的写法（::ffff:127.0.0.1）也认；去掉 zone（%eth0）。 */
export function ipv6Groups(s) {
  let text = String(s).toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (!text.includes(':')) return null;
  const lastColon = text.lastIndexOf(':');
  if (text.slice(lastColon + 1).includes('.')) {
    const n = ipv4ToInt(text.slice(lastColon + 1));
    if (n === null) return null;
    text = `${text.slice(0, lastColon + 1)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (h) => (h === '' ? [] : h.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...rest].some(Number.isNaN)) return null;
  const known = head.length + rest.length;
  if (halves.length === 1 && known !== 8) return null;
  if (halves.length === 2 && known > 7) return null;
  const fill = halves.length === 2 ? new Array(8 - known).fill(0) : [];
  return [...head, ...fill, ...rest];
}

function classifyV6(g) {
  const embedded = (hi, lo) => classifyV4(((hi << 16) >>> 0) + lo);
  const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 8)) return 'forbidden';                                     // ::
  if (zeros(0, 7) && g[7] === 1) return 'private';                         // ::1
  if (zeros(0, 5) && g[5] === 0xffff) return embedded(g[6], g[7]);         // ::ffff:a.b.c.d（映射）
  if (zeros(0, 6)) return embedded(g[6], g[7]);                            // ::a.b.c.d（兼容，已废弃但栈还认）
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return embedded(g[6], g[7]);   // 64:ff9b::/96（NAT64）
  if (g[0] === 0x2002) return embedded(g[1], g[2]) ?? null;                // 2002::/16（6to4）
  // GCE 元数据服务器的 IPv6 地址（12-04 第二波试过 [fd20:ce::254]）：在 ULA 里，但开发放行内网时也不许
  if (g[0] === 0xfd20 && g[1] === 0x00ce && zeros(2, 7) && g[7] === 0x0254) return 'forbidden';
  if ((g[0] & 0xffc0) === 0xfe80) return 'forbidden';                      // fe80::/10（链路本地）
  if ((g[0] & 0xff00) === 0xff00) return 'forbidden';                      // ff00::/8（组播）
  if ((g[0] & 0xfe00) === 0xfc00) return 'private';                        // fc00::/7（ULA）
  if ((g[0] & 0xffc0) === 0xfec0) return 'private';                        // fec0::/10（站点本地，已废弃）
  if (g[0] === 0x2001 && g[1] === 0x0db8) return 'private';                // 2001:db8::/32（文档段）
  return null;
}

/**
 * 一个 IP（可带方括号）落在哪一类：'forbidden' | 'private' | null（公网）。不是 IP 回 null——主机名用 classifyHostname。
 */
export function classifyAddress(ip) {
  const s = String(ip ?? '').trim();
  const n = ipv4ToInt(s);
  if (n !== null) return classifyV4(n);
  const g = ipv6Groups(s);
  return g ? classifyV6(g) : null;
}

/** 是不是 IP 字面量（IPv6 可带方括号）。 */
export function isIpLiteral(host) {
  const s = String(host ?? '').trim();
  return ipv4ToInt(s) !== null || ipv6Groups(s) !== null;
}

/** IP 的规范写法（比对本站 IP 用）：IPv4 原样四段；IPv6 展开成 8 组小写；内嵌 IPv4 的映射写法回那个 IPv4。不是 IP 回 null。 */
export function canonicalIp(ip) {
  const s = String(ip ?? '').trim();
  const n = ipv4ToInt(s);
  if (n !== null) return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  const g = ipv6Groups(s);
  if (!g) return null;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
  }
  return g.map((x) => x.toString(16)).join(':');
}

/** 缺省的本站主机名（A10）。生产以 `EGRESS_SELF_HOSTS` 为准；`*.x` 匹配 x 的任意子域（不含 x 本身，所以两条都列）。 */
export const DEFAULT_SELF_HOSTS = Object.freeze(['gedo.ai', '*.gedo.ai', 'gedolabs.com', '*.gedolabs.com']);

/**
 * 公开的通配 DNS / 重绑定服务：任意子域解析到子域里写的地址（127.0.0.1.nip.io → 127.0.0.1）或在两个地址间轮换（rbndr.us）。
 * 12-04 / 05 的探测用过前四个；后面几个是同类常见服务。拨号层也会按解析结果拦，这里是不用解析就能先拒、而且挡得住轮换的那一层。
 */
export const REBIND_SERVICE_SUFFIXES = Object.freeze([
  'nip.io', 'sslip.io', 'rbndr.us', '1u.ms', 'xip.io', 'nip.direct', 'localtest.me', 'lvh.me', 'traefik.me',
  'vcap.me', 'lacolhost.com', 'fuf.me', 'localh.st',
]);

const suffixOf = (host, suffix) => host === suffix || host.endsWith(`.${suffix}`);

/** 把逗号分隔的名单 / 数组归一成小写数组。 */
export function parseList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  return String(v ?? '').split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/** 主机名是否命中名单里的一条（`*.x` 匹配子域，其余逐字）。 */
export function hostMatches(host, patterns) {
  const h = normalizeHostname(host);
  return parseList(patterns).some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

/** 去方括号、去结尾的点、转小写。 */
export function normalizeHostname(name) {
  let h = String(name ?? '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/**
 * 主机名（不是 IP）落在哪一类：'forbidden' | 'self' | 'private' | null。IP 字面量回 null（交给 classifyAddress）。
 * @param {string} name
 * @param {{ selfHosts?: string[] | string }} [policy]
 */
export function classifyHostname(name, policy = {}) {
  const h = normalizeHostname(name);
  if (!h || isIpLiteral(h)) return null;
  if (h === 'metadata' || suffixOf(h, 'metadata.goog') || suffixOf(h, 'metadata.google.internal')) return 'forbidden';
  if (REBIND_SERVICE_SUFFIXES.some((s) => suffixOf(h, s))) return 'forbidden';
  if (hostMatches(h, policy.selfHosts ?? DEFAULT_SELF_HOSTS)) return 'self';
  if (h === 'localhost' || h.endsWith('.localhost') || h.startsWith('localhost.')) return 'private';
  if (suffixOf(h, 'local') || suffixOf(h, 'internal') || suffixOf(h, 'localdomain') || suffixOf(h, 'home.arpa')) return 'private';
  if (!h.includes('.')) return 'private';
  return null;
}

/**
 * 出站策略。
 * @typedef {object} EgressPolicy
 * @property {boolean} [allowPrivate] 放行 private 类（开发、自托管）。forbidden 与本站在任何策略下都拒。
 * @property {string[] | string} [selfHosts] 本站主机名（缺省 DEFAULT_SELF_HOSTS）
 * @property {string[] | string} [selfIps] 本站公网 IP（生产写服务器公网 IP；后端回头打自己的来源）
 * @property {boolean} [fakeIpResolver] 解析器处于 fake-ip 模式：域名解析出的 198.18/15 视为公网（只给拨号层的解析结果用）
 */

/**
 * 这个 IP 能不能连。拒绝时回原因码，放行回 null。
 * @param {string} ip
 * @param {EgressPolicy} [policy]
 * @param {{ resolved?: boolean }} [ctx] resolved：这个地址是域名解析出来的（fake-ip 豁免只给它）
 * @returns {null | 'blocked_address' | 'self_address_blocked'}
 */
export function addressVerdict(ip, policy = {}, ctx = {}) {
  const canon = canonicalIp(ip);
  if (canon === null) return 'blocked_address';   // 不是 IP 却走到这里：拒，宁紧勿松
  if (parseList(policy.selfIps).some((x) => canonicalIp(x) === canon)) return 'self_address_blocked';
  const cls = classifyAddress(canon);
  if (cls === 'forbidden') return 'blocked_address';
  if (cls === 'private') {
    if (policy.allowPrivate === true) return null;
    if (ctx.resolved && policy.fakeIpResolver === true && isFakeIpV4(canon)) return null;
    return 'blocked_address';
  }
  return null;
}

/**
 * 这个主机名（URL 的 hostname，IPv6 带方括号也行）不解析能不能先判死。IP 字面量按地址判。放行回 null。
 * @param {string} name
 * @param {EgressPolicy} [policy]
 * @returns {null | 'blocked_address' | 'self_address_blocked'}
 */
export function hostnameVerdict(name, policy = {}) {
  const h = normalizeHostname(name);
  if (!h) return 'blocked_address';
  if (isIpLiteral(h)) return addressVerdict(h, policy);
  const cls = classifyHostname(h, policy);
  if (cls === 'forbidden') return 'blocked_address';
  if (cls === 'self') return 'self_address_blocked';
  if (cls === 'private') return policy.allowPrivate === true ? null : 'blocked_address';
  return null;
}

/** 计划里写的两个纯函数名（缺省按生产策略：不放行内网）。 */
export const isBlockedAddress = (ip, policy = {}) => addressVerdict(ip, policy) !== null;
export const isBlockedHostname = (name, policy = {}) => hostnameVerdict(name, policy) !== null;

/** 旧口径「是不是内网 / 回环 / 保留段」（不论策略）：forbidden 与 private 都算。给原来各处的 isPrivateIp 转调。 */
export const isNonPublicAddress = (ip) => classifyAddress(ip) !== null;

/**
 * 端口（A4）：第 1 批不收窄端口——现有正常连接器的端口分布要先看过（计划第 12 步）。这里只拦 0 与超范围。
 * @returns {boolean}
 */
export function portAllowed(port) {
  if (port === '' || port === undefined || port === null) return true;
  const n = Number(port);
  return Number.isInteger(n) && n > 0 && n <= 65535;
}
