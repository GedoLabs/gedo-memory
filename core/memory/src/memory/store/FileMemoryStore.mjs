// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * FileMemoryStore — File-system adapter for MemoryStore (P0.5)
 *
 * Wraps the per-user JSON-file implementation in ../memory-file.service.mjs:
 *   data/memories/{uid}/profile.json   (L1 + L3)
 *   data/memories/{uid}/working.json   (L2)
 *   data/memories/{uid}/episodes/*.jsonl (L4)
 *   conflicts.json / consolidation.log
 *
 * This adapter is the ONLY place (besides memory-file.service.mjs itself, the
 * gmp import/export pack tooling, and the file-layer unit tests) that is
 * allowed to touch those files. Every method delegates 1:1 to the service so
 * behaviour is identical to pre-P0.5 — this is a pure indirection seam.
 *
 * When PgMemoryStore lands, it implements the same MemoryStore contract against
 * Postgres + pgvector and the factory in ./index.mjs swaps it in; no business
 * code changes.
 */

import { MemoryStore } from './MemoryStore.mjs';
import * as svc from '../memory-file.service.mjs';
import { forgottenCopies } from '../raw-hidden.mjs';

export class FileMemoryStore extends MemoryStore {
  get kind() { return 'file'; }

  // ── Profile ───────────────────────────────────────────────────────
  getProfile(userId) { return svc.getProfile(userId); }
  updateProfile(userId, patch, opts) { return svc.updateProfile(userId, patch, opts); }
  listPeriods(userId) { return svc.listPeriods(userId); }
  savePeriod(userId, input, opts) { return svc.savePeriod(userId, input, opts); }
  deletePeriod(userId, id) { return svc.deletePeriod(userId, id); }
  // 决定（MEMORY_LIFE_REDESIGN_2026-11 §3.7，11-26）
  listDecisions(userId) { return svc.listDecisions(userId); }
  saveDecision(userId, input, opts) { return svc.saveDecision(userId, input, opts); }
  deleteDecision(userId, id) { return svc.deleteDecision(userId, id); }
  detectLifeConflicts(userId) { return svc.detectLifeConflicts(userId); }
  resolveLifeConflict(userId, input) { return svc.resolveLifeConflict(userId, input); }
  backfillEventTimes(userId, opts) { return svc.backfillEventTimes(userId, opts); }
  undoBackfill(userId, runId) { return svc.undoBackfill(userId, runId); }
  listDimensionSnapshots(userId) { return svc.listDimensionSnapshots(userId); }
  replaceProfile(userId, newProfile, opts) { return svc.replaceProfile(userId, newProfile, opts); }
  getLifePreferences(userId) { return svc.getLifePreferences(userId); }
  saveLifePreferences(userId, preferences, opts) { return svc.saveLifePreferences(userId, preferences, opts); }

  // ── Working Memory ────────────────────────────────────────────────
  getWorkingMemory(userId) { return svc.getWorkingMemory(userId); }
  updateWorkingMemory(userId, patch, opts) { return svc.updateWorkingMemory(userId, patch, opts); }

  // ── Episodic Memory ───────────────────────────────────────────────
  addEpisode(userId, data) { return svc.addEpisode(userId, data); }
  listEpisodes(userId, opts) { return svc.listEpisodes(userId, opts); }
  countEpisodes(userId, opts) { return svc.countEpisodes(userId, opts); }
  searchEpisodes(userId, query, opts) { return svc.searchEpisodes(userId, query, opts); }
  getUnconsolidatedEpisodes(userId, opts) { return svc.getUnconsolidatedEpisodes(userId, opts); }
  markEpisodesConsolidated(userId, episodeIds, opts) { return svc.markEpisodesConsolidated(userId, episodeIds, opts); }
  incrementEpisodeUsage(userId, episodeId) { return svc.incrementEpisodeUsage(userId, episodeId); }
  incrementEpisodeCitation(userId, episodeId) { return svc.incrementEpisodeCitation(userId, episodeId); }
  setEpisodeFlag(userId, episodeId, patch, changeMeta) { return svc.setEpisodeFlag(userId, episodeId, patch, changeMeta); }
  replaceEntityIdInEpisodes(userId, fromId, toId) { return svc.replaceEntityIdInEpisodes(userId, fromId, toId); }
  replaceEntityIdInPeriods(userId, fromId, toId) { return svc.replaceEntityIdInPeriods(userId, fromId, toId); }
  deleteEpisode(userId, episodeId, changeMeta) { return svc.deleteEpisode(userId, episodeId, changeMeta); }
  removeEpisode(userId, episodeId, changeMeta) { return svc.removeEpisode(userId, episodeId, changeMeta); }
  existingEpisodeIds(userId, ids) { return svc.existingEpisodeIds(userId, ids); }
  currentEpisodes(userId, ids) { return svc.currentEpisodes(userId, ids); }
  forgottenCopies(userId, now) { return forgottenCopies(userId, now); }

  // ── Episode embeddings (L4 vector index) [P1] ─────────────────────
  saveEpisodeEmbedding(userId, episodeId, vector, meta) { return svc.saveEpisodeEmbedding(userId, episodeId, vector, meta); }
  saveEpisodeEmbeddingsBatch(userId, entries) { return svc.saveEpisodeEmbeddingsBatch(userId, entries); }
  flushEpisodeUsage() { return svc.flushEpisodeUsage(); }
  removeEpisodeEmbedding(userId, episodeId) { return svc.removeEpisodeEmbedding(userId, episodeId); }
  searchEpisodesByVector(userId, queryVector, opts) { return svc.searchEpisodesByVector(userId, queryVector, opts); }
  scoreEpisodesByVector(userId, queryVector, ids) { return svc.scoreEpisodesByVector(userId, queryVector, ids); }
  getEpisodesMissingEmbedding(userId, opts) { return svc.getEpisodesMissingEmbedding(userId, opts); }
  listEmbeddedEpisodeIds(userId) { return svc.listEmbeddedEpisodeIds(userId); }
  pruneOrphanEmbeddings(userId, keepIds) { return svc.pruneOrphanEmbeddings(userId, keepIds); }

  // ── Lifecycle ─────────────────────────────────────────────────────
  wipeUserMemory(userId) { return svc.wipeUserMemory(userId); }

  // ── Conflict log ──────────────────────────────────────────────────
  getConflicts(userId) { return svc.getConflicts(userId); }
  addConflict(userId, conflict) { return svc.addConflict(userId, conflict); }
  resolveConflict(userId, conflictId, resolution) { return svc.resolveConflict(userId, conflictId, resolution); }
  applyConflictResolution(userId, field, value, opts) { return svc.applyConflictResolution(userId, field, value, opts); }

  // ── Consolidation log ─────────────────────────────────────────────
  appendConsolidationLog(userId, entry) { return svc.appendConsolidationLog(userId, entry); }
  getConsolidationLogs(userId, opts) { return svc.getConsolidationLogs(userId, opts); }

  // ── Identity versions (L4 dynamic identity model) [P3] ────────────
  appendIdentityVersion(userId, version) { return svc.appendIdentityVersion(userId, version); }
  getIdentityVersions(userId, opts) { return svc.getIdentityVersions(userId, opts); }
  getLatestIdentity(userId) { return svc.getLatestIdentity(userId); }

  // ── Narrative reports (L5 trajectory) [P4] ────────────────────────
  saveNarrative(userId, windowDays, report) { return svc.saveNarrative(userId, windowDays, report); }
  getNarrative(userId, windowDays) { return svc.getNarrative(userId, windowDays); }

  // ── Autobiography (全生命周期自传, PHASE_2026-08 §2.3) ─────────────
  saveAutobiography(userId, doc) { return svc.saveAutobiography(userId, doc); }
  getAutobiography(userId) { return svc.getAutobiography(userId); }

  // ── Knowledge tree / 思维树 (PHASE_2026-08 §3 v3) ──────────────────
  saveMindTree(userId, tree) { return svc.saveMindTree(userId, tree); }
  getMindTree(userId) { return svc.getMindTree(userId); }

  // ── Dimension assessment (生命之花八维 AI 评估 — latest 覆写) ───────
  saveDimensionAssessment(userId, assessment) { return svc.saveDimensionAssessment(userId, assessment); }
  getDimensionAssessment(userId) { return svc.getDimensionAssessment(userId); }
  getDimensionAssessmentHistory(userId, opts) { return svc.getDimensionAssessmentHistory(userId, opts); }

  // ── Assessment (self-insight report / 自我认知报告) ────────────────
  appendAssessmentVersion(userId, version) { return svc.appendAssessmentVersion(userId, version); }
  getAssessmentVersions(userId, opts) { return svc.getAssessmentVersions(userId, opts); }
  getLatestAssessment(userId) { return svc.getLatestAssessment(userId); }
  getAssessmentDraft(userId) { return svc.getAssessmentDraft(userId); }
  saveAssessmentDraft(userId, draft) { return svc.saveAssessmentDraft(userId, draft); }
  clearAssessmentDraft(userId) { return svc.clearAssessmentDraft(userId); }

  // ── Stats ─────────────────────────────────────────────────────────
  getMemoryStats(userId, lang) { return svc.getMemoryStats(userId, lang); }
}

export default FileMemoryStore;
