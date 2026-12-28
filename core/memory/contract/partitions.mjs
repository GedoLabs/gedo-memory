// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 引擎文件 → 能力模型分区。契约 v0 的每个操作按它所在的旧文件归区；
 * 改归区只改这张表，然后 `node scripts/audit.mjs` 重生成 contract/operations.mjs 与 bindings.mjs。
 * 这个文件只 import 自己（契约目录的规矩）。
 * 键是相对 的路径前缀，最长前缀胜出。
 */
export const PARTITIONS = Object.freeze({
  'recall.A': { title: '01 Recall · A 显式事实召回', competency: 'A' },
  'recall.B': { title: '01 Recall · B 关系与多跳组合', competency: 'B' },
  'recall.C': { title: '01 Recall · C 时间与事件序列', competency: 'C' },
  'adapt.D': { title: '02 Adapt · D 记忆治理', competency: 'D' },
  'adapt.E': { title: '02 Adapt · E 个性化与关怀', competency: 'E' },
  'act.G': { title: '03 Act · G 规则与流程执行', competency: 'G' },
  'act.H': { title: '03 Act · H 认识论安全与隐私', competency: 'H' },
  'ingest.I': { title: '横向 · I 流式写入', competency: 'I' },
  lifecycle: { title: '生命周期 · 导入导出、来源、运维', competency: null },
});

export const FILE_PARTITION = Object.freeze([
  ['memory/recall.mjs', 'recall.A'], ['memory/raw-layer.mjs', 'recall.A'], ['memory/archive-search.mjs', 'recall.A'],
  ['memory/embedding.mjs', 'recall.A'], ['memory/embedding-providers.mjs', 'recall.A'], ['memory/embed-backlog.mjs', 'recall.A'],
  ['memory/retrieval/', 'recall.A'], ['memory/keyword-', 'recall.A'], ['memory/lookup-index.mjs', 'recall.A'],
  ['memory/relevance-cutoff.mjs', 'recall.A'], ['memory/context-builder.mjs', 'recall.A'],
  ['memory/store/', 'recall.A'], ['memory/memory-file.service.mjs', 'recall.A'], ['memory/episode-page.mjs', 'recall.A'],
  ['memory/entity-', 'recall.B'], ['memory/record-link.mjs', 'recall.B'], ['memory/record-recall.mjs', 'recall.B'],
  ['memory/counterpart.mjs', 'recall.B'],
  ['memory/event-time.mjs', 'recall.C'], ['memory/life-event.mjs', 'recall.C'], ['memory/intent-classifier.mjs', 'recall.C'],
  ['memory/time-intent.mjs', 'recall.C'], ['memory/tss.mjs', 'recall.C'],
  ['memory/capture', 'adapt.D'], ['memory/inbox.service.mjs', 'adapt.D'], ['memory/provisional-write.mjs', 'adapt.D'],
  ['memory/supersede.mjs', 'adapt.D'], ['memory/conflict-resolver.mjs', 'adapt.D'], ['memory/forget', 'adapt.D'],
  ['memory/tier', 'adapt.D'], ['memory/consolidation.service.mjs', 'adapt.D'], ['memory/change-log.mjs', 'adapt.D'],
  ['memory/gedo-changes.mjs', 'adapt.D'], ['memory/profile-guard.mjs', 'adapt.D'], ['memory/ephemeral.mjs', 'adapt.D'],
  ['memory/episode-history.mjs', 'adapt.D'], ['memory/types.mjs', 'adapt.D'], ['memory/migration.mjs', 'adapt.D'],
  ['memory/organiz', 'adapt.D'], ['memory/dimension-classifier.mjs', 'adapt.D'], ['memory/secret-scrub.mjs', 'adapt.D'],
  ['memory/reply-preferences.mjs', 'adapt.E'], ['memory/life-preferences.mjs', 'adapt.E'], ['memory/preference-suggest-copy.mjs', 'adapt.E'],
  ['memory/core-slots.mjs', 'adapt.E'], ['memory/slot-fills.mjs', 'adapt.E'], ['memory/onboarding-profile.mjs', 'adapt.E'],
  ['memory/ask-bank.mjs', 'adapt.E'], ['memory/asks.service.mjs', 'adapt.E'], ['memory/guess-rules.mjs', 'adapt.E'],
  ['memory/engines/scheduled-jobs.mjs', 'lifecycle'], ['memory/engines/', 'adapt.E'],
  ['memory/procedures.mjs', 'act.G'], ['memory/knowledge-store.mjs', 'act.G'], ['memory/collection-store.mjs', 'act.G'],
  ['memory/chunking.mjs', 'act.G'], ['memory/mindmap.service.mjs', 'act.G'],
  ['lib/share-scope.mjs', 'act.H'], ['mcp/memory-reads.mjs', 'act.H'], ['memory/persona-fence.mjs', 'act.H'],
  ['memory/source-privacy.mjs', 'act.H'], ['memory/raw-hidden.mjs', 'act.H'], ['persona/redactor.mjs', 'act.H'],
  ['memory/share-tags.mjs', 'act.H'], ['memory/reason-sweep.mjs', 'adapt.E'], ['memory/annotation-backfill.mjs', 'adapt.D'], ['memory/rollups.mjs', 'adapt.D'], ['memory/profile-share-tags.mjs', 'act.H'], ['memory/trust.mjs', 'act.H'], ['memory/write-flags.mjs', 'act.H'],
  ['services/session-ingest.service.mjs', 'ingest.I'], ['services/extract.service.mjs', 'ingest.I'],
  ['services/attachment-archive.service.mjs', 'ingest.I'], ['services/conversations-source.service.mjs', 'ingest.I'],
  ['lib/ingest-budget.mjs', 'ingest.I'],
]);

export function partitionOf(rel) {
  let best = null;
  for (const [prefix, part] of FILE_PARTITION) if (rel.startsWith(prefix) && (!best || prefix.length > best[0].length)) best = [prefix, part];
  return best ? best[1] : 'lifecycle';
}
