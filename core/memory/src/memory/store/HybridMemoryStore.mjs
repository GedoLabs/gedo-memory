// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * HybridMemoryStore — 文件轨 + pgvector 向量索引（架构升级方案 v2 D-2「向量最小面」）。
 *
 * 只覆盖 MemoryStore 的向量面（5 个写读方法 + 2 个对账方法 + 删除/清库的级联），其余全部继承
 * FileMemoryStore：profile / working / episodes / conflicts / narrative … 一个字不动。两种模式：
 *
 *   mode='shadow'    读文件（行为与 FileMemoryStore 完全一致），写**双份**（文件 + PG，PG 失败只计数告警）。
 *                    生产先开这个把索引填满、跑 scripts/verify-vector-topk.mjs 看 top-k 重合率。
 *   mode='pgvector'  读 PG（top-k 后回文件轨 join 出完整 episode），写 PG；mirrorFile=true 时文件也照写，
 *                    切回 MEMORY_STORE=file 的回滚物料随时是新的（观察期结束再关）。
 *
 * 契约变化只有一条：pgvector 模式下 searchEpisodesByVector / getEpisodesMissingEmbedding /
 * listEmbeddedEpisodeIds / pruneOrphanEmbeddings / saveEpisodeEmbedding* / wipeUserMemory 返回 Promise。调用点都在
 * async 链上并已 await（对文件版的同步返回值 await 无副作用）。
 *
 * 删除不留向量：删除路径本身一直有级联
 * （removeEpisode / wipeUserMemory），漏的是**删除那一刻还在路上的嵌入**——写向量前后各对一次文件轨，
 * 见 _liveEntries / _dropVanished。存量孤儿用 scripts/prune-orphan-embeddings.mjs 盘点。
 *
 * 方法在构造器里绑定到实例：context-builder 等消费方是解构调用（const { searchEpisodesByVector } = getMemoryStore()）。
 */
import { FileMemoryStore } from './FileMemoryStore.mjs';
import * as Metrics from '../../lib/metrics.mjs';

const VECTOR_METHODS = [
  'saveEpisodeEmbedding', 'saveEpisodeEmbeddingsBatch', 'removeEpisodeEmbedding', 'searchEpisodesByVector',
  'getEpisodesMissingEmbedding', 'listEmbeddedEpisodeIds', 'pruneOrphanEmbeddings', 'scoreEpisodesByVector',
  'removeEpisode', 'deleteEpisode', 'wipeUserMemory',
];

export class HybridMemoryStore extends FileMemoryStore {
  /**
   * @param {{ index: import('./PgVectorIndex.mjs').PgVectorIndex, mode?: 'shadow'|'pgvector', mirrorFile?: boolean, log?: Console }} opts
   */
  constructor({ index, mode = 'pgvector', mirrorFile = true, log = console }) {
    super();
    if (!index) throw new Error('[HybridMemoryStore] 缺 index');
    if (mode !== 'shadow' && mode !== 'pgvector') throw new Error(`[HybridMemoryStore] mode 必须是 shadow | pgvector，收到 "${mode}"`);
    this.index = index;
    this.mode = mode;
    this.mirrorFile = mode === 'shadow' ? true : mirrorFile;
    this.log = log;
    for (const m of VECTOR_METHODS) this[m] = this[m].bind(this);
  }

  get kind() { return this.mode === 'shadow' ? 'file+shadow-pgvector' : (this.mirrorFile ? 'pgvector+mirror-file' : 'pgvector'); }

  /** 影子写：PG 失败绝不影响文件轨结果，只计数 + 告警。 */
  _shadow(promise, what) {
    return promise.catch((err) => {
      Metrics.incr('memory_pgvector_shadow_error_total');
      this.log.warn(`[memory] pgvector 影子写失败（${what}）:`, err && err.message);
      return null;
    });
  }

  // ── 写 ──────────────────────────────────────────────────────────────
  //
  // 嵌入是先 await 模型、再落库的：写入即嵌几百毫秒，夜间补嵌一批 32 条几秒，补嵌脚本更是在另一个进程里
  // 一跑几小时。这段时间里 episode 被删（删除 / 撤销收下 / 注销），向量照样写进来，就是一条文件轨里已经
  // 没有的孤儿行——检索时 join 丢掉、不报错，但删掉的内容的向量留在了库里。所以写前、写后各对一次文件轨。

  /**
   * 写前：已经没了的条目不写。文件那份（镜像 / 影子）也不写——注销之后它会把 data/memories/{uid}/ 重新建出来。
   * 检查与文件写在同一个同步段里，同进程的删除插不进来。
   */
  _liveEntries(userId, entries) {
    const list = (entries || []).filter((e) => e?.episodeId);
    if (!list.length) return list;
    const live = this.existingEpisodeIds(userId, list.map((e) => e.episodeId));
    const kept = list.filter((e) => live.has(e.episodeId));
    if (kept.length < list.length) Metrics.incr('memory_vector_write_vanished_total', list.length - kept.length);
    return kept;
  }

  /**
   * 写后：upsert 在路上时 episode 被删，删除那一侧的 DELETE 可能先于这条 INSERT 落库。删除一律先改文件、
   * 再发 DELETE（removeEpisode / wipeUserMemory），所以 upsert 返回（已提交）之后再看一眼文件轨就够了：
   * 文件里已经没了 → 这里补删；文件里还在 → 之后那次删除发出的 DELETE 必然排在这条 INSERT 之后，删得到。
   * 看的是共享的文件轨而不是进程内状态，所以补嵌脚本写、服务进程删的跨进程情形同样成立。
   * @returns {Promise<number>} 补删条数
   */
  async _dropVanished(userId, ids) {
    const live = this.existingEpisodeIds(userId, ids);
    const gone = ids.filter((id) => !live.has(id));
    for (const id of gone) await this.index.remove(userId, id);
    if (gone.length) Metrics.incr('memory_vector_write_vanished_total', gone.length);
    return gone.length;
  }

  saveEpisodeEmbedding(userId, episodeId, vector, meta) {
    if (!this._liveEntries(userId, [{ episodeId }]).length) return this.mode === 'shadow' ? false : Promise.resolve(false);
    if (this.mode === 'shadow') {
      const ok = super.saveEpisodeEmbedding(userId, episodeId, vector, meta);
      if (ok) this._shadow(this.index.upsert(userId, episodeId, vector, meta).then(() => this._dropVanished(userId, [episodeId])), 'upsert');
      return ok;
    }
    if (this.mirrorFile) super.saveEpisodeEmbedding(userId, episodeId, vector, meta);
    return this.index.upsert(userId, episodeId, vector, meta)
      .then(async (ok) => ok && !(await this._dropVanished(userId, [episodeId])));
  }

  saveEpisodeEmbeddingsBatch(userId, entries) {
    const live = this._liveEntries(userId, entries);
    const ids = live.map((e) => e.episodeId);
    if (this.mode === 'shadow') {
      const n = live.length ? super.saveEpisodeEmbeddingsBatch(userId, live) : 0;
      if (n) this._shadow(this.index.upsertBatch(userId, live).then(() => this._dropVanished(userId, ids)), 'upsertBatch');
      return n;
    }
    if (!live.length) return Promise.resolve(0);
    if (this.mirrorFile) super.saveEpisodeEmbeddingsBatch(userId, live);
    return this.index.upsertBatch(userId, live)
      .then(async (n) => (n ? Math.max(0, n - await this._dropVanished(userId, ids)) : 0));
  }

  removeEpisodeEmbedding(userId, episodeId) {
    if (this.mode === 'shadow') {
      const ok = super.removeEpisodeEmbedding(userId, episodeId);
      this._shadow(this.index.remove(userId, episodeId), 'remove');
      return ok;
    }
    if (this.mirrorFile) super.removeEpisodeEmbedding(userId, episodeId);
    return this.index.remove(userId, episodeId);
  }

  // 文件轨的 removeEpisode 自己会清 embeddings.json 里的向量；PG 那份要在这里级联（影子/镜像两种模式都要）。
  // 返回值保持同步（路由与隐私测试依赖），PG 删除走影子通道；漏网的由 janitor E2 清孤儿兜底。
  removeEpisode(userId, episodeId, changeMeta) {
    const rec = super.removeEpisode(userId, episodeId, changeMeta);
    if (rec) this._shadow(this.index.remove(userId, episodeId), 'remove(cascade)');
    return rec;
  }

  deleteEpisode(userId, episodeId, changeMeta) {
    return !!this.removeEpisode(userId, episodeId, changeMeta);
  }

  // 注销：pgvector 模式下返回 Promise，等 PG 行删完、失败就 reject——注销路由 await 它并把失败记进 residue。
  // 夜间对账只走现存账号，注销账号漏下的行不会再有人来清。影子模式文件是主，PG 照旧走影子通道。
  wipeUserMemory(userId) {
    const r = super.wipeUserMemory(userId);
    if (this.mode === 'shadow') {
      this._shadow(this.index.wipeUser(userId), 'wipeUser');
      return r;
    }
    return this.index.wipeUser(userId).then(() => r);
  }

  // ── 读 ──────────────────────────────────────────────────────────────
  searchEpisodesByVector(userId, queryVector, opts = {}) {
    if (this.mode === 'shadow') return super.searchEpisodesByVector(userId, queryVector, opts);
    return this._searchPg(userId, queryVector, opts);
  }

  /**
   * TSS 语义项补分（recall.mjs，ASSESSMENT P4a）。影子模式读文件；pgvector 模式下文件镜像开着（缺省）也读文件——
   * 镜像与 PG 是同一批向量，按 id 取几个分不值得一次往返。镜像关了就不补（语义项照旧记 0，与改动前一致）。
   */
  /**
   * pgvector 模式一律问索引，不读文件镜像：embeddings.json 是带缩进的整份 JSON，每存一条向量矩阵缓存就作废，
   * 下一次召回又整份解析——生产上最大的一份 35 MB，一次几百毫秒、上百 MB 的瞬时堆（12-09 堆耗尽）。
   * 索引问不到（PG 抖动）就回空表：调用方本来就按「补不到记 0」处理，不让召回失败。
   */
  scoreEpisodesByVector(userId, queryVector, ids) {
    if (this.mode === 'shadow') return super.scoreEpisodesByVector(userId, queryVector, ids);
    return this.index.score(userId, queryVector, ids).catch((err) => {
      Metrics.incr('memory_pgvector_score_error_total');
      this.log.warn('[memory] pgvector 打分失败（scoreEpisodesByVector）:', err && err.message);
      return new Map();
    });
  }

  async _searchPg(userId, queryVector, { topK = 20, includeExcluded = false } = {}) {
    if (!Array.isArray(queryVector) || queryVector.length === 0) return [];
    // 多取一倍：join 时孤儿（episode 已删）与 ai_excluded 会被丢掉，与文件版「全量打分再截」等价
    const scored = await this.index.search(userId, queryVector, { topK: Math.min(2000, topK * 2) });
    if (!scored.length) return [];
    const epMap = new Map(this.listEpisodes(userId, { limit: 100000, includeExcluded }).map((e) => [e.id, e]));
    const out = [];
    for (const { id, vector_score } of scored) {
      const ep = epMap.get(id);
      if (ep) out.push({ ...ep, vector_score });
      if (out.length >= topK) break;
    }
    return out;
  }

  getEpisodesMissingEmbedding(userId, opts = {}) {
    if (this.mode === 'shadow') return super.getEpisodesMissingEmbedding(userId, opts);
    const { limit = 1000 } = opts;
    return this.index.listIds(userId).then((have) =>
      this.listEpisodes(userId, { limit: 100000, includeExcluded: true }).filter((e) => !have.has(e.id)).slice(0, limit));
  }

  listEmbeddedEpisodeIds(userId) {
    if (this.mode === 'shadow') return super.listEmbeddedEpisodeIds(userId);
    return this.index.listIds(userId);
  }

  pruneOrphanEmbeddings(userId, keepIds) {
    if (this.mode === 'shadow') {
      const n = super.pruneOrphanEmbeddings(userId, keepIds);
      this._shadow(this.index.prune(userId, keepIds), 'prune');
      return n;
    }
    if (this.mirrorFile) super.pruneOrphanEmbeddings(userId, keepIds);
    return this.index.prune(userId, keepIds);
  }
}
