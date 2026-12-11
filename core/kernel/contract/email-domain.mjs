// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 注册时拦一次性 / 公用收件箱邮箱域名。纯函数，零依赖。
 *
 * 起因：12-04/05 同一个人三波滥用，每一波都用一次性邮箱（euploading.com、guerrillamailblock.com、mailinator.com）当场批量注册新号。
 *
 * 规则：取邮箱最后一个 `@` 之后的域名，转小写、去结尾的点；命中名单里的域名**或它的任意子域**（x.mailinator.com）都算。
 * 名单三层：
 *   · 内置：开源名单 disposable-email-domains 的同步件（./email-domain-upstream.mjs，生成物，scripts/sync-disposable-email-domains.mjs
 *     每周同步、有变化开 PR）＋ 手写钉住的几条（./email-domain-seed.mjs：这次事件里出现的域名与最常见的几家，上游哪天删了也照拦）；
 *   · 运营台加的封禁域名（block）；
 *   · 运营台放行的例外（allow）——**例外优先**：域名或它的某个上级域在例外里，就不拦，不管它还命中了哪一层。
 *
 * 只管新注册与改邮箱的新地址；已有账号的登录、发码、找回密码不经过这里（调用方先看有没有账号）。Google / Apple 登录带来的邮箱不判。
 * 四边读同一页：
 *   · 新树 account 的注册 / 凭据路由；
 *   · 旧树 domains/{auth,public,me}/routes.mjs；
 *   · 存名单的两处（旧 lib/store.mjs、新树 ops 的 repo）：读出来过 normalizeDomainLists，改过 applyDomainPatch；
 *   · 运营台的名单页（加之前先用 domainEntryProblem 校验，给出是哪一条、为什么）。
 *
 * 总开关：环境变量 SIGNUP_EMAIL_DOMAIN_BLOCK=0（或 false / off / no）整体关掉，缺省开。
 */
import { PINNED_BLOCKED_EMAIL_DOMAINS } from './email-domain-seed.mjs';
import { UPSTREAM_BLOCKED_EMAIL_DOMAINS, UPSTREAM_EMAIL_DOMAINS_META } from './email-domain-upstream.mjs';

export { PINNED_BLOCKED_EMAIL_DOMAINS, UPSTREAM_BLOCKED_EMAIL_DOMAINS, UPSTREAM_EMAIL_DOMAINS_META };

/** 拦下时接口回的错误码（400）。 */
export const EMAIL_DOMAIN_BLOCKED_ERROR = 'email_domain_blocked';
/** 拦下时写的安全事件类型（邮箱只落哈希；detail：{ domain, entry, source, via }）。 */
export const SIGNUP_BLOCKED_EMAIL_DOMAIN_EVENT = 'signup_blocked_email_domain';
/** 运营台两栏各自最多几条（失控兜底）。 */
export const EMAIL_DOMAIN_LIST_MAX = 2000;

/**
 * 常见的普通邮箱服务：**绝不能进内置名单**（单测钉住），运营台往封禁栏加它们（或加一个把它们盖进去的上级域）时拒绝。
 * 不是「白名单」——不在这里的域名照常能注册；这一份只用来防误伤。
 */
export const COMMON_EMAIL_PROVIDERS = Object.freeze([
  '126.com', '139.com', '163.com', '189.cn', '21cn.com', 'aliyun.com', 'aol.com', 'att.net', 'au.com', 'comcast.net',
  'daum.net', 'docomo.ne.jp', 'duck.com', 'ezweb.ne.jp', 'fastmail.com', 'foxmail.com', 'free.fr', 'gmail.com', 'gmx.com', 'gmx.de',
  'gmx.net', 'googlemail.com', 'hanmail.net', 'hey.com', 'hotmail.co.jp', 'hotmail.co.uk', 'hotmail.com', 'hotmail.fr', 'i.softbank.jp', 'icloud.com',
  'kakao.com', 'laposte.net', 'libero.it', 'live.cn', 'live.com', 'live.jp', 'mac.com', 'mail.com', 'mail.ru', 'me.com',
  'msn.com', 'naver.com', 'nifty.com', 'orange.fr', 'outlook.com', 'outlook.fr', 'outlook.jp', 'pm.me', 'proton.me', 'protonmail.com',
  'qq.com', 'rocketmail.com', 'sbcglobal.net', 'sina.cn', 'sina.com', 'singnet.com.sg', 'softbank.ne.jp', 'sohu.com', 't-online.de', 'tom.com',
  'tuta.io', 'tutanota.com', 'uol.com.br', 'verizon.net', 'vip.163.com', 'vip.qq.com', 'vip.sina.com', 'web.de', 'wo.cn', 'yahoo.co.jp',
  'yahoo.co.uk', 'yahoo.com', 'yahoo.com.hk', 'yahoo.com.sg', 'yahoo.com.tw', 'yandex.com', 'yandex.ru', 'yeah.net', 'ymail.com', 'zoho.com',
]);

const BUILTIN = new Set([...UPSTREAM_BLOCKED_EMAIL_DOMAINS, ...PINNED_BLOCKED_EMAIL_DOMAINS]);

/** 内置名单有多少条、上游同步到哪一版（运营台名单页显示）。 */
export function builtinEmailDomainInfo() {
  return {
    count: BUILTIN.size,
    pinned: PINNED_BLOCKED_EMAIL_DOMAINS.length,
    upstream: UPSTREAM_BLOCKED_EMAIL_DOMAINS.length,
    upstream_source: UPSTREAM_EMAIL_DOMAINS_META.source || null,
    upstream_ref: UPSTREAM_EMAIL_DOMAINS_META.ref || null,
    upstream_synced_at: UPSTREAM_EMAIL_DOMAINS_META.synced_at || null,
  };
}
/** 这个域名（或它的某个上级域）在不在内置名单里；在 → 命中的那一条。运营台加之前提示「内置已经有了」用。 */
export function builtinEmailDomainHit(domain) {
  const d = normalizeDomain(domain);
  return d ? hitIn(d, (s) => BUILTIN.has(s)) : null;
}
const COMMON = new Set(COMMON_EMAIL_PROVIDERS);
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** 两段的公共后缀（co.uk、com.cn、ne.jp …）：封了等于封掉一整个国家的邮箱。 */
const BROAD_SUFFIX_RE = /^(?:co|com|net|org|ne|or|ac|go|gov|gob|edu|mil|nom|info|biz|idv)\.[a-z]{2}$/;

/** 环境变量 SIGNUP_EMAIL_DOMAIN_BLOCK：0 / false / off / no → 关；没设或别的值 → 开。 */
export function emailDomainBlockOn(env = {}) {
  const raw = String(env?.SIGNUP_EMAIL_DOMAIN_BLOCK ?? '').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no');
}

/**
 * 域名规整成一种写法：去空白、转小写、去开头的 `@` / `*.` / `.`、去结尾的点；非 ASCII 的（国际化域名、全角句点）转成 punycode。
 * 写得不像一个域名（少于两段、段里有别的字符、纯数字的顶级域＝IP 地址）→ ''。
 */
export function normalizeDomain(input) {
  let s = String(input ?? '').trim().toLowerCase();
  s = s.replace(/^@+/, '').replace(/^\*\./, '').replace(/^\.+/, '').replace(/\.+$/, '');
  if (!s || s.length > 253) return '';
  if (/[\s/?#@:\\]/.test(s)) return '';
  // 可打印 ASCII 之外的字符（国际化域名、全角句点）：交给 URL 解析转成 punycode，转不了的不是域名
  if (/[^ -~]/.test(s)) {
    try { s = new URL(`http://${s}`).hostname.toLowerCase().replace(/\.+$/, ''); } catch { return ''; }
  }
  const labels = s.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL_RE.test(l))) return '';
  if (/^\d+$/.test(labels.at(-1))) return '';
  return s;
}

/** 邮箱 → 规整后的域名；没有 `@` 或域名写得不像域名 → ''。 */
export function emailDomainOf(email) {
  const s = String(email ?? '').trim();
  const at = s.lastIndexOf('@');
  if (at < 1) return '';
  return normalizeDomain(s.slice(at + 1));
}

/** domain 自己与它的各级上级域（最少两段），从长到短。 */
function suffixesOf(domain) {
  const labels = domain.split('.');
  const out = [];
  for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join('.'));
  return out;
}

/** 命中 has 里的哪一条（域名本身或某个上级域）；没命中 → null。 */
function hitIn(domain, has) {
  for (const s of suffixesOf(domain)) if (has(s)) return s;
  return null;
}

const asSet = (list) => new Set((Array.isArray(list) ? list : []).map(normalizeDomain).filter(Boolean));

/**
 * 这一条能不能加进名单。不能 → 原因码：
 *   invalid          写得不像一个域名
 *   public_suffix    两段的公共后缀（co.uk 这类），封了等于封一个国家
 *   common_provider  常见邮箱服务，或一个会把它们盖进去的上级域（只查封禁栏；放行栏随便放）
 */
export function domainEntryProblem(entry, { list = 'block' } = {}) {
  const d = normalizeDomain(entry);
  if (!d) return 'invalid';
  if (BROAD_SUFFIX_RE.test(d)) return 'public_suffix';
  if (list === 'block') {
    for (const p of COMMON) if (p === d || p.endsWith(`.${d}`)) return 'common_provider';
  }
  return null;
}

/** 库里存的那一格 → { block, allow }：规整、去重、排序，写坏的条目丢掉，各栏最多 EMAIL_DOMAIN_LIST_MAX 条。 */
export function normalizeDomainLists(raw) {
  const pick = (list, name) => [...asSet(list)].filter((d) => !domainEntryProblem(d, { list: name })).sort().slice(0, EMAIL_DOMAIN_LIST_MAX);
  return { block: pick(raw?.block, 'block'), allow: pick(raw?.allow, 'allow') };
}

/**
 * 加删（运营台一次一条或几条）：patch＝{ block?: { add?, remove? }, allow?: { add?, remove? } }。
 * 写不进去的条目列在 rejected 里（哪一栏、哪一条、为什么），其余照做；已经在的不算加、本来没有的不算删。
 * @returns {{ lists: { block: string[], allow: string[] }, added: { block: string[], allow: string[] }, removed: { block: string[], allow: string[] }, rejected: Array<{ list: string, domain: string, reason: string }> }}
 */
export function applyDomainPatch(current, patch = {}) {
  const lists = normalizeDomainLists(current);
  const added = { block: [], allow: [] };
  const removed = { block: [], allow: [] };
  const rejected = [];
  for (const name of ['block', 'allow']) {
    const p = patch?.[name];
    if (!p || typeof p !== 'object') continue;
    const set = new Set(lists[name]);
    for (const raw of Array.isArray(p.remove) ? p.remove : []) {
      const d = normalizeDomain(raw);
      if (d && set.delete(d)) removed[name].push(d);
    }
    for (const raw of Array.isArray(p.add) ? p.add : []) {
      const reason = domainEntryProblem(raw, { list: name });
      if (reason) { rejected.push({ list: name, domain: String(raw ?? '').trim().slice(0, 253), reason }); continue; }
      const d = normalizeDomain(raw);
      if (set.has(d)) continue;
      if (set.size >= EMAIL_DOMAIN_LIST_MAX) { rejected.push({ list: name, domain: d, reason: 'list_full' }); continue; }
      set.add(d);
      added[name].push(d);
    }
    lists[name] = [...set].sort();
  }
  return { lists, added, removed, rejected };
}

/**
 * 这个邮箱的域名该不该拦。
 * @param {string} email
 * @param {{ block?: string[], allow?: string[] }} [lists] 运营台的两栏（没有就只看内置名单）
 * @param {{ env?: object }} [opts]
 * @returns {null | { domain: string, entry: string, source: 'builtin' | 'custom' }} 不拦 → null；拦 → 域名、命中的那一条、命中的是哪一层
 */
export function emailDomainVerdict(email, lists = {}, { env = {} } = {}) {
  if (!emailDomainBlockOn(env)) return null;
  const domain = emailDomainOf(email);
  if (!domain) return null;
  const allow = asSet(lists?.allow);
  if (allow.size && hitIn(domain, (s) => allow.has(s))) return null;
  const custom = asSet(lists?.block);
  const viaCustom = custom.size ? hitIn(domain, (s) => custom.has(s)) : null;
  if (viaCustom) return { domain, entry: viaCustom, source: 'custom' };
  const viaBuiltin = hitIn(domain, (s) => BUILTIN.has(s));
  return viaBuiltin ? { domain, entry: viaBuiltin, source: 'builtin' } : null;
}

/** 便捷判断：该拦 → true。 */
export function emailDomainBlocked(email, lists = {}, opts = {}) {
  return emailDomainVerdict(email, lists, opts) != null;
}

/**
 * 一个域名按此刻的三层名单是什么状态（运营台「查一个域名」与「近 7 天被拦」那张表用；不看总开关）：
 *   allowed  放行栏里有它或它的上级域——不拦（entry＝放行栏里的那一条）
 *   blocked  会拦：source 'custom'（运营台封禁栏）或 'builtin'（内置名单），entry＝命中的那一条
 *   open     不在任何名单里
 * builtin＝它在内置名单里命中的那一条（没有 → null；放行了的内置域名也给，好让人知道放行的是什么）。写得不像域名 → null。
 */
export function domainStatus(domain, lists = {}) {
  const d = normalizeDomain(domain);
  if (!d) return null;
  const builtin = hitIn(d, (s) => BUILTIN.has(s));
  const allow = asSet(lists?.allow);
  const viaAllow = allow.size ? hitIn(d, (s) => allow.has(s)) : null;
  if (viaAllow) return { domain: d, state: 'allowed', source: null, entry: viaAllow, builtin };
  const custom = asSet(lists?.block);
  const viaCustom = custom.size ? hitIn(d, (s) => custom.has(s)) : null;
  if (viaCustom) return { domain: d, state: 'blocked', source: 'custom', entry: viaCustom, builtin };
  if (builtin) return { domain: d, state: 'blocked', source: 'builtin', entry: builtin, builtin };
  return { domain: d, state: 'open', source: null, entry: null, builtin: null };
}

/**
 * 近一段时间被拦的域名（运营台名单页用）：从 signup_blocked_email_domain 安全事件里按域名聚合，多的在前。
 * @returns {Array<{ domain: string, n: number, ips: number, last_at: string, source: string | null }>}
 */
export function blockedDomainStats(events, { now = Date.now(), windowMs = 7 * 24 * 3600_000, limit = 20 } = {}) {
  const since = now - windowMs;
  const by = new Map();
  for (const e of events || []) {
    if (!e || e.type !== SIGNUP_BLOCKED_EMAIL_DOMAIN_EVENT) continue;
    const at = Date.parse(e.created_at || '') || 0;
    const domain = normalizeDomain(e.detail?.domain);
    if (!domain || at <= since) continue;
    const g = by.get(domain) || { domain, n: 0, ips: new Set(), last_at: e.created_at, source: e.detail?.source || null };
    g.n += 1;
    if (e.ip) g.ips.add(e.ip);
    if (String(e.created_at) > String(g.last_at)) g.last_at = e.created_at;
    by.set(domain, g);
  }
  return [...by.values()]
    .map((g) => ({ ...g, ips: g.ips.size }))
    .sort((a, b) => b.n - a.n || String(b.last_at).localeCompare(String(a.last_at)))
    .slice(0, limit);
}
