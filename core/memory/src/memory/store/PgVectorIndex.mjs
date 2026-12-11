// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * PgVectorIndex — episode 向量索引的 pgvector 实现（架构升级方案 v2 D-2「向量最小面」）。
 *
 * 只管向量：upsert / 批量 / remove / top-k / 清单 / 盘点 / 清孤儿 / 清用户。episodes 本体不在这里——
 * HybridMemoryStore 拿到 [{id, vector_score}] 之后再回文件轨 join，返回形状与文件版
 * searchEpisodesByVector 逐字一致。
 *
 * 约束：
 *   - 全部异步（真库往返）。文件版是同步的，调用点（context-builder / mcp / embedding.mjs / janitor）
 *     已改成 await——对同步返回值 await 无副作用，所以两个后端共用同一批调用点。
 *   - 维度守卫：列声明 vector(1024)，写入前过滤维度不符的向量（写进去会直接报错），读侧只对
 *     dim = 查询维度的行打分。与文件版 dim guard 语义相同。
 *   - 失败不吞：写失败抛错由调用方决定（embedding.mjs 本来就 catch 成 false），读失败抛错由
 *     调用方降级为纯关键词（context-builder / mcp 已有 try）。
 */
import * as Metrics from '../../lib/metrics.mjs';
import { getEmbeddingProvider } from '../embedding-providers.mjs';

const DEFAULT_DIM = Number(process.env.EMBEDDING_DIM || 1024);

function activeModelOrNull() {
  try { return getEmbeddingProvider().model || null; } catch { return null; }
}

function toLiteral(vector) {
  // pgvector 文本格式：'[0.1,0.2,...]'。Float32 精度足够（嵌入模型输出本身就是 float32）。
  let s = '[';
  for (let i = 0; i < vector.length; i++) { if (i) s += ','; s += Number(vector[i]); }
  return s + ']';
}

export class PgVectorIndex {
  /**
   * @param {{ getPool: () => import('pg').Pool, dim?: number, log?: Console }} deps
   */
  constructor({ getPool, dim = DEFAULT_DIM, log = console }) {
    this.getPool = getPool;
    this.dim = dim;
    this.log = log;
    this._ready = null;
    this._iterativeScan = false;
  }

  get kind() { return 'pgvector'; }

  /** 首次使用探一次扩展版本：>= 0.8 用 iterative_scan（过滤后拿满 k），否则只靠 ef_search。 */
  async ensureReady() {
    if (this._ready) return this._ready;
    this._ready = (async () => {
      const { rows } = await this.getPool().query("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
      const ver = rows[0]?.extversion || null;
      if (!ver) throw new Error('[pgvector] 扩展 vector 未安装：先跑 db/migrate.mjs --only 2026_09_memory_vectors');
      const [maj, min] = ver.split('.').map(Number);
      this._iterativeScan = maj > 0 || min >= 8;
      this.version = ver;
      return ver;
    })();
    return this._ready;
  }

  _accept(vector) {
    return Array.isArray(vector) && vector.length === this.dim && vector.every((x) => Number.isFinite(x));
  }

  async upsert(userId, episodeId, vector, meta = {}) {
    return (await this.upsertBatch(userId, [{ episodeId, vector, meta }])) === 1;
  }

  /** @returns {Promise<number>} 实际写入条数（维度不符的静默跳过并计数） */
  async upsertBatch(userId, entries) {
    await this.ensureReady();
    const valid = [];
    for (const e of entries || []) {
      if (!e?.episodeId) continue;
      if (!this._accept(e.vector)) { Metrics.incr('memory_pgvector_dim_rejected_total'); continue; }
      valid.push(e);
    }
    if (!valid.length) return 0;
    const CHUNK = 100;
    for (let i = 0; i < valid.length; i += CHUNK) {
      const batch = valid.slice(i, i + CHUNK);
      const params = [];
      const tuples = batch.map((e, j) => {
        const m = e.meta || {};
        params.push(userId, e.episodeId, e.vector.length, m.provider || null, m.model || null, m.source_hash || null, toLiteral(e.vector));
        const b = j * 7;
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}::vector)`;
      });
      await this.getPool().query(
        `INSERT INTO memory_episode_embeddings (user_id, episode_id, dim, provider, model, source_hash, embedding)
         VALUES ${tuples.join(',')}
         ON CONFLICT (user_id, episode_id) DO UPDATE SET
           dim = EXCLUDED.dim, provider = EXCLUDED.provider, model = EXCLUDED.model,
           source_hash = EXCLUDED.source_hash, embedding = EXCLUDED.embedding, updated_at = now()`,
        params,
      );
    }
    Metrics.incr('memory_pgvector_upsert_total', valid.length);
    return valid.length;
  }

  async remove(userId, episodeId) {
    const { rowCount } = await this.getPool().query(
      'DELETE FROM memory_episode_embeddings WHERE user_id = $1 AND episode_id = $2', [userId, episodeId],
    );
    return rowCount > 0;
  }

  /**
   * 余弦 top-k：返回 [{ id, vector_score }]，高分在前；只打分 dim = 查询维度的行。
   * 多取一倍再由调用方 join 过滤（孤儿 / ai_excluded 会被丢掉），与文件版「多算再截」一致。
   */
  async search(userId, queryVector, { topK = 20 } = {}) {
    if (!Array.isArray(queryVector) || queryVector.length === 0) return [];
    await this.ensureReady();
    if (queryVector.length !== this.dim) return [];   // 维度守卫：与列不符直接空集（文件版是逐行跳过，等价）
    let qsq = 0;
    for (let k = 0; k < queryVector.length; k++) qsq += queryVector[k] * queryVector[k];
    if (qsq === 0) return [];
    const limit = Math.max(1, Math.min(2000, topK));
    const done = Metrics.startTimer();
    const client = await this.getPool().connect();
    try {
      await client.query('BEGIN');
      // ef_search ≥ 取回条数才有意义；过滤（user_id）后 HNSW 会丢结果，0.8+ 的 iterative_scan 补齐
      await client.query(`SET LOCAL hnsw.ef_search = ${Math.min(1000, Math.max(40, limit * 2))}`);
      if (this._iterativeScan) await client.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order'");
      // 模型守卫：同维不同模型（bge-m3 → qwen3-embedding:0.6b 都是 1024）的行不能比
      const { rows } = await client.query(
        `SELECT episode_id AS id, 1 - (embedding <=> $2::vector) AS vector_score
           FROM memory_episode_embeddings
          WHERE user_id = $1 AND dim = $3 AND ($5::text IS NULL OR model IS NULL OR model = $5)
          ORDER BY embedding <=> $2::vector
          LIMIT $4`,
        [userId, toLiteral(queryVector), queryVector.length, limit, activeModelOrNull()],
      );
      await client.query('COMMIT');
      Metrics.observeNamed('memory_pgvector_search', done());
      return rows.map((r) => ({ id: r.id, vector_score: Number(r.vector_score) }));
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 连接已断 */ }
      Metrics.incr('memory_pgvector_search_error_total');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * 给定一组 episode，回它们与查询向量的余弦：episodeId → 分数。只含表里有、维度与模型都对得上的那些
   * （与 search 同一套守卫）。不走 HNSW：按主键取这几行直接算，候选通常几十条。
   * 召回的语义项回填用（recall.mjs backfillSimilarities）——此前这一步读的是文件镜像 embeddings.json。
   * @returns {Promise<Map<string, number>>}
   */
  async score(userId, queryVector, ids) {
    const out = new Map();
    const want = [...new Set((ids || []).map((id) => String(id || '')).filter(Boolean))].slice(0, 2000);
    if (!Array.isArray(queryVector) || queryVector.length === 0 || !want.length) return out;
    await this.ensureReady();
    if (queryVector.length !== this.dim) return out;
    let qsq = 0;
    for (let k = 0; k < queryVector.length; k++) qsq += queryVector[k] * queryVector[k];
    if (qsq === 0) return out;
    const { rows } = await this.getPool().query(
      `SELECT episode_id AS id, 1 - (embedding <=> $2::vector) AS vector_score
         FROM memory_episode_embeddings
        WHERE user_id = $1 AND episode_id = ANY($4::text[]) AND dim = $3
          AND ($5::text IS NULL OR model IS NULL OR model = $5)`,
      [userId, toLiteral(queryVector), queryVector.length, want, activeModelOrNull()],
    );
    for (const r of rows) {
      const v = Number(r.vector_score);
      if (Number.isFinite(v)) out.set(r.id, v);
    }
    return out;
  }

  /** episodeId → dim（对账用，与文件版 listEmbeddedEpisodeIds 同形；别的模型产出的行不算）。 */
  async listIds(userId) {
    const { rows } = await this.getPool().query(
      `SELECT episode_id, dim FROM memory_episode_embeddings
        WHERE user_id = $1 AND ($2::text IS NULL OR model IS NULL OR model = $2)`,
      [userId, activeModelOrNull()],
    );
    return new Map(rows.map((r) => [r.episode_id, r.dim]));
  }

  /** 表里出现过的全部 user_id（孤儿盘点脚本用：注销账号的行只能从这一侧找到）。 */
  async listUserIds() {
    const { rows } = await this.getPool().query('SELECT DISTINCT user_id FROM memory_episode_embeddings ORDER BY user_id');
    return rows.map((r) => r.user_id);
  }

  /**
   * 某用户的全部行（不带向量本体）。与 listIds 不同，**不按当前模型过滤**：盘点孤儿时
   * 换模型前留下的旧行（10-23 那条 bge-m3）也得看得见。
   * @returns {Promise<Array<{episode_id: string, dim: number, model: string|null, updated_at: Date}>>}
   */
  async listRows(userId) {
    const { rows } = await this.getPool().query(
      `SELECT episode_id, dim, model, updated_at FROM memory_episode_embeddings
        WHERE user_id = $1 ORDER BY updated_at`,
      [userId],
    );
    return rows;
  }

  async count(userId) {
    const { rows } = await this.getPool().query(
      'SELECT count(*)::int AS n FROM memory_episode_embeddings WHERE user_id = $1', [userId],
    );
    return rows[0]?.n || 0;
  }

  /** 清孤儿：不在 keepIds 里的行删掉；返回删除条数。 */
  async prune(userId, keepIds) {
    const keep = [...keepIds];
    const { rowCount } = await this.getPool().query(
      'DELETE FROM memory_episode_embeddings WHERE user_id = $1 AND NOT (episode_id = ANY($2::text[]))',
      [userId, keep],
    );
    return rowCount;
  }

  async wipeUser(userId) {
    const { rowCount } = await this.getPool().query('DELETE FROM memory_episode_embeddings WHERE user_id = $1', [userId]);
    return rowCount;
  }
}
