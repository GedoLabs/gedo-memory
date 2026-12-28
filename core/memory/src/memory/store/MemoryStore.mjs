// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * MemoryStore — Port / Interface (P0.5)
 *
 * The single seam through which ALL business code accesses long-term memory.
 * Business code (server endpoints, conversation/extract services, engines,
 * agent cron) MUST depend only on this interface and obtain an instance via
 * `getMemoryStore()` from ./index.mjs — it must NEVER read or write
 * profile.json / working.json / episodes/*.jsonl directly.
 *
 * Why: today the live store is per-user JSON files (FileMemoryStore wraps
 * memory-file.service.mjs). Tomorrow we want to swap in Postgres + pgvector
 * (PgMemoryStore) with zero business-code churn. Keeping every read/write,
 * recall, consolidation and identity update behind this contract makes that
 * migration a one-line factory change.
 *
 * This base class documents the contract and throws for any method an adapter
 * forgets to implement. Adapters: FileMemoryStore (now), PgMemoryStore (later).
 *
 * Shapes (Profile, WorkingMemory, Episode, …) are defined in ../types.mjs;
 * methods here delegate to behaviour identical to the corresponding
 * memory-file.service.mjs functions so the file→pg swap is observable-free.
 *
 * NOTE: the surface below is the *current* (P0.5) surface — exactly the
 * functions that exist today. Later phases extend the interface additively:
 *   P1 Recall  → searchEpisodesByVector(), appendRawEvent()/listRawEvents()
 *   P2 State   → getStateSnapshot()/saveStateSnapshot()
 *   P3 Identity→ getIdentityVersions()/appendIdentityVersion()
 *   P4 Narrative→ getNarrative()/saveNarrative()
 * Each new method is added here (documented) and to every adapter together.
 */

function notImplemented(method) {
  throw new Error(`[MemoryStore] ${method}() not implemented by this adapter`);
}

export class MemoryStore {
  constructor() {
    // Auto-bind every method to the instance so consumers may safely destructure
    // (`const { getProfile } = getMemoryStore()`) without losing `this`. This keeps
    // the migration low-churn (consumers change only their import line) and stays
    // correct for future adapters whose methods DO use `this` (e.g. PgMemoryStore.db).
    let proto = Object.getPrototypeOf(this);
    while (proto && proto !== Object.prototype) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor') continue;
        // Walk child→parent; the most-derived definition wins. Skip names already
        // bound from a subclass so base-class stubs never clobber real overrides.
        if (Object.prototype.hasOwnProperty.call(this, name)) continue;
        const desc = Object.getOwnPropertyDescriptor(proto, name);
        if (desc && typeof desc.value === 'function') this[name] = desc.value.bind(this);
      }
      proto = Object.getPrototypeOf(proto);
    }
  }

  /** Adapter identifier, e.g. 'file' | 'postgres'. Used for logging/diagnostics. */
  get kind() { return 'abstract'; }

  // ── Profile (L1 Core Identity + L3 Semantic Long-Term) ────────────
  /** @param {string} userId @returns {object} profile (auto-created/migrated if absent) */
  getProfile(userId) { return notImplemented('getProfile'); }
  /** Deep-merge a partial patch into the profile. @param {string} userId @param {object} patch */
  updateProfile(userId, patch) { return notImplemented('updateProfile'); }
  // 时期（MEMORY_LIFE_REDESIGN_2026-11 §3.3）：存在画像的 semantic_memory.life 里
  listPeriods(userId) { return notImplemented('listPeriods'); }
  savePeriod(userId, input, opts) { return notImplemented('savePeriod'); }
  deletePeriod(userId, id) { return notImplemented('deletePeriod'); }
  listDecisions(userId) { return notImplemented('listDecisions'); }
  saveDecision(userId, input, opts) { return notImplemented('saveDecision'); }
  deleteDecision(userId, id) { return notImplemented('deleteDecision'); }
  detectLifeConflicts(userId) { return notImplemented('detectLifeConflicts'); }
  resolveLifeConflict(userId, input) { return notImplemented('resolveLifeConflict'); }
  backfillEventTimes(userId, opts) { return notImplemented('backfillEventTimes'); }
  undoBackfill(userId, runId) { return notImplemented('undoBackfill'); }
  listDimensionSnapshots(userId) { return notImplemented('listDimensionSnapshots'); }
  /** Replace the whole profile (validated). @param {string} userId @param {object} newProfile */
  replaceProfile(userId, newProfile) { return notImplemented('replaceProfile'); }
  /** 生活偏好（G18）：只含受控词表那几项（budget_band / diet / pace / mobility / never）。@param {string} userId @returns {object} */
  getLifePreferences(userId) { return notImplemented('getLifePreferences'); }
  /** 整份替换生活偏好：入参里没有的词表项 = 删掉，同对象上的旧字段不动。@param {string} userId @param {object} preferences @returns {object} 实际落下的那份 */
  saveLifePreferences(userId, preferences) { return notImplemented('saveLifePreferences'); }

  // ── Working Memory (L2) ───────────────────────────────────────────
  /** @param {string} userId @returns {object} working memory (TTL-pruned on read) */
  getWorkingMemory(userId) { return notImplemented('getWorkingMemory'); }
  /** Apply a working-memory patch (goals/context/decisions/…). @param {string} userId @param {object} patch */
  updateWorkingMemory(userId, patch) { return notImplemented('updateWorkingMemory'); }

  // ── Episodic Memory (L4 raw episodes) ─────────────────────────────
  /** Append an episode. @param {string} userId @param {object} data {type,contentRaw,tags,source,contentStruct,reminderDate,confidence,impactScore,aiExcluded} @returns {object} episode */
  addEpisode(userId, data) { return notImplemented('addEpisode'); }
  /** List episodes (newest first). @param {string} userId @param {object} [opts] {type,since,limit,includeExcluded} */
  listEpisodes(userId, opts) { return notImplemented('listEpisodes'); }
  /**
   * Count episodes matching the same filters as listEpisodes — without materialising them.
   * 配额校验与额度面板只要一个数字；文件轨下这是逐行数，pg 轨下是一条 COUNT(*)。
   * @param {string} userId @param {object} [opts] {type,since,includeExcluded,dimension,sourceId,origin} @returns {number}
   */
  countEpisodes(userId, opts) { return notImplemented('countEpisodes'); }
  /** Keyword/substring search over episodes. @param {string} userId @param {string} query @param {object} [opts] {limit,includeExcluded} */
  searchEpisodes(userId, query, opts) { return notImplemented('searchEpisodes'); }
  /** Episodes not yet folded into semantic memory. @param {string} userId @param {object} [opts] {limit} */
  getUnconsolidatedEpisodes(userId, opts) { return notImplemented('getUnconsolidatedEpisodes'); }
  /** Mark episodes consolidated. @param {string} userId @param {string[]} episodeIds @param {object} [opts] {keptOut} */
  markEpisodesConsolidated(userId, episodeIds, opts) { return notImplemented('markEpisodesConsolidated'); }
  /** Bump usage_count (TSS access_freq). @param {string} userId @param {string} episodeId */
  incrementEpisodeUsage(userId, episodeId) { return notImplemented('incrementEpisodeUsage'); }
  incrementEpisodeCitation(userId, episodeId) { return notImplemented('incrementEpisodeCitation'); }
  /** Patch episode flags (e.g. ai_excluded). @param {string} userId @param {string} episodeId @param {object} patch */
  setEpisodeFlag(userId, episodeId, patch, changeMeta) { return notImplemented('setEpisodeFlag'); }
  /** Hard-delete an episode. @param {string} userId @param {string} episodeId @returns {boolean} */
  deleteEpisode(userId, episodeId, changeMeta) { return notImplemented('deleteEpisode'); }
  /** 删并返回被删记录（v2 B5，级联删旧层 item 用）；未命中 null */
  removeEpisode(userId, episodeId) { return notImplemented('removeEpisode'); }
  /** 给定 id 里哪些 episode 还在（不论状态；只有硬删了的不在）。@param {string} userId @param {Iterable<string>} ids @returns {Set<string>} */
  existingEpisodeIds(userId, ids) { return notImplemented('existingEpisodeIds'); }
  /** 这些 id 现在各是哪一条：改正过的走到现在那一版，删掉的不在里面；锁着读不了是 null。@param {string} userId @param {Iterable<string>} ids @returns {Map<string, object>|null} */
  currentEpisodes(userId, ids) { return notImplemented('currentEpisodes'); }
  /** 说过「忘掉」、撤销时限也过了的那几条，在对话里可能写着的编号：翻历史时按它去掉抄着的原文。@param {string} userId @param {number} [now] @returns {Set<string>} */
  forgottenCopies(userId, now) { return notImplemented('forgottenCopies'); }

  // ── Episode embeddings (L4 vector index) [P1] ─────────────────────
  /** Persist an episode's embedding vector. @param {string} userId @param {string} episodeId @param {number[]} vector @param {object} [meta] {model} */
  saveEpisodeEmbedding(userId, episodeId, vector, meta) { return notImplemented('saveEpisodeEmbedding'); }
  saveEpisodeEmbeddingsBatch(userId, entries) { return notImplemented('saveEpisodeEmbeddingsBatch'); }
  /** Drop an episode's embedding. @param {string} userId @param {string} episodeId */
  removeEpisodeEmbedding(userId, episodeId) { return notImplemented('removeEpisodeEmbedding'); }
  /** Cosine-rank episodes vs a query vector. @param {string} userId @param {number[]} queryVector @param {object} [opts] {topK,includeExcluded} @returns {Array<object&{vector_score:number}>} */
  searchEpisodesByVector(userId, queryVector, opts) { return notImplemented('searchEpisodesByVector'); }
  /** 给定 episode 与查询的余弦（recall 的 TSS 语义项补分）。@returns {Map<string, number>} 没向量的不出现 */
  scoreEpisodesByVector(userId, queryVector, ids) { return notImplemented('scoreEpisodesByVector'); }
  /** Episodes lacking an embedding (for backfill). @param {string} userId @param {object} [opts] {limit} */
  getEpisodesMissingEmbedding(userId, opts) { return notImplemented('getEpisodesMissingEmbedding'); }
  /** 向量索引清单：episodeId → dim（闲时对账 E1/E2 用）。v2 D-2 起进接口；pgvector 后端返回 Promise。 */
  listEmbeddedEpisodeIds(userId) { return notImplemented('listEmbeddedEpisodeIds'); }
  /** 清孤儿向量（episode 已删但索引里还在）；返回清除条数。pgvector 后端返回 Promise。 */
  pruneOrphanEmbeddings(userId, keepIds) { return notImplemented('pruneOrphanEmbeddings'); }

  // ── Lifecycle ─────────────────────────────────────────────────────
  /** Hard-delete a user's entire memory footprint. @param {string} userId @returns {boolean} */
  wipeUserMemory(userId) { return notImplemented('wipeUserMemory'); }

  // ── Conflict log ──────────────────────────────────────────────────
  /** @param {string} userId @returns {object[]} */
  getConflicts(userId) { return notImplemented('getConflicts'); }
  /** @param {string} userId @param {object} conflict {field,old_value,new_value,old_evidence,new_evidence} */
  addConflict(userId, conflict) { return notImplemented('addConflict'); }
  /** @param {string} userId @param {string} conflictId @param {string} resolution */
  resolveConflict(userId, conflictId, resolution) { return notImplemented('resolveConflict'); }
  /** Write a chosen value into the profile by dot-path. @param {string} userId @param {string} field @param {*} value */
  applyConflictResolution(userId, field, value, opts) { return notImplemented('applyConflictResolution'); }

  // ── Consolidation log ─────────────────────────────────────────────
  /** @param {string} userId @param {object} entry */
  appendConsolidationLog(userId, entry) { return notImplemented('appendConsolidationLog'); }
  /** @param {string} userId @param {object} [opts] {limit} */
  getConsolidationLogs(userId, opts) { return notImplemented('getConsolidationLogs'); }

  // ── Identity versions (L4 dynamic identity model) [P3] ────────────
  /** Append a computed identity snapshot (append-only history). @param {string} userId @param {object} version */
  appendIdentityVersion(userId, version) { return notImplemented('appendIdentityVersion'); }
  /** List identity versions, newest first. @param {string} userId @param {object} [opts] {limit} */
  getIdentityVersions(userId, opts) { return notImplemented('getIdentityVersions'); }
  /** Latest identity version, or null. @param {string} userId */
  getLatestIdentity(userId) { return notImplemented('getLatestIdentity'); }

  // ── Narrative reports (L5 trajectory) [P4] ────────────────────────
  /** Persist the latest narrative for a window. @param {string} userId @param {number} windowDays @param {object} report */
  saveNarrative(userId, windowDays, report) { return notImplemented('saveNarrative'); }
  /** Read the stored narrative for a window, or null. @param {string} userId @param {number} windowDays */
  getNarrative(userId, windowDays) { return notImplemented('getNarrative'); }

  // ── Autobiography (全生命周期自传, PHASE_2026-08 §2.3) ─────────────
  /** Persist the whole-life autobiography doc (overwrite). @param {string} userId @param {object} doc */
  saveAutobiography(userId, doc) { return notImplemented('saveAutobiography'); }
  /** Read the cached autobiography doc, or null. @param {string} userId */
  getAutobiography(userId) { return notImplemented('getAutobiography'); }

  // ── Knowledge tree / 思维树 (PHASE_2026-08 §3 v3) ──────────────────
  /** Persist the knowledge-tree snapshot (overwrite). @param {string} userId @param {object} tree */
  saveMindTree(userId, tree) { return notImplemented('saveMindTree'); }
  /** Read the cached knowledge-tree snapshot, or null. @param {string} userId */
  getMindTree(userId) { return notImplemented('getMindTree'); }

  // ── Dimension assessment (生命之花八维 AI 评估 — latest 覆写) ───────
  /** Persist (overwrite) the latest dimension assessment. @param {string} userId @param {object} assessment */
  saveDimensionAssessment(userId, assessment) { return notImplemented('saveDimensionAssessment'); }
  /** Read the stored dimension assessment, or null. @param {string} userId */
  getDimensionAssessment(userId) { return notImplemented('getDimensionAssessment'); }
  /** 八维评估历史快照。*/
  getDimensionAssessmentHistory(userId, opts) { return notImplemented('getDimensionAssessmentHistory'); }

  // ── Assessment (self-insight report / 自我认知报告) ────────────────
  /** Append a finalized self-insight version (append-only history). @param {string} userId @param {object} version */
  appendAssessmentVersion(userId, version) { return notImplemented('appendAssessmentVersion'); }
  /** List assessment versions, newest first. @param {string} userId @param {object} [opts] {limit} */
  getAssessmentVersions(userId, opts) { return notImplemented('getAssessmentVersions'); }
  /** Latest finalized assessment, or null. @param {string} userId */
  getLatestAssessment(userId) { return notImplemented('getLatestAssessment'); }
  /** Pending clarify-draft, or null. @param {string} userId */
  getAssessmentDraft(userId) { return notImplemented('getAssessmentDraft'); }
  /** Persist (overwrite) the pending clarify-draft. @param {string} userId @param {object} draft */
  saveAssessmentDraft(userId, draft) { return notImplemented('saveAssessmentDraft'); }
  /** Remove the pending clarify-draft. @param {string} userId */
  clearAssessmentDraft(userId) { return notImplemented('clearAssessmentDraft'); }

  // ── Stats ─────────────────────────────────────────────────────────
  /** Aggregate memory stats (counts, profile completeness, …). @param {string} userId @param {'zh'|'en'} [lang] localizes core-slot label/hint */
  getMemoryStats(userId, lang) { return notImplemented('getMemoryStats'); }
}

export default MemoryStore;
