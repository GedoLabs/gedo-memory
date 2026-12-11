// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 store）dataPath(...parts) 每次调用现算数据根（binding 的 dataDir()：host.config.dataDir → GEDO_DATA_DIR → DATA_DIR），都没有时按旧树缺省，再没有就给一个永远写不进去的根，绝不在错的地方另建 data/。*/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir } from '../_host/binding.mjs';

/**
 * 与旧树的区别只有一处：旧树 import 时把 DATA_DIR 定死，这里每次调用现算——宿主可能在引擎装载之后才绑上。
 * 注意：引擎里有 7 个文件在模块顶层写 `const DATA_DIR = dataPath('memories')`（memory-file.service、source-store、
 * slot-fills、change-log、forgotten、migration、gmp/procedural-store），它们拿到的是**装载那一刻**的根——
 * 组合根要先 createApi(host) 绑好（或设 GEDO_DATA_DIR）再 import 引擎，否则那几处和其余调用会落在两个根上。
 *
 * 解析顺序（与旧树同义）：
 *   1. dataDir()（host.config.dataDir，其次 GEDO_DATA_DIR / DATA_DIR）—— 相对路径按 cwd 解析，与旧树 path.resolve 同；
 *   2. 都没有、且 cwd 就是 （换装过渡期引擎嵌在旧树里跑）→ <那个包>/data，与旧树缺省同一个根；
 *   3. 都没有、cwd 在别处 → 旧树在 import 时抛错。这里不能抛（引擎文件在模块顶层就调 dataPath，抛了连装都装不上），
 *      改给一个挂在空设备下面的根：读一律读不到（existsSync false / ENOTDIR），写一律失败——同样「绝不写到错的地方」。
 */

/** 旧树包目录（按本文件位置算，与 cwd 无关）：core/memory/src/lib → <repo>/。只用于比较 cwd，不 import 它的任何东西。*/
const LEGACY_BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'services', 'backend-api');

/** 没有数据根时的去处：空设备下面的子路径，任何读写都失败，路径里点名缺了什么。 */
const UNRESOLVED_ROOT = path.join(process.platform === 'win32' ? '\\\\.\\NUL' : '/dev/null', 'GEDO_DATA_DIR-unset');

function realpathOrResolve(p) {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

let _legacyFor = null; // { cwd, root }：cwd 不变就不重复 realpath
function legacyDefault() {
  const cwd = process.cwd();
  if (_legacyFor?.cwd === cwd) return _legacyFor.root;
  const pkg = realpathOrResolve(LEGACY_BACKEND_ROOT);
  const root = realpathOrResolve(cwd) === pkg ? path.join(pkg, 'data') : UNRESOLVED_ROOT;
  _legacyFor = { cwd, root };
  return root;
}

function dataRoot() {
  const d = dataDir();
  if (d) return path.resolve(String(d));
  return legacyDefault();
}

/** Resolve a path under the data root, e.g. dataPath('memories', userId). */
export function dataPath(...parts) {
  return path.join(dataRoot(), ...parts);
}
