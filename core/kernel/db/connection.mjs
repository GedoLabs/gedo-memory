// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * PostgreSQL 数据库连接
 * 
 * 使用 pg 库进行连接池管理
 */

import pg from 'pg';

const { Pool } = pg;

// 数据库配置——在 getPool() 第一次被调用时才读 env（内核规矩 3：import 期不读连接配置、不建池；旧实现是模块顶上的常量）
function buildConfig() {
  return {
    // 兜底值只能是本机开发值：本文件会同步进开源仓 GedoLabs/OpenGedo，禁止把任何真实主机/口令写成默认值。
    host: process.env.POSTGRES_HOST || 'localhost',
    port: parseInt(process.env.POSTGRES_PORT || '5432'),
    database: process.env.POSTGRES_DB || 'gedoai',
    user: process.env.POSTGRES_USER || 'gedo',
    password: process.env.POSTGRES_PASSWORD || 'gedo_dev_password',
    // 连接池配置
    max: parseInt(process.env.POSTGRES_POOL_MAX || '10'),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  };
}

// 创建连接池
let pool = null;

export function getPool() {
  if (!pool) {
    pool = new Pool(buildConfig());
    
    // 连接错误处理
    pool.on('error', (err) => {
      console.error('[DB] Unexpected error on idle client', err);
    });
    
    // 连接成功日志
    pool.on('connect', () => {
      console.log('[DB] New client connected to PostgreSQL');
    });
  }
  return pool;
}

/**
 * 数据库操作封装
 */
export class Database {
  /** 池惰性取：旧实现在构造函数里 getPool()，于是底下 `export const db = new Database()` 在 import 期就建了池（内核规矩 3 不许）。 */
  get pool() {
    return getPool();
  }

  /**
   * 执行单条查询，返回第一行
   */
  async query(sql, params = []) {
    const client = await this.pool.connect();
    try {
      const result = await client.query(sql, params);
      return result.rows[0] || null;
    } finally {
      client.release();
    }
  }

  /**
   * 执行查询，返回所有行
   */
  async queryAll(sql, params = []) {
    const client = await this.pool.connect();
    try {
      const result = await client.query(sql, params);
      return result.rows;
    } finally {
      client.release();
    }
  }

  /**
   * 执行事务
   */
  async transaction(callback) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * 健康检查
   */
  async healthCheck() {
    try {
      const result = await this.query('SELECT NOW() as now');
      return { ok: true, time: result?.now };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  /**
   * 关闭连接池
   */
  async close() {
    if (pool) {
      await pool.end();
      pool = null;
    }
  }
}

// 导出单例
export const db = new Database();

export default { getPool, Database, db };

















