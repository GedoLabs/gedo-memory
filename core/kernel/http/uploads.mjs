// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 本地上传目录与图片类型嗅探（v2 B2 从 server.mjs 沉淀到 src/http/）。生产应走 R2（v2 Phase D-4）。
 */
import fs from 'node:fs';
import { dataPath } from '../store/data-dir.mjs';
import { RAW_PAGE_CSP } from './csp.mjs';

// ── Digital Persona: local avatar uploads + public-chat rate limiting ──────
// In production, uploads should go to R2 (see env.example); locally we persist
// under data/uploads and serve via GET /public/v1/uploads/:file.
export const UPLOADS_DIR = dataPath('uploads');

export function ensureUploadsDir() {
  if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// 头像上传只认真正的图片：扩展名从文件头判定，而不是客户端自报的 content-type
// （原先任何 content-type 都会落成 .jpg，等于把任意字节按图片存下来再原样回发）。
export function sniffImageExt(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return '.gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return null;
}

// ── 回发时的 content-type 与附加头──
//
// 改之前的实况：路由里一串三元只认 png/webp/gif/pdf/txt/docx/csv/json/zip，
// **其余一律 `image/jpeg`** —— 沙箱一旦产出 .html / .md / .xlsx / .pptx，就顶着
// 图片的 content-type 回发：预览必坏，下载也会被浏览器改名误判。
// 认不出的扩展名从此一律 `application/octet-stream` + attachment：宁可让浏览器
// 下载，也不要让它猜。
const UPLOAD_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.json': 'application/json; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  // 音视频与动画：此前一律落到 octet-stream + attachment，
  // <video> / <audio> 放不了。回发同时支持分段请求（iOS 放视频的硬要求）。
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.avif': 'image/avif', '.lottie': 'application/zip+dotlottie',
};

/** 按扩展名查 content-type；认不出返回 null（调用方决定怎么兜）。 */
export function uploadMimeOf(name) {
  const m = /\.[A-Za-z0-9]+$/.exec(String(name || ''));
  return m ? (UPLOAD_MIME[m[0].toLowerCase()] || null) : null;
}

/** html / htm：模型（或用户）写的页面。 */
export function isHtmlUpload(name) {
  return /\.html?$/i.test(String(name || ''));
}

/** 会被浏览器当成「文档」执行的那几类：必须经我们自己回发、带我们的安全头，不许 302 到对象存储。 */
export function isActiveUpload(name) {
  return /\.(html?|svg)$/i.test(String(name || ''));
}

/**
 * 存在对象存储里的文件，哪些 302 过去、哪些经我们自己回发。
 *
 * **只有视频与音频 302**：它们大、要分段请求、由 <video> / <audio> 原生加载（不涉及跨源读取）。其余一律经我们回发：
 *   · html / svg 要带我们的安全头——对象存储那边回发不带，等于把模型写的页面放到一个不设防的地址上；
 *   · 网页端用 fetch 取正文的那几类（txt / md / csv / json / html / docx）跨源重定向后要桶上配 CORS 才读得到，
 *     不该让预览能不能用取决于一项桶配置；
 *   · 公开的小件（头像、立绘）回 200 才能被前面的 CDN 缓存住，302 到几分钟就过期的地址等于每次都回源。
 */
export function redirectsToObjectStore(contentType) {
  return /^(video|audio)\//i.test(String(contentType || ''));
}

/**
 * 回发头。三条规则：
 *   ① 认不出的扩展名 → octet-stream + `Content-Disposition: attachment`；
 *   ② **html / htm / svg 一律带 `sandbox` 与断网策略**（./csp.mjs 的 RAW_PAGE_CSP，壳页那边用的是同一份）—— 沙箱产出的
 *      .html 是模型写的，回发在我们的源上就等于模型脚本跑在 gedo.ai 源里（能读 localStorage 里的 token）。
 *      这一份是「原样回发」：脚本一律不跑，外部资源（远程图片、样式）也不加载——一张远程图片的地址里就能带走数据。
 *      要它带着脚本跑起来，走的是壳页（web 的预览栏经 `/public/v1/preview/shell`；直接打开地址时路由回一份内联了正文的壳）。
 *   ③ `download`：明说是下载（`?download=1`）→ attachment，文件名由页面上的 download 属性定。
 */
export function uploadResponseHeaders(name, { download = false } = {}) {
  const file = String(name || '');
  const mime = uploadMimeOf(file);
  const headers = { 'content-type': mime || 'application/octet-stream' };
  if (!mime) headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(file)}`;
  else if (download) headers['content-disposition'] = 'attachment';
  if (isActiveUpload(file)) headers['content-security-policy'] = RAW_PAGE_CSP;
  return headers;
}
