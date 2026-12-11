// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 真引擎的测试宿主：测试台的假内核 + 假宿主（core/testkit），端口用 host/fake-ports.mjs，数据根是临时目录。
 * 真引擎（api.mjs createApi）装在它上面就是 §10.2 ③「孤立起动」：不碰旧树、不起数据库、不连模型。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import manifest from '../../manifest.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import { createFakeKernel } from '../../../testkit/fake-kernel.mjs';
import { createFakeHost } from '../../../testkit/fake-host.mjs';

export async function createRealTestHost({ ports, config = {}, kernel = createFakeKernel() } = {}) {
  // 缺省用本次运行的数据根（vitest.config.mjs 定的 GEDO_DATA_DIR）：引擎有几个文件在装载时就定下数据根，换目录它们看不见。
  // 用例之间靠各自的用户 id 隔离（与旧树测试同）。
  const own = !config.dataDir && !process.env.GEDO_DATA_DIR;
  const dataDir = config.dataDir ?? process.env.GEDO_DATA_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-memory-'));
  const p = ports ?? createFakePorts();
  const events = [];
  const host = await createFakeHost({ manifest, kernel, modules: {}, ports: p, config: { ...config, dataDir } });
  const emit = host.emit;
  host.emit = (name, payload) => { events.push({ name, payload }); return emit(name, payload); };
  return { host, kernel, ports: p, events, dataDir, cleanup: () => { if (own) fs.rmSync(dataDir, { recursive: true, force: true }); } };
}
