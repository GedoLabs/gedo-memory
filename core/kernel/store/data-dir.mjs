// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 数据根目录（store.json、memories/、jobs/、uploads/、twin/、shadow/、analytics/、ledgers/ …）的唯一来源。
 *
 * 解析顺序（import 时一次性定死；要改 env 必须在 import 任何碰数据目录的模块之前）：
 *   1. GEDO_DATA_DIR —— 相对路径按 cwd 解析。生产 compose、launch.json、CI、各包的 vitest.config 全都显式设它；组合根起动也设它。
 *   2. 未设 env，而 <cwd>/data/store.json **已经存在** → <cwd>/data。`cd && node scripts/xxx.mjs` 这类历史用法照旧。
 *   3. 否则 → 本进程专用的临时目录（os.tmpdir()/gedo-data-unconfigured-<pid>），DATA_DIR_SOURCE = 'tmp'。
 *      内核是库，import 不能炸（11-03 各子模块的干净 env 冒烟都撞上过 import 期抛错）；但 **store 引擎拒绝在这个目录上起**
 *      （initStore / 第一次读写都先过 assertDataDirConfigured），组合根起动也先过它——所以不会有一份正式数据悄悄落在临时目录里。
 *
 * 与旧树的差别：旧规则 2 是「cwd 等于 包目录」，旧规则 3 是 import 时抛错。内核搬进 core/kernel 之后不再知道
 * 产品包在哪，改成「cwd 下已有一份数据」；为什么不回退到 <cwd>/data 新建：在仓库根裸跑 vitest 会在根下另建一份 data/ 塞满测试账号
 *（2026-08-23、08-31 各来过一次）。临时目录是显式的「没配置」，不是回退。
 */
function realpathOrResolve(p) {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

let source = 'env';
function resolveDataDir() {
  const fromEnv = process.env.GEDO_DATA_DIR;
  if (fromEnv) { source = 'env'; return path.resolve(fromEnv); }
  const cwd = realpathOrResolve(process.cwd());
  const existing = path.join(cwd, 'data');
  if (fs.existsSync(path.join(existing, 'store.json'))) { source = 'cwd'; return existing; }
  source = 'tmp';
  return path.join(os.tmpdir(), `gedo-data-unconfigured-${process.pid}`);
}

export const DATA_DIR = resolveDataDir();
/** 'env' | 'cwd' | 'tmp'：DATA_DIR 是怎么来的。 */
export const DATA_DIR_SOURCE = source;
export function isDataDirConfigured() { return source !== 'tmp'; }
/** 要落正式数据的地方先过这一道：没配 GEDO_DATA_DIR 就拒绝，给出修法。 */
export function assertDataDirConfigured(where = 'store') {
  if (source !== 'tmp') return DATA_DIR;
  const err = new Error([
    `[data-dir] ${where}：GEDO_DATA_DIR 未设置，而当前目录下也没有现成的 data/store.json，拒绝把正式数据写进临时目录（${DATA_DIR}）。修法任选其一：`,
    '  · 显式指定：GEDO_DATA_DIR=/path/to/data node …（测试给一个临时目录）',
    '  · 切到已有数据的包目录再跑：cd services/backend-api && node scripts/xxx.mjs',
    ...(process.env.VITEST ? ['  · 当前在 vitest 里但包的 vitest.config 没被加载（多半是在仓库根跑了 npx vitest）：请在包目录下用 npm test。'] : []),
  ].join('\n'));
  err.code = 'GEDO_DATA_DIR_UNRESOLVED';
  throw err;
}

/** 数据根下的路径，如 dataPath('memories', userId)。 */
export function dataPath(...parts) {
  return path.join(DATA_DIR, ...parts);
}
