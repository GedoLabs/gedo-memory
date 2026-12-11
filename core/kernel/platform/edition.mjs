// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Edition switch: oss (self-hosted) vs cloud (official SaaS).
 *
 * STATUS (2026-07): Open-source split DEFERRED until post-beta (open registration).
 * Production and invite-only beta MUST use default cloud — do not set GEDO_EDITION=oss.
 *
 *   GEDO_EDITION=oss    — reserved for future self-hosted builds (not in use)
 *   GEDO_EDITION=cloud  — default; Stripe, waitlist, tier limits
 */

/** @typedef {'oss' | 'cloud'} GedoEdition */

/** @returns {GedoEdition} */
export function getEdition() {
  const v = String(process.env.GEDO_EDITION || 'cloud').toLowerCase();
  return v === 'oss' ? 'oss' : 'cloud';
}

export function isOSS() {
  return getEdition() === 'oss';
}

export function isCloud() {
  return getEdition() === 'cloud';
}

// isCloudOnlyRoute 已删除（P2-2.5 / D9）：全仓零调用者，而且它描述的机制已经
// 不成立——版本闸如今写在各自的处理器里（`if (!isCloud()) return 404`），路由
// 是否存在与版本无关。留着一个「看起来像是路由过滤器、实则没人调用」的导出，
// 只会让下一个人以为版本隔离由它负责。

// 搬入时补（11-03）：contract/public.json 给本文件记了一个 default 口径，index.mjs 据此 `export { default as edition }`；
// 旧文件没有 default，缺了它整个 platform/index.mjs 链接不上。形状与同目录其它文件的 default 对象一致，不改任何行为。
export default { getEdition, isOSS, isCloud };
