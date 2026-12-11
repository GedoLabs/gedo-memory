// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * MemoryStore factory (P0.5 → v2 D-2)
 *
 * Single entry point for business code to obtain the memory store:
 *
 *   import { getMemoryStore } from '../memory/store/index.mjs';
 *   const store = getMemoryStore();
 *
 * 进程级单例。后端选择（必须**显式**，拼错抛错——与 STORE_BACKEND / RECORDS_BACKEND 同纪律）：
 *
 *   MEMORY_STORE=file      （缺省）FileMemoryStore：全部在文件轨
 *   MEMORY_STORE=pgvector  HybridMemoryStore(pgvector)：episodes 仍在文件轨，向量索引在 pgvector；
 *                          MEMORY_VECTOR_MIRROR_FILE=off 关掉文件镜像（观察期结束再关）
 *   MEMORY_VECTOR_SHADOW=on（与 MEMORY_STORE=file 搭配）HybridMemoryStore(shadow)：读文件、写双份，
 *                          先把 PG 索引填满、跑 scripts/verify-vector-topk.mjs 看重合率 > 0.9 再切
 *
 * Keeping selection here means swapping the backing store is a one-place change
 * with zero churn in the ~dozen business modules that consume the interface.
 */

import { FileMemoryStore } from './FileMemoryStore.mjs';
import { HybridMemoryStore } from './HybridMemoryStore.mjs';
import { PgVectorIndex } from './PgVectorIndex.mjs';
import { getPool } from '../../db/connection.mjs';
import { tapMemoryStore } from '../../_host/events.mjs'; // @memory-event

let _instance = null;

export function memoryStoreBackendName(env = process.env) {
  const v = String(env.MEMORY_STORE || 'file').toLowerCase();
  if (v !== 'file' && v !== 'pgvector') {
    throw new Error(`invalid MEMORY_STORE "${v}" — expected "file" or "pgvector"`);
  }
  return v;
}

export function memoryVectorShadowEnabled(env = process.env) {
  return String(env.MEMORY_VECTOR_SHADOW || 'off').toLowerCase() === 'on';
}

/**
 * @returns {import('./MemoryStore.mjs').MemoryStore}
 */
export function getMemoryStore() {
  if (_instance) return _instance;
  const backend = memoryStoreBackendName();
  if (backend === 'pgvector' || memoryVectorShadowEnabled()) {
    // PgVectorIndex 惰性连库（首次调用才 query）；getPool 由 db/connection.mjs 静态提供，
    // 它本就被 lib/store-pg.mjs 同步引入，这里不新增依赖面。
    const index = new PgVectorIndex({ getPool });
    const mirrorFile = String(process.env.MEMORY_VECTOR_MIRROR_FILE || 'on').toLowerCase() !== 'off';
    _instance = tapMemoryStore(new HybridMemoryStore({ index, mode: backend === 'pgvector' ? 'pgvector' : 'shadow', mirrorFile })); // @memory-event
    return _instance;
  }
  _instance = tapMemoryStore(new FileMemoryStore()); // @memory-event
  return _instance;
}

/** Test/diagnostics helper: reset the singleton (e.g. to inject a stub adapter). */
export function _setMemoryStore(instance) {
  _instance = instance;
}

export { MemoryStore } from './MemoryStore.mjs';
export { FileMemoryStore } from './FileMemoryStore.mjs';
export { HybridMemoryStore } from './HybridMemoryStore.mjs';
export { PgVectorIndex } from './PgVectorIndex.mjs';
export default { getMemoryStore, _setMemoryStore };
