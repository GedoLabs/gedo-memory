// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 db）只用到 getPool。引擎不再自己建 pg 连接池：调用时取 host.config.pgPool（组合根给的同一个池，或一个返回池的函数——与旧树一样首次用到才建），没绑宿主或没给就抛 pg_unavailable 点名缺什么（旧树 getPool 从不回 null，唯一的调用方 PgVectorIndex 也不判空；只在 MEMORY_STORE=pgvector / MEMORY_VECTOR_SHADOW=on 时才会被调到）。*/
import { config, isBound } from '../_host/binding.mjs';

function unavailable(why) {
  const e = new Error(`@gedo/memory: no PostgreSQL pool — ${why} (MEMORY_STORE=pgvector / MEMORY_VECTOR_SHADOW=on need host.config.pgPool)`);
  e.code = 'pg_unavailable';
  return e;
}

/** @returns {import('pg').Pool} */
export function getPool() {
  if (!isBound()) throw unavailable('no host bound');
  const p = config().pgPool;
  const pool = typeof p === 'function' ? p() : p;
  if (!pool || typeof pool.query !== 'function') throw unavailable('host.config.pgPool is not provided');
  return pool;
}
