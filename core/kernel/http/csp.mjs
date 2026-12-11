// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 原样回发 html / svg 时的内容安全策略。
 *
 * 为什么在内核：`http/uploads.mjs` 的回发头要带它，而壳页（page-sandbox，归 skills 模块）用的也是同一份——
 * 内核不认识任何模块，所以常量放这里，skills 反过来从 `@gedo/kernel/http` 拿（§2.2 ③）。值与旧树一字不差：
 * 改这里等于改旧树那一份，两边要一起动（旧树换装前由差异账盯着）。
 *
 * 语义：有人拿原始地址去 `fetch`、或老浏览器不报来意时，脚本一律不跑（`sandbox` 不带 allow-scripts），
 * 外部资源一样不加载——图片、音视频只许 `data:` / `blob:`，字体只许 `data:`；不许提交表单、不许改基址、不许再套带地址的框。
 * 要页面带着脚本跑起来，走的是壳页（skills 的 page-sandbox），不是这一份。
 */
export const RAW_PAGE_CSP = [
  'sandbox',
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');
