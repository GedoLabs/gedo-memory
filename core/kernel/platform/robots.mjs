// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * robots.txt：解析与判定（RFC 9309）。纯函数，不发请求——取文件与缓存在调用方（page-watch.service）。
 *
 * 为什么要自己守：盯着（定期检查同一页）是没人看着时自己去读别人的网站
 * §3.5「诚实身份」写明它遵守 robots.txt。有人在看的单次读页不受这里管（那是人让它去读这一页，
 * 与人自己点开同类）；**周期性的自动读取**才是 robots.txt 约束的对象。
 *
 * 按规范做的几件：
 *   · 分组：连续的 `User-agent` 行共用后面的规则；匹配我们产品名的组优先于 `*` 组，多个同名组合并。
 *   · 产品名匹配不分大小写，按「我们的名字以组里写的名字开头」算（`gedobot` 命中 `GedoBot/1.0`）。
 *   · 规则取**最长匹配**；一样长时 `Allow` 赢。`*` 匹配任意串，`$` 锚定结尾。
 *   · 比较之前把路径里的百分号编码规整（大写十六进制；不解码保留字符）。
 *   · `/robots.txt` 自己永远可读。
 * 没做的：`Sitemap`（用不上）。`Crawl-delay` 不在规范里，但不少站点写——读出来交给调用方当最小间隔用。
 */

/** 我们在 robots.txt 里认的产品名（小写）。 */
export const ROBOTS_PRODUCT_TOKEN = 'gedobot';

/** 规范要求至少处理前 500 KiB；超出的部分不看。 */
const MAX_BYTES = 500 * 1024;

function stripComment(line) {
  const i = line.indexOf('#');
  return (i === -1 ? line : line.slice(0, i)).trim();
}

/** 把路径里的百分号编码规整成大写十六进制；非 ASCII 字符编码成 UTF-8 的百分号形式。 */
function normalizePath(path) {
  let out = '';
  const s = String(path || '');
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '%' && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
      out += `%${s.slice(i + 1, i + 3).toUpperCase()}`;
      i += 2;
    } else if (ch.charCodeAt(0) > 0x7f) {
      // 代理对要成对编码
      const cp = s.codePointAt(i);
      const chunk = String.fromCodePoint(cp);
      out += encodeURIComponent(chunk);
      if (chunk.length === 2) i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 解析 robots.txt。
 * @param {string} text
 * @returns {{ groups: Array<{ agents: string[], rules: Array<{ allow: boolean, pattern: string }>, crawlDelay: number|null }> }}
 */
export function parseRobots(text) {
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  const body = String(text || '').slice(0, MAX_BYTES).replace(/^\uFEFF/, '');
  for (const rawLine of body.split(/\r\n|\r|\n/)) {
    const line = stripComment(rawLine);
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!lastWasAgent || !current) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;                                  // 规则出现在任何 User-agent 之前：忽略
    if (field === 'allow' || field === 'disallow') {
      // 空的 Disallow 等于没有限制；空的 Allow 没有意义。都不记。
      if (value) current.rules.push({ allow: field === 'allow', pattern: normalizePath(value) });
    } else if (field === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelay = n;
    }
  }
  return { groups };
}

/** 这一组是不是写给我们的：组里的名字是我们产品名的前缀（或就是它）。`*` 不在这里算。 */
function groupNamesUs(group, token) {
  return group.agents.some((a) => a !== '*' && a.length > 0 && token.startsWith(a.replace(/\/.*$/, '')));
}

/** 适用于我们的规则：写给我们的组全部合并；一个都没有就用 `*` 组（同样合并）。 */
function rulesFor(parsed, token) {
  const mine = parsed.groups.filter((g) => groupNamesUs(g, token));
  const chosen = mine.length ? mine : parsed.groups.filter((g) => g.agents.includes('*'));
  return {
    rules: chosen.flatMap((g) => g.rules),
    crawlDelay: chosen.reduce((acc, g) => (g.crawlDelay === null ? acc : Math.max(acc ?? 0, g.crawlDelay)), null),
    specific: mine.length > 0,
  };
}

/** 一条规则的模式配不配这个路径；配上返回模式长度（用来比最长匹配），配不上返回 -1。 */
function matchLength(pattern, path) {
  const anchored = pattern.endsWith('$');
  const core = anchored ? pattern.slice(0, -1) : pattern;
  const parts = core.split('*');
  let pos = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (i === 0) {
      if (!path.startsWith(part)) return -1;
      pos = part.length;
    } else if (i === parts.length - 1 && anchored) {
      // 最后一段要落在结尾
      if (path.length - part.length < pos || !path.endsWith(part)) return -1;
      pos = path.length;
    } else {
      const at = path.indexOf(part, pos);
      if (at === -1) return -1;
      pos = at + part.length;
    }
  }
  if (anchored && parts.length === 1 && path.length !== core.length) return -1;
  return pattern.length;
}

/**
 * 这个网址我们能不能定期去读。
 *
 * @param {{ groups: Array }} parsed  `parseRobots` 的结果
 * @param {string} url                完整网址（只用路径与查询串）
 * @param {string} [token]            我们的产品名（小写）
 * @returns {{ allowed: boolean, rule: string|null, crawlDelay: number|null, specific: boolean }}
 *          `rule` 是起决定作用的那一条（给人看「为什么没读」用）；`specific` = 对方有一组是专门写给我们的
 */
export function robotsVerdict(parsed, url, token = ROBOTS_PRODUCT_TOKEN) {
  let path = '/';
  try {
    const u = new URL(url);
    path = normalizePath(`${u.pathname || '/'}${u.search || ''}`);
  } catch { /* 调用方已经校验过网址；这里按根路径算 */ }
  const { rules, crawlDelay, specific } = rulesFor(parsed || { groups: [] }, String(token || '').toLowerCase());
  if (path === '/robots.txt') return { allowed: true, rule: null, crawlDelay, specific };
  let best = null;
  for (const r of rules) {
    const len = matchLength(r.pattern, path);
    if (len < 0) continue;
    if (!best || len > best.len || (len === best.len && r.allow && !best.rule.allow)) best = { len, rule: r };
  }
  if (!best) return { allowed: true, rule: null, crawlDelay, specific };
  return {
    allowed: best.rule.allow,
    rule: `${best.rule.allow ? 'Allow' : 'Disallow'}: ${best.rule.pattern}`,
    crawlDelay,
    specific,
  };
}

export default { ROBOTS_PRODUCT_TOKEN, parseRobots, robotsVerdict };
