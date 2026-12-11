// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter sink:kernel — 旧树：只抄 resolveUploadPath（聊天附件 url → UPLOADS_DIR 里的本地文件，校验路径与属主前缀），目录取 ../http/uploads.mjs 的 UPLOADS_DIR；下沉进内核，@gedo/kernel 有真导出后改成 re-export*/
/**
 * 旧文件其余部分（读图 / 读文档 / 视觉兜底）是运行时的，不在这里。这一个函数原样照抄，三条约束不变：
 *   · URL 不可信：只认 `/public/v1/uploads/<basename>`、只在 UPLOADS_DIR 里找；
 *   · 文件名里的属主前缀必须对得上调用方给的 userId（附件清单来自请求体，能填就能填别人的）；
 *   · 判错的后果是任意读文件，所以 basename 削两道、拼出来的路径再核一次前缀。
 */
import fs from 'node:fs';
import path from 'node:path';
import { UPLOADS_DIR } from '../http/uploads.mjs';

/**
 * 只认聊天上传端点写出来的文件名：`chat_<属主前 8 位>_<随机段>.<ext>`。
 * 随机段现在是 uuid；**旧文件是毫秒时间戳**，所以这里两种都放行（改成只认 uuid
 * 等于让存量附件从此读不出来）。
 */
const CHAT_UPLOAD_RE = /^chat_([0-9a-zA-Z]{1,32})_[0-9a-zA-Z-]{1,64}\.[a-z0-9]+$/;
const UPLOAD_URL_RE = /^\/public\/v1\/uploads\/([A-Za-z0-9._-]+)$/;

/**
 * 附件 URL → 本地文件绝对路径；任何一条不满足都返回 null（调用方据此出提示）。
 * @param {string} url 客户端回传的附件地址（相对路径或带 origin 的绝对地址）
 * @param {{ userId?: string }} opts
 */
export function resolveUploadPath(url, { userId } = {}) {
  // 目录用 ../http/uploads.mjs 装载时定下的 UPLOADS_DIR（与旧树同：装载时算好；attachment-archive 的 wipeUserUploads
  // 删的也是这一个目录，两边必须同根，所以这里不另行现算）。万一是空值就当没这个文件，不抛。
  // resolve 一次：旧树的 UPLOADS_DIR 本来就是绝对路径（结果不变），给了相对路径时下面的前缀核对也不会误判
  if (UPLOADS_DIR == null || String(UPLOADS_DIR) === '') return null;
  const uploadsDir = path.resolve(String(UPLOADS_DIR));
  const raw = String(url || '');
  let pathname = raw;
  if (/^https?:\/\//i.test(raw)) {
    try { pathname = new URL(raw).pathname; } catch { return null; }
  }
  // 带签名的 url（?exp=&sig=）也要能解析：客户端回传的就是那一份。
  const q = pathname.indexOf('?');
  if (q >= 0) pathname = pathname.slice(0, q);
  const m = UPLOAD_URL_RE.exec(pathname);
  if (!m) return null;
  // 正则已排除 '/'，basename 再削一次（两道，因为这条判错的后果是任意读文件）。
  const file = path.basename(m[1]);
  const owner = CHAT_UPLOAD_RE.exec(file);
  if (!owner) return null;
  // 属主前缀对不上就当没这个文件：附件清单是请求体里的，能填就能填别人的。
  if (userId && owner[1] !== String(userId).slice(0, 8)) return null;
  const fp = path.join(uploadsDir, file);
  if (!fp.startsWith(uploadsDir + path.sep)) return null;
  return fs.existsSync(fp) ? fp : null;
}
