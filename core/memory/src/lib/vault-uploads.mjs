// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 vault）只用到 readUploadPlain（读一个本地上传件的明文）。字节用 node:fs 同步读；是 GVU1 密文就交给 host.kernel.vault.seal.openUpload（同步）解开，明文原样返回；钥匙方不在（没绑宿主 / 没有这个钩子 / 钩子把密文原样还回来，如内核 off 缺省）而文件是密文，抛 vault_locked——绝不把密文当明文交出去。*/
import fs from 'node:fs';
import { isBound, kernel } from '../_host/binding.mjs';

const MAGIC = Buffer.from('GVU1', 'latin1');

/** 一个 Buffer 是不是 GVU1 密文（看前 4 字节；旧树 isSealedUpload 原样）。 */
function isSealedUpload(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 8 && buf.subarray(0, 4).equals(MAGIC);
}

function lockedError() {
  // 与旧树 VaultLockedError('attach') 同形：调用方只看 code / status
  const e = new Error('vault_locked: tier=attach');
  e.name = 'VaultLockedError';
  e.code = 'vault_locked';
  e.status = 423;
  e.tier = 'attach';
  return e;
}

function openUploadHook() {
  if (!isBound()) return null;
  let s;
  try { s = kernel()?.vault?.seal; } catch { return null; }
  return s && typeof s.openUpload === 'function' ? s.openUpload.bind(s) : null;
}

/** 读一个本地上传件的明文（密文就解开，明文原样）。给整份读的调用方（附件解析、归档、壳页内联）。 */
export function readUploadPlain(fp, name) {
  const buf = fs.readFileSync(fp);
  if (!isSealedUpload(buf)) return buf; // 明文：不管 vault 开没开都原样（与旧树 openUpload 同）
  const open = openUploadHook();
  if (!open) throw lockedError();
  const out = open(name, buf);
  if (out && typeof out.then === 'function') {
    out.then(null, () => {});
    const e = new Error('@gedo/memory: host.kernel.vault.seal.openUpload returned a Promise — readUploadPlain is synchronous');
    e.code = 'vault_port_async';
    throw e;
  }
  // 内核 off 缺省的 openUpload 原样返回：密文原样回来＝没解开（旧树 off 下钥匙不在也是抛 VaultLockedError），不能当明文交出去
  if (out === buf || (isSealedUpload(out) && out.equals(buf))) throw lockedError();
  return out;
}
