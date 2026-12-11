// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 上传件的存与取：本地卷或对象存储，二选一。
 *
 * **地址不变是这层的全部意义**：落库的永远是 `/public/v1/uploads/<name>`，出口照旧签名（file-access.mjs），
 * 客户端手上的也照旧是我们自己的地址。变的只是回发那一跳 —— 文件在本地就流式回发（支持分段请求），
 * 在对象存储里就验过签名后 302 到一个几分钟有效的预签名地址（分段请求由对象存储承担）。
 * `file-access.mjs` 开头那段早就写好了这条路：「以后存储换到 R2，这条路由从校验签名后流式回发
 * 变成校验签名后 302 到 presigned URL，双端零改动。」
 *
 * 对象键：`uploads/<name>`。只有配了对象存储的部署才往那边写；没配的部署行为与今天逐字一致。
 * 已经在本地卷上的老文件不搬：取的时候先看本地，本地没有再去对象存储。
 */
import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../store/data-dir.mjs';
import { isObjectStoreConfigured, putObject, deleteObject, headObject, getObject, listObjects, presignedGetUrl } from './object-store.mjs';
import { vaultPort } from '../contract/vault-port.mjs';

const UPLOADS_DIR = dataPath('uploads');

/**
 * 上传件的密封机制在 sovereignty，这里只认 vault 门面的 `seal` 组（prepareUploadBytes / openUpload / readUploadHeader /
 * uploadPlainSize / isSealableUploadName / mode）。**调用时**才取：组合根起动时才登记实现，import 期取会抛。
 */
const seal = () => vaultPort().seal;

/** 名字只许是一段（没有斜杠、不是 . / ..）。 */
function safeName(name) {
  const n = path.basename(String(name || ''));
  if (!n || n === '.' || n === '..' || n !== String(name || '')) return null;
  return n;
}

export const objectKeyOf = (name) => `uploads/${name}`;

/**
 * 存一个上传件。配了对象存储就传上去（不落本地），否则写本地卷。
 * 私有件（chat_ / sbx_ / dlv_）在 VAULT_MODE 开着时先用**属主**的附件层钥匙封（vault 门面 seal.prepareUploadBytes）——
 * 文件名里只有 id 前 8 位，认不出人，所以属主要调用方显式给。
 * @returns {Promise<{ path: string, stored: 'r2'|'local', bytes: number }>}  bytes 是明文大小
 */
export async function writeUploadBlob(name, buffer, { contentType = 'application/octet-stream', ownerId = null } = {}) {
  const n = safeName(name);
  if (!n) throw new Error(`invalid upload name: ${name}`);
  const bytes = seal().prepareUploadBytes(n, buffer, { ownerId });
  if (isObjectStoreConfigured()) {
    await putObject(objectKeyOf(n), bytes, { contentType });
    return { path: `/public/v1/uploads/${n}`, stored: 'r2', bytes: buffer.length };
  }
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOADS_DIR, n), bytes);
  return { path: `/public/v1/uploads/${n}`, stored: 'local', bytes: buffer.length };
}

/**
 * 只写本地卷（聊天附件这类历来不进对象存储的入口用），私有件同样先封。
 * @returns {{ path: string, bytes: number }}
 */
export function writeLocalUpload(name, buffer, { ownerId = null } = {}) {
  const n = safeName(name);
  if (!n) throw new Error(`invalid upload name: ${name}`);
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOADS_DIR, n), seal().prepareUploadBytes(n, buffer, { ownerId }));
  return { path: `/public/v1/uploads/${n}`, bytes: buffer.length };
}

/** 删一个上传件：本地有就删本地；配了对象存储再删一次对象（幂等）。返回删掉了几处。 */
export async function deleteUploadBlob(name) {
  const n = safeName(name);
  if (!n) return 0;
  let removed = 0;
  try { fs.unlinkSync(path.join(UPLOADS_DIR, n)); removed += 1; } catch (e) {
    if (e?.code !== 'ENOENT') console.warn('[upload-blobs] local delete failed:', n, e?.message || e);
  }
  if (isObjectStoreConfigured()) {
    try { await deleteObject(objectKeyOf(n)); removed += 1; } catch (e) {
      console.warn('[upload-blobs] object delete failed:', n, e?.message || e);
    }
  }
  return removed;
}

/**
 * 列出上传件的文件名（本地卷与对象存储两边都列、去重、排序）。给了 prefix 只列以它开头的——删号时按属主前缀找
 *（`me_<id 前 8 位>_`、`chat_<…>_`、`ref_<…>_`）：这些文件没有行记着，只能按名字找。
 * prefix 只许文件名里会出现的字符（字母数字 . _ -），别的直接抛。对象存储查不通时抛——**列不了不等于没有**，调用方别当成删干净了。
 * 新树补的口。
 * @returns {Promise<string[]>}
 */
export async function listUploads({ prefix = '' } = {}) {
  const p = String(prefix ?? '');
  if (!/^[A-Za-z0-9._-]*$/.test(p)) throw new Error(`listUploads: invalid prefix "${p}"`);
  const names = new Set();
  try {
    for (const n of fs.readdirSync(UPLOADS_DIR)) if (n.startsWith(p) && safeName(n)) names.add(n);
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;   // 上传目录都还没有＝本地从没存过东西
  }
  if (isObjectStoreConfigured()) {
    const base = objectKeyOf('');
    for (const key of await listObjects(`${base}${p}`)) {
      const n = key.startsWith(base) ? key.slice(base.length) : null;
      if (n && safeName(n)) names.add(n);
    }
  }
  return [...names].sort();
}

/**
 * 这个上传件还在不在（验收「交付物已落库且打得开」用）：本地有且非空 → local；
 * 本地没有、对象存储里有 → r2；都没有 → false。对象存储查不通时抛（调用方按「查不了」处理，别当成没有）。
 */
export async function statUploadBlob(name) {
  const n = safeName(name);
  if (!n) return false;
  try {
    const fp = path.join(UPLOADS_DIR, n);
    const st = fs.statSync(fp);
    if (st.isFile() && st.size > 0) return { stored: 'local', bytes: seal().uploadPlainSize(fp) };
  } catch { /* 本地没有 */ }
  if (isObjectStoreConfigured() && await headObject(objectKeyOf(n))) return { stored: 'r2', bytes: null };
  return false;
}

/**
 * 回发这一跳怎么走：本地有 → `{ local: 绝对路径, size }`；本地没有但配了对象存储 →
 * `{ redirect: 预签名地址 }`（只给视频与音频，见 http/uploads.mjs 的 redirectsToObjectStore）或
 * `{ object: 对象键 }`（其余：调用方用 getObject 取来、带上我们自己的头回发）；都没有 → null。
 * 调用方必须**先验过我们自己的签名**再调这里。
 */
export function resolveUploadForServe(name, { contentType = null, disposition = null, redirect = true } = {}) {
  const n = safeName(name);
  if (!n) return null;
  const fp = path.join(UPLOADS_DIR, n);
  try {
    const st = fs.statSync(fp);
    // 密封件：size 是明文大小，sealed 是头（回发方据此给属主要钥匙、按块解密，vault 门面 seal.createUploadReadStream）
    if (st.isFile()) {
      const sealed = seal().readUploadHeader(fp);
      return { local: fp, size: sealed ? sealed.size : st.size, sealed };
    }
  } catch { /* 本地没有 */ }
  if (isObjectStoreConfigured()) {
    // 私有件在 vault 开着时可能是密文：预签名地址会把密文直接交给浏览器，所以不 302，由我们取来解开再回
    const mayBeSealed = seal().isSealableUploadName(n) && vaultModeOn();
    if (!redirect || mayBeSealed) return { object: objectKeyOf(n), mayBeSealed };
    return { redirect: presignedGetUrl(objectKeyOf(n), { expiresIn: 300, contentType, disposition }) };
  }
  return null;
}

/**
 * 把一个上传件整份读进内存（小文件用：要把 html 内联进壳页）。超过 `maxBytes` 返回 `'too_large'`、
 * 不存在返回 null；对象存储查不通时抛。
 * @returns {Promise<Buffer|'too_large'|null>}
 */
export async function readUploadBuffer(name, { maxBytes = 5 * 1024 * 1024 } = {}) {
  const n = safeName(name);
  if (!n) return null;
  const fp = path.join(UPLOADS_DIR, n);
  try {
    const st = fs.statSync(fp);
    if (st.isFile()) {
      const h = seal().readUploadHeader(fp);
      if ((h ? h.size : st.size) > maxBytes) return 'too_large';
      return seal().openUpload(n, fs.readFileSync(fp)); // 密文就解开（钥匙不在 → 423 往上抛）
    }
  } catch (e) {
    if (e?.code === 'vault_locked' || e?.code === 'vault_open_failed') throw e;
    /* 本地没有 */
  }
  if (!isObjectStoreConfigured()) return null;
  const obj = await getObject(objectKeyOf(n));
  if (!obj) return null;
  const declared = Number(obj.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await obj.body?.cancel(); } catch { /* 已断 */ }
    return 'too_large';
  }
  const chunks = [];
  let total = 0;
  const reader = obj.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* 已断 */ }
      return 'too_large';
    }
    chunks.push(Buffer.from(value));
  }
  return seal().openUpload(n, Buffer.concat(chunks));
}

function vaultModeOn() {
  try { return seal().mode() !== 'off'; } catch { return false; }
}

/**
 * 解析 `Range: bytes=…` 头（只支持单段；多段按不支持处理，回整文件）。
 * @returns {{ start: number, end: number } | 'unsatisfiable' | null}
 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    // 后缀形式：最后 N 个字节
    const n = Number(m[2]);
    if (!n) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return 'unsatisfiable';
  return { start, end };
}

export default { writeUploadBlob, deleteUploadBlob, listUploads, statUploadBlob, resolveUploadForServe, readUploadBuffer, parseRange, objectKeyOf };
