// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 真引擎的操作表（契约里 binding:'engine' 的 122 个）：操作名 → src/ 里原样拷来的那个函数或常量。
 * 由 scripts/audit.mjs 生成，别手改。只有 ../api.mjs 装它（createApi 先 bindHost，再交出这张表与 ops/static.mjs）。
 * 引擎文件 import 的内核与产品文件由 src/ 里同路径的适配器接住（migration/adapters.json），所以这里装上就是整台引擎。
 */
import { archiveSearch as archiveSearch__memory_archive_search_mjs } from '../src/memory/archive-search.mjs';
import { archiveChatAttachments as archiveChatAttachments__services_attachment_archive_service_mjs, cascadeDeleteUploads as cascadeDeleteUploads__services_attachment_archive_service_mjs, isArchiveEnabled as isArchiveEnabled__services_attachment_archive_service_mjs } from '../src/services/attachment-archive.service.mjs';
import { chapterKeyFor as chapterKeyFor__memory_engines_autobiography_engine_mjs } from '../src/memory/engines/autobiography-engine.mjs';
import { checkExtractBudget as checkExtractBudget__lib_ingest_budget_mjs, recordExtractUsage as recordExtractUsage__lib_ingest_budget_mjs } from '../src/lib/ingest-budget.mjs';
import { captureMemory as captureMemory__memory_capture_mjs } from '../src/memory/capture.mjs';
import { ensureSystemCollection as ensureSystemCollection__memory_collection_store_mjs, getCollection as getCollection__memory_collection_store_mjs } from '../src/memory/collection-store.mjs';
import { CITATION_RE as CITATION_RE__memory_context_builder_mjs, buildMemoryContext as buildMemoryContext__memory_context_builder_mjs, isMemoryPaused as isMemoryPaused__memory_context_builder_mjs } from '../src/memory/context-builder.mjs';
import { getDimensionAssessment as getDimensionAssessment__memory_engines_dimension_engine_mjs } from '../src/memory/engines/dimension-engine.mjs';
import { embedEpisode as embedEpisode__memory_embedding_mjs, embedEpisodesBatch as embedEpisodesBatch__memory_embedding_mjs, embedQuery as embedQuery__memory_embedding_mjs, embedText as embedText__memory_embedding_mjs } from '../src/memory/embedding.mjs';
import { detectEntityMentions as detectEntityMentions__memory_entity_registry_mjs, factKeyLabel as factKeyLabel__memory_entity_registry_mjs, getEntityFillGaps as getEntityFillGaps__memory_entity_registry_mjs } from '../src/memory/entity-registry.mjs';
import { markDirty as markDirty__memory_entity_summary_service_mjs } from '../src/memory/entity-summary.service.mjs';
import { recallOwnEpisodes as recallOwnEpisodes__memory_recall_mjs, recentOwnEpisodes as recentOwnEpisodes__memory_recall_mjs, searchOwnEpisodes as searchOwnEpisodes__memory_recall_mjs } from '../src/memory/recall.mjs';
import { analyzeConversation as analyzeConversation__services_extract_service_mjs, analyzeMessage as analyzeMessage__services_extract_service_mjs, analyzeRecordDrafts as analyzeRecordDrafts__services_extract_service_mjs } from '../src/services/extract.service.mjs';
import { filterPublicMemories as filterPublicMemories__memory_persona_fence_mjs } from '../src/memory/persona-fence.mjs';
import { FORGET_MAX as FORGET_MAX__memory_forget_request_mjs, applyForget as applyForget__memory_forget_request_mjs, coversForgotten as coversForgotten__memory_forget_request_mjs, forgetUndoable as forgetUndoable__memory_forget_request_mjs, mentionsTerm as mentionsTerm__memory_forget_request_mjs, resolveForgetRequest as resolveForgetRequest__memory_forget_request_mjs, resolveForgetTargets as resolveForgetTargets__memory_forget_request_mjs } from '../src/memory/forget-request.mjs';
import { pcpEpisodeToGmpEpisode as pcpEpisodeToGmpEpisode__gmp_pcp_mapping_mjs } from '../src/gmp/pcp-mapping.mjs';
import { listChanges as listChanges__memory_change_log_mjs, onChangeRecorded as onChangeRecorded__memory_change_log_mjs } from '../src/memory/change-log.mjs';
import { undoCapturesBatch as undoCapturesBatch__memory_inbox_service_mjs } from '../src/memory/inbox.service.mjs';
import { asOwnDailyCap as asOwnDailyCap__services_session_ingest_service_mjs } from '../src/services/session-ingest.service.mjs';
import { conversationToDoc as conversationToDoc__services_conversations_source_service_mjs, conversationsToSource as conversationsToSource__services_conversations_source_service_mjs } from '../src/services/conversations-source.service.mjs';
import { listNoteEventMeta as listNoteEventMeta__memory_knowledge_store_mjs, listNotes as listNotes__memory_knowledge_store_mjs } from '../src/memory/knowledge-store.mjs';
import { langOf as langOf__memory_engines_i18n_mjs } from '../src/memory/engines/i18n.mjs';
import { FICTIONAL_TAGS as FICTIONAL_TAGS__memory_types_mjs, LIFE_DIMENSIONS as LIFE_DIMENSIONS__memory_types_mjs, LIFE_EVENT_KINDS as LIFE_EVENT_KINDS__memory_types_mjs, episodeFingerprint as episodeFingerprint__memory_types_mjs, normalizeTags as normalizeTags__memory_types_mjs } from '../src/memory/types.mjs';
import { renderNarrativeContext as renderNarrativeContext__memory_engines_narrative_engine_mjs } from '../src/memory/engines/narrative-engine.mjs';
import { organizerEnabled as organizerEnabled__memory_organizer_mjs } from '../src/memory/organizer.mjs';
import { linkedInTextsFromZip as linkedInTextsFromZip__services_source_parsers_index_mjs } from '../src/services/source-parsers/index.mjs';
import { ocrImage as ocrImage__services_ocr_service_mjs } from '../src/services/ocr.service.mjs';
import { aboutCounterpart as aboutCounterpart__memory_counterpart_mjs, exactPersonCard as exactPersonCard__memory_counterpart_mjs, normalizeCounterpart as normalizeCounterpart__memory_counterpart_mjs } from '../src/memory/counterpart.mjs';
import { listReplyPreferences as listReplyPreferences__memory_reply_preferences_mjs, removeReplyPreference as removeReplyPreference__memory_reply_preferences_mjs, replyPreferenceLines as replyPreferenceLines__memory_reply_preferences_mjs } from '../src/memory/reply-preferences.mjs';
import { suggestProcedure as suggestProcedure__memory_procedures_mjs } from '../src/memory/procedures.mjs';
import { rankByTSS as rankByTSS__memory_tss_mjs } from '../src/memory/tss.mjs';
import { hiddenRawIndex as hiddenRawIndex__memory_raw_hidden_mjs, isRawEntryHidden as isRawEntryHidden__memory_raw_hidden_mjs } from '../src/memory/raw-hidden.mjs';
import { ingestTurnRaw as ingestTurnRaw__memory_raw_layer_mjs, removeRawForConversation as removeRawForConversation__memory_raw_layer_mjs } from '../src/memory/raw-layer.mjs';
import { MAX_SEARCH_LIMIT as MAX_SEARCH_LIMIT__mcp_memory_reads_mjs, countShared as countShared__mcp_memory_reads_mjs, listGoalsShared as listGoalsShared__mcp_memory_reads_mjs, listTodayTasksShared as listTodayTasksShared__mcp_memory_reads_mjs, readProfile as readProfile__mcp_memory_reads_mjs, recentMemories as recentMemories__mcp_memory_reads_mjs, searchMemories as searchMemories__mcp_memory_reads_mjs, shareForKey as shareForKey__mcp_memory_reads_mjs, visibleEpisodeIds as visibleEpisodeIds__mcp_memory_reads_mjs } from '../src/mcp/memory-reads.mjs';
import { linkEpisodeToRecord as linkEpisodeToRecord__memory_record_link_mjs, matchDraftToUnits as matchDraftToUnits__memory_record_link_mjs, numericDualWriteEnabled as numericDualWriteEnabled__memory_record_link_mjs, recordLinesFor as recordLinesFor__memory_record_link_mjs, unitIdFor as unitIdFor__memory_record_link_mjs, unlinkRecordEverywhere as unlinkRecordEverywhere__memory_record_link_mjs } from '../src/memory/record-link.mjs';
import { removeRecordIndex as removeRecordIndex__memory_record_recall_mjs, scheduleRecordIndex as scheduleRecordIndex__memory_record_recall_mjs } from '../src/memory/record-recall.mjs';
import { SENSITIVE_DIMS as SENSITIVE_DIMS__lib_share_scope_mjs, defaultsForKey as defaultsForKey__lib_share_scope_mjs, excludedPeopleOf as excludedPeopleOf__lib_share_scope_mjs, fromPreset as fromPreset__lib_share_scope_mjs, isConfirmedAuthority as isConfirmedAuthority__lib_share_scope_mjs, isReservedShareKey as isReservedShareKey__lib_share_scope_mjs, isWorldShareKey as isWorldShareKey__lib_share_scope_mjs, mentionsExcluded as mentionsExcluded__lib_share_scope_mjs, normalizeShare as normalizeShare__lib_share_scope_mjs, readShare as readShare__lib_share_scope_mjs, relationWords as relationWords__lib_share_scope_mjs, sensitiveOfText as sensitiveOfText__lib_share_scope_mjs } from '../src/lib/share-scope.mjs';
import { readSlotFills as readSlotFills__memory_slot_fills_mjs } from '../src/memory/slot-fills.mjs';
import { createSource as createSource__memory_source_store_mjs, deleteSource as deleteSource__memory_source_store_mjs, findSourceByExternalId as findSourceByExternalId__memory_source_store_mjs, getSource as getSource__memory_source_store_mjs, isCodingSessionSource as isCodingSessionSource__memory_source_store_mjs, isIngestedSource as isIngestedSource__memory_source_store_mjs, isPublishedOrigin as isPublishedOrigin__memory_source_store_mjs, listSources as listSources__memory_source_store_mjs, readChunks as readChunks__memory_source_store_mjs, readRaw as readRaw__memory_source_store_mjs, readText as readText__memory_source_store_mjs, saveText as saveText__memory_source_store_mjs, updateSource as updateSource__memory_source_store_mjs } from '../src/memory/source-store.mjs';
import { computeState as computeState__memory_engines_state_engine_mjs, renderStateContext as renderStateContext__memory_engines_state_engine_mjs } from '../src/memory/engines/state-engine.mjs';
import { getMemoryStore as getMemoryStore__memory_store_index_mjs } from '../src/memory/store/index.mjs';
import { findSupersedeTargets as findSupersedeTargets__memory_supersede_mjs, findValueConflicts as findValueConflicts__memory_supersede_mjs } from '../src/memory/supersede.mjs';
import { citedEpisodeIds as citedEpisodeIds__memory_tier_maintenance_mjs, tierSweepEnabled as tierSweepEnabled__memory_tier_maintenance_mjs } from '../src/memory/tier-maintenance.mjs';
import { coldBudgetFor as coldBudgetFor__memory_provisional_write_mjs, routeCount as routeCount__memory_provisional_write_mjs, writeProvisionalFragment as writeProvisionalFragment__memory_provisional_write_mjs } from '../src/memory/provisional-write.mjs';
import { classifyLifeEventByRules as classifyLifeEventByRules__memory_life_event_mjs, resolveExtractedLifeEvent as resolveExtractedLifeEvent__memory_life_event_mjs } from '../src/memory/life-event.mjs';

export const ENGINE_OPS = Object.freeze({
  'archive.search': archiveSearch__memory_archive_search_mjs,
  'attachments.archiveChat': archiveChatAttachments__services_attachment_archive_service_mjs,
  'attachments.cascadeDeleteUploads': cascadeDeleteUploads__services_attachment_archive_service_mjs,
  'attachments.isArchiveEnabled': isArchiveEnabled__services_attachment_archive_service_mjs,
  'autobiography.chapterKeyFor': chapterKeyFor__memory_engines_autobiography_engine_mjs,
  'budget.check': checkExtractBudget__lib_ingest_budget_mjs,
  'budget.recordUsage': recordExtractUsage__lib_ingest_budget_mjs,
  'capture.write': captureMemory__memory_capture_mjs,
  'collections.ensureSystem': ensureSystemCollection__memory_collection_store_mjs,
  'collections.get': getCollection__memory_collection_store_mjs,
  'context.build': buildMemoryContext__memory_context_builder_mjs,
  'context.CITATION_RE': CITATION_RE__memory_context_builder_mjs,
  'context.isPaused': isMemoryPaused__memory_context_builder_mjs,
  'dimensions.getAssessment': getDimensionAssessment__memory_engines_dimension_engine_mjs,
  'embed.episode': embedEpisode__memory_embedding_mjs,
  'embed.episodesBatch': embedEpisodesBatch__memory_embedding_mjs,
  'embed.query': embedQuery__memory_embedding_mjs,
  'embed.text': embedText__memory_embedding_mjs,
  'entities.detectMentions': detectEntityMentions__memory_entity_registry_mjs,
  'entities.factKeyLabel': factKeyLabel__memory_entity_registry_mjs,
  'entities.getFillGaps': getEntityFillGaps__memory_entity_registry_mjs,
  'entities.markDirty': markDirty__memory_entity_summary_service_mjs,
  'episodes.recall': recallOwnEpisodes__memory_recall_mjs,
  'episodes.recent': recentOwnEpisodes__memory_recall_mjs,
  'episodes.search': searchOwnEpisodes__memory_recall_mjs,
  'extract.conversation': analyzeConversation__services_extract_service_mjs,
  'extract.message': analyzeMessage__services_extract_service_mjs,
  'extract.recordDrafts': analyzeRecordDrafts__services_extract_service_mjs,
  'fence.filterPublic': filterPublicMemories__memory_persona_fence_mjs,
  'forget.apply': applyForget__memory_forget_request_mjs,
  'forget.covers': coversForgotten__memory_forget_request_mjs,
  'forget.MAX': FORGET_MAX__memory_forget_request_mjs,
  'forget.mentionsTerm': mentionsTerm__memory_forget_request_mjs,
  'forget.resolveRequest': resolveForgetRequest__memory_forget_request_mjs,
  'forget.resolveTargets': resolveForgetTargets__memory_forget_request_mjs,
  'forget.undoable': forgetUndoable__memory_forget_request_mjs,
  'gmp.fromPcpEpisode': pcpEpisodeToGmpEpisode__gmp_pcp_mapping_mjs,
  'history.list': listChanges__memory_change_log_mjs,
  'history.onChangeRecorded': onChangeRecorded__memory_change_log_mjs,
  'inbox.undoBatch': undoCapturesBatch__memory_inbox_service_mjs,
  'ingest.asOwnDailyCap': asOwnDailyCap__services_session_ingest_service_mjs,
  'ingest.conversationsToSource': conversationsToSource__services_conversations_source_service_mjs,
  'ingest.conversationToDoc': conversationToDoc__services_conversations_source_service_mjs,
  'knowledge.list': listNotes__memory_knowledge_store_mjs,
  'knowledge.listEventMeta': listNoteEventMeta__memory_knowledge_store_mjs,
  'lang.of': langOf__memory_engines_i18n_mjs,
  'model.FICTIONAL_TAGS': FICTIONAL_TAGS__memory_types_mjs,
  'model.fingerprint': episodeFingerprint__memory_types_mjs,
  'model.LIFE_DIMENSIONS': LIFE_DIMENSIONS__memory_types_mjs,
  'model.LIFE_EVENT_KINDS': LIFE_EVENT_KINDS__memory_types_mjs,
  'model.normalizeTags': normalizeTags__memory_types_mjs,
  'narrative.renderContext': renderNarrativeContext__memory_engines_narrative_engine_mjs,
  'organizer.enabled': organizerEnabled__memory_organizer_mjs,
  'parse.linkedInTextsFromZip': linkedInTextsFromZip__services_source_parsers_index_mjs,
  'parse.ocrImage': ocrImage__services_ocr_service_mjs,
  'people.about': aboutCounterpart__memory_counterpart_mjs,
  'people.exactPersonCard': exactPersonCard__memory_counterpart_mjs,
  'people.normalize': normalizeCounterpart__memory_counterpart_mjs,
  'preferences.listReply': listReplyPreferences__memory_reply_preferences_mjs,
  'preferences.removeReply': removeReplyPreference__memory_reply_preferences_mjs,
  'preferences.replyLines': replyPreferenceLines__memory_reply_preferences_mjs,
  'procedures.suggest': suggestProcedure__memory_procedures_mjs,
  'rank.tss': rankByTSS__memory_tss_mjs,
  'raw.hiddenIndex': hiddenRawIndex__memory_raw_hidden_mjs,
  'raw.ingestTurn': ingestTurnRaw__memory_raw_layer_mjs,
  'raw.isEntryHidden': isRawEntryHidden__memory_raw_hidden_mjs,
  'raw.removeForConversation': removeRawForConversation__memory_raw_layer_mjs,
  'reads.countShared': countShared__mcp_memory_reads_mjs,
  'reads.goals': listGoalsShared__mcp_memory_reads_mjs,
  'reads.MAX_SEARCH_LIMIT': MAX_SEARCH_LIMIT__mcp_memory_reads_mjs,
  'reads.profile': readProfile__mcp_memory_reads_mjs,
  'reads.recent': recentMemories__mcp_memory_reads_mjs,
  'reads.search': searchMemories__mcp_memory_reads_mjs,
  'reads.todayTasks': listTodayTasksShared__mcp_memory_reads_mjs,
  'reads.visibleIds': visibleEpisodeIds__mcp_memory_reads_mjs,
  'records.linesFor': recordLinesFor__memory_record_link_mjs,
  'records.linkEpisode': linkEpisodeToRecord__memory_record_link_mjs,
  'records.matchDraftToUnits': matchDraftToUnits__memory_record_link_mjs,
  'records.numericDualWriteEnabled': numericDualWriteEnabled__memory_record_link_mjs,
  'records.removeIndex': removeRecordIndex__memory_record_recall_mjs,
  'records.scheduleIndex': scheduleRecordIndex__memory_record_recall_mjs,
  'records.unitIdFor': unitIdFor__memory_record_link_mjs,
  'records.unlinkEverywhere': unlinkRecordEverywhere__memory_record_link_mjs,
  'share.defaultsForKey': defaultsForKey__lib_share_scope_mjs,
  'share.excludedPeopleOf': excludedPeopleOf__lib_share_scope_mjs,
  'share.forKey': shareForKey__mcp_memory_reads_mjs,
  'share.fromPreset': fromPreset__lib_share_scope_mjs,
  'share.isConfirmedAuthority': isConfirmedAuthority__lib_share_scope_mjs,
  'share.isReservedKey': isReservedShareKey__lib_share_scope_mjs,
  'share.isWorldKey': isWorldShareKey__lib_share_scope_mjs,
  'share.mentionsExcluded': mentionsExcluded__lib_share_scope_mjs,
  'share.normalize': normalizeShare__lib_share_scope_mjs,
  'share.read': readShare__lib_share_scope_mjs,
  'share.relationWords': relationWords__lib_share_scope_mjs,
  'share.SENSITIVE_DIMS': SENSITIVE_DIMS__lib_share_scope_mjs,
  'share.sensitiveOfText': sensitiveOfText__lib_share_scope_mjs,
  'slots.readFills': readSlotFills__memory_slot_fills_mjs,
  'sources.create': createSource__memory_source_store_mjs,
  'sources.delete': deleteSource__memory_source_store_mjs,
  'sources.findByExternalId': findSourceByExternalId__memory_source_store_mjs,
  'sources.get': getSource__memory_source_store_mjs,
  'sources.isCodingSession': isCodingSessionSource__memory_source_store_mjs,
  'sources.isIngested': isIngestedSource__memory_source_store_mjs,
  'sources.isPublishedOrigin': isPublishedOrigin__memory_source_store_mjs,
  'sources.list': listSources__memory_source_store_mjs,
  'sources.readChunks': readChunks__memory_source_store_mjs,
  'sources.readRaw': readRaw__memory_source_store_mjs,
  'sources.readText': readText__memory_source_store_mjs,
  'sources.saveText': saveText__memory_source_store_mjs,
  'sources.update': updateSource__memory_source_store_mjs,
  'state.compute': computeState__memory_engines_state_engine_mjs,
  'state.render': renderStateContext__memory_engines_state_engine_mjs,
  'store.instance': getMemoryStore__memory_store_index_mjs,
  'supersede.findTargets': findSupersedeTargets__memory_supersede_mjs,
  'supersede.findValueConflicts': findValueConflicts__memory_supersede_mjs,
  'tier.citedEpisodeIds': citedEpisodeIds__memory_tier_maintenance_mjs,
  'tier.coldBudgetFor': coldBudgetFor__memory_provisional_write_mjs,
  'tier.routeCount': routeCount__memory_provisional_write_mjs,
  'tier.sweepEnabled': tierSweepEnabled__memory_tier_maintenance_mjs,
  'tier.writeProvisionalFragment': writeProvisionalFragment__memory_provisional_write_mjs,
  'time.classifyLifeEventByRules': classifyLifeEventByRules__memory_life_event_mjs,
  'time.resolveExtractedLifeEvent': resolveExtractedLifeEvent__memory_life_event_mjs,
});
