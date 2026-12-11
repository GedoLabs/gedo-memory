// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 vault）与 node:fs 默认导出同形的同步文件垫片。挂点有 seal.fs（VAULT_HOOKS.sealFs，11-03 起的同签名 fs 垫片）就把那 12 个口原样交给它、由它按文件轨封 / 开；没有 seal.fs 时读 / 写 / 追加三个口与两个原子写每次调用现找 host.kernel.vault.seal（core/kernel/contract/vault-port.mjs VAULT_HOOKS.seal，同步）：seal.fileTrackOf 认得的路径交给 seal.readFile / writeFile / appendFile / writeFileAtomic / writeJsonAtomic，其余路径、没绑宿主、没有这组钩子时直接 node:fs（VAULT_MODE=off 的语义）；node:fs 的其余成员每次现取、原样透传（与旧树的 Proxy 同）。密封本身（轨、钥匙、三条底线、解开缓存）在 sovereignty，不在这里。*/
import nodeFs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isBound, kernel } from '../_host/binding.mjs';

/** 旧树改写过的口 → vault 挂点 seal 组里的同名钩子（VAULT_HOOKS.seal；sovereignty 与内核 off 缺省都是同步的）。 */
const SEAL_FILE_HOOK = Object.freeze({
  readFileSync: 'readFile',
  writeFileSync: 'writeFile',
  appendFileSync: 'appendFile',
  writeFileAtomic: 'writeFileAtomic',
  writeJsonAtomic: 'writeJsonAtomic',
});

function sealGroup() {
  if (!isBound()) return null;
  let v;
  try { v = kernel()?.vault; } catch { return null; }
  const s = v?.seal;
  // 测试台假内核的 vault 还是第 0 轮的 { seal(userId, buf), open() }：seal 是函数、没有文件轨钩子 → 当作没有挂点
  return s && (typeof s === 'object' || typeof s === 'function') ? s : null;
}

/** 引擎的文件读写是同步的：挂点给回 Promise 就是装错了实现，当场抛——绝不拿一个 Promise 当文件内容用，也不假装写成了。 */
function syncResult(r, hook) {
  if (r && typeof r.then === 'function') {
    r.then(null, () => {}); // 别留未处理的拒绝
    const e = new Error(`@gedo/memory: host.kernel.vault.seal.${hook} returned a Promise — the engine's file I/O is synchronous (VAULT_HOOKS.seal file hooks must be sync)`);
    e.code = 'vault_port_async';
    throw e;
  }
  return r;
}

/** 内核 vault-port 的 seal.fs（VAULT_HOOKS.sealFs）：方法名与 node:fs 一字不差，轨道判定在它里面。 */
const SEAL_FS_NAMES = Object.freeze(['readFileSync', 'writeFileSync', 'appendFileSync', 'existsSync', 'readdirSync', 'mkdirSync',
  'unlinkSync', 'renameSync', 'statSync', 'createReadStream', 'writeFileAtomic', 'writeJsonAtomic']);

/** 这一次调用交给挂点的哪个钩子：函数，或 null（＝ node:fs / 本地原子写）。只有登记过的文件轨才交（与旧树 trackOf 同）。 */
function sealedImpl(name, file) {
  const shim = sealGroup()?.fs;
  if (shim && typeof shim === 'object' && typeof shim[name] === 'function' && SEAL_FS_NAMES.includes(name)) {
    return (...a) => syncResult(shim[name](...a), `fs.${name}`);
  }
  const hook = SEAL_FILE_HOOK[name];
  if (!hook) return null;
  const s = sealGroup();
  if (!s || typeof s[hook] !== 'function' || typeof s.fileTrackOf !== 'function') return null;
  if (!s.fileTrackOf(file)) return null; // 不在登记表 / 不在数据目录：原样透传（与旧树同）
  return (...a) => syncResult(s[hook](...a), hook);
}

/**
 * 旧树 lib/fs-atomic.mjs 的 writeFileAtomic（同目录临时文件 + fsync + rename）。每次现取 node:fs 的成员，
 * 这样测试里对 node:fs 的 vi.spyOn 对这里也生效（旧树用 Proxy 也是为了这个）。
 */
function plainWriteFileAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = nodeFs.openSync(tmp, 'w', 0o644);
  try {
    nodeFs.writeSync(fd, data);
    nodeFs.fsyncSync(fd);
  } finally {
    nodeFs.closeSync(fd);
  }
  try {
    nodeFs.renameSync(tmp, filePath);
  } catch (err) {
    try { nodeFs.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

/** lib/fs-atomic.mjs 的同名函数，落盘前封（登记过的轨）。 */
export function writeFileAtomic(file, data) {
  const impl = sealedImpl('writeFileAtomic', file);
  if (impl) return impl(file, data);
  return plainWriteFileAtomic(file, data);
}

export function writeJsonAtomic(file, value) {
  const impl = sealedImpl('writeJsonAtomic', file);
  if (impl) return impl(file, value);
  return writeFileAtomic(file, JSON.stringify(value, null, 2));
}

function fsMethod(name) {
  const fn = function (...args) {
    const impl = sealedImpl(name, args[0]);
    return impl ? impl(...args) : nodeFs[name](...args);
  };
  Object.defineProperty(fn, 'name', { value: name });
  return fn;
}

/**
 * 与 node:fs 默认导出同形：改写的三个口是自己的属性（可以 vi.spyOn(vaultFs, 'readFileSync')），
 * 其余成员（existsSync / readdirSync / statSync / rmSync / openSync / promises / constants …）**每次现取** node:fs 上的——
 * 测试里 `vi.spyOn(fs, 'rmSync')` 这类对 node:fs 的替换对本模块的调用方照样生效；引擎以后多用一个 fs 成员也不会变成 undefined。
 */
const OVERRIDES = Object.fromEntries(SEAL_FS_NAMES.filter((n) => !n.endsWith('Atomic')).map((n) => [n, fsMethod(n)]));
const vaultFs = new Proxy(OVERRIDES, {
  get(target, key) {
    return Object.hasOwn(target, key) ? target[key] : Reflect.get(nodeFs, key);
  },
  has(target, key) {
    return Object.hasOwn(target, key) || key in nodeFs;
  },
});

export default vaultFs;
