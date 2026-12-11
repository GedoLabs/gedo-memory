// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 卡片上挂的链接，哪些能交给客户端去开（服务端这一半）。
 *
 * 交付卡的出处、深度执行的证据，地址都可能出自模型 —— 而模型读过的网页、连接器 / MCP 工具的
 * 返回、转进来的邮件、导入的文档都能塑形它。一条挂在「官方说明」后面的 `tel:` / `sms:` /
 * `alipays://` / `weixin://`，在手机浏览器上一点就是拨号、发短信、拉起另一个 App。
 *
 * 只认白名单 http(s)，不列黑名单（scheme 是开放集合，任何 App 都能再注册一个）。
 * 与 `@gedo/shared-utils/safe-link`（App 端）、web 的 `lib/safeLink.ts` 是同一条正则 ——
 * 那两份是 TS，这里的 .mjs 引不到，只能各留一份，改一处要同步另外两处。
 * 客户端渲染时还会再判一次；这里管的是落进卡里、存进历史的那一份。
 */

/** `//` 之后第一个字就得是主机：`https:evil.com`、`https:///x`、`https://\evil`、协议相对的 `//主机` 都不算。 */
const WEB_URL_RE = /^https?:\/\/[^\s/\\?#]/i;

/** 只认 http(s)。判的是传进来的原串：要 trim 由调用方先做。 */
export function isWebUrl(url) {
  return typeof url === 'string' && WEB_URL_RE.test(url);
}

export default { isWebUrl };
