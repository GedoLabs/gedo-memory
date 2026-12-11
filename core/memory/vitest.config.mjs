// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { defineConfig } from 'vitest/config';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 与旧树 同一个约定：每次运行一个临时数据根，测试碰不到真数据。
// 引擎里有 7 个文件在装载时就定下数据根（旧树就是这样），所以它得在任何测试 import 引擎之前定好——env 里给。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEST_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'gedo-memory-test-'));
process.env.GEDO_DATA_DIR = TEST_DATA_DIR;

export default defineConfig({
  // context.test 经相对路径摸到 chat/context → roles-catalog 的 `@gedo/runtime/contract`：
  // 跑 memory 时 chat 还没 npm ci，chat/node_modules 里没有 runtime 链——这里钉到源文件。
  resolve: {
    alias: {
      '@gedo/runtime/contract': path.resolve(HERE, '../runtime/contract/index.mjs'),
      '@gedo/kernel/platform': path.resolve(HERE, '../kernel/platform/index.mjs'),
    },
  },
  test: {
    env: { GEDO_DATA_DIR: TEST_DATA_DIR, ENABLE_LLM: 'false' },
    // 同一次运行共用一个数据根（与旧树同）：文件之间串行，免得两个 worker 同时写同一个人的文件
    fileParallelism: false,
    // afterAll / afterEach 按登记的反序跑：搬来的旧测试在 import 期就由 test/helpers/ported-host.mjs 登记了解绑，
    // 文件自己的收尾（删账号、删卡）后登记、先跑，跑的时候宿主还绑着
    sequence: { hooks: 'stack' },
  },
});
