// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * getPool 在没有 DATABASE_URL / POSTGRES_* 时的旧语义：返回一个按本机开发缺省值配置的池（localhost:5432 / gedoai / gedo），
 * **不连库**（pg 的 Pool 要到第一次 connect()/query() 才开 socket），进程内单例；import 期一个池都不建。
 *
 * 观测「建了几个池」的办法：connection.mjs 在 import 期 `const { Pool } = pg` 解构，所以先 import 同一个 pg（CJS 单例），
 * 把 pg.Pool 换成计数子类，再动态 import connection.mjs——它拿到的就是计数子类。不往 connection.mjs 里加测试缝。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

for (const k of Object.keys(process.env)) if (k === 'DATABASE_URL' || k.startsWith('POSTGRES_') || k.startsWith('PG')) delete process.env[k];

const RealPool = pg.Pool;
const built = [];
pg.Pool = class CountingPool extends RealPool {
  constructor(opts) { super(opts); built.push(this); }
};

const conn = await import('../../db/connection.mjs');
const { getPool, db, Database } = conn;

test('import 期不建池', () => {
  assert.equal(built.length, 0, 'connection.mjs 一 import 就 new Pool 了');
  assert.ok(db instanceof Database);
});

test('getPool：没有任何 PG 配置 → 本机开发缺省值、不连库、单例', async () => {
  const pool = getPool();
  assert.equal(built.length, 1);
  assert.equal(pool, built[0]);
  assert.equal(getPool(), pool, '第二次 getPool() 要是同一个池');
  assert.equal(db.pool, pool, 'Database 单例也经同一个 getPool()');
  assert.equal(pool.options.host, 'localhost');
  assert.equal(pool.options.port, 5432);
  assert.equal(pool.options.database, 'gedoai');
  assert.equal(pool.options.user, 'gedo');
  assert.equal(pool.options.max, 10);
  assert.equal(pool.options.connectionTimeoutMillis, 5000);
  // 不连库：没有客户端、没有等待者
  assert.equal(pool.totalCount, 0);
  assert.equal(pool.idleCount, 0);
  assert.equal(pool.waitingCount, 0);
  assert.deepEqual(process.getActiveResourcesInfo().filter((x) => /^(TCP|TLS|GetAddrInfo)/i.test(x)), []);
});

test('db.close() 收掉池，之后 getPool() 再建一个新的（配置在建池时才读 env）', async () => {
  await db.close();
  assert.equal(built.length, 1, 'close 不该建池');
  process.env.POSTGRES_HOST = 'db.internal.test';
  process.env.POSTGRES_PORT = '6543';
  process.env.POSTGRES_POOL_MAX = '3';
  try {
    const next = getPool();
    assert.equal(built.length, 2);
    assert.notEqual(next, built[0]);
    assert.equal(next.options.host, 'db.internal.test');
    assert.equal(next.options.port, 6543);
    assert.equal(next.options.max, 3);
    assert.equal(next.totalCount, 0, '建池不等于连库');
    await next.end();
  } finally {
    delete process.env.POSTGRES_HOST; delete process.env.POSTGRES_PORT; delete process.env.POSTGRES_POOL_MAX;
  }
});
