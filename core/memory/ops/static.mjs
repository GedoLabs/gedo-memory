// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 已搬进 src/ 的纯函数与常量（契约里 binding:'static' 的 41 个）：操作名 → 实现。由 scripts/audit.mjs 生成，别手改。
 * 真引擎（../api.mjs）与假实现（../contract/fake.mjs）都把它铺进自己的 api——纯函数没有状态，真假用同一份。
 */
import { autoAcceptGate, bandOf, resolveAutoAcceptEnabled } from '../src/memory/capture-band.mjs';
import { chunkConversations } from '../src/memory/chunking.mjs';
import { LEGACY_EMBED_MODEL, formatEmbeddingQuery, getEmbeddingProvider, isActiveEmbeddingModel } from '../src/memory/embedding-providers.mjs';
import { entityFactValue } from '../src/memory/entity-relation.mjs';
import { detectEphemeralReason, stripEphemeralContext } from '../src/memory/ephemeral.mjs';
import { detectForgetRequest, detectUndoForget } from '../src/memory/forget-detect.mjs';
import { parseHtml } from '../src/services/source-parsers/doc/html.mjs';
import { linkedInResume } from '../src/services/source-parsers/social/linkedin-archive.mjs';
import { parseDocx } from '../src/services/source-parsers/doc/docx.mjs';
import { parsePdf } from '../src/services/source-parsers/doc/pdf.mjs';
import { normalizePreference, preferenceSuggestPayload, renderPreferenceBlock } from '../src/memory/life-preferences.mjs';
import { preferenceSuggestContent } from '../src/memory/preference-suggest-copy.mjs';
import { detectPrivacyLevel, mayLeaveToPersona, mayProcessWithAI } from '../src/memory/source-privacy.mjs';
import { reciprocalRankFusion } from '../src/memory/retrieval/rrf.mjs';
import { redact } from '../src/persona/redactor.mjs';
import { buildSlotPatches, episodeTypeForQuestion, getSlot, getSlotFillStatus, getUnfilledSlots, isSlotFilled, slotLabel } from '../src/memory/core-slots.mjs';
import { IMPACT_BY_IMPORTANCE, decideRoute, salienceOf, specificityOf, tierOf, tierThresholds, tieredWriteEnabled } from '../src/memory/tiering.mjs';
import { parseEventTimeFromText } from '../src/memory/event-time.mjs';

export const STATIC_OPS = Object.freeze({
  'capture.autoAcceptGate': autoAcceptGate,
  'capture.bandOf': bandOf,
  'capture.resolveAutoAcceptEnabled': resolveAutoAcceptEnabled,
  'chunks.conversations': chunkConversations,
  'embed.formatQuery': formatEmbeddingQuery,
  'embed.getProvider': getEmbeddingProvider,
  'embed.isActiveModel': isActiveEmbeddingModel,
  'embed.LEGACY_MODEL': LEGACY_EMBED_MODEL,
  'entities.factValue': entityFactValue,
  'ephemeral.detectReason': detectEphemeralReason,
  'ephemeral.stripContext': stripEphemeralContext,
  'forget.detect': detectForgetRequest,
  'forget.detectUndo': detectUndoForget,
  'parse.html': parseHtml,
  'parse.linkedInResume': linkedInResume,
  'parse.parseDocx': parseDocx,
  'parse.pdf': parsePdf,
  'preferences.normalize': normalizePreference,
  'preferences.renderBlock': renderPreferenceBlock,
  'preferences.suggestContent': preferenceSuggestContent,
  'preferences.suggestPayload': preferenceSuggestPayload,
  'privacy.detectLevel': detectPrivacyLevel,
  'privacy.mayLeaveToPersona': mayLeaveToPersona,
  'privacy.mayProcessWithAI': mayProcessWithAI,
  'rank.rrf': reciprocalRankFusion,
  'redact.text': redact,
  'slots.buildPatches': buildSlotPatches,
  'slots.episodeTypeForQuestion': episodeTypeForQuestion,
  'slots.get': getSlot,
  'slots.getFillStatus': getSlotFillStatus,
  'slots.getUnfilled': getUnfilledSlots,
  'slots.isFilled': isSlotFilled,
  'slots.label': slotLabel,
  'tier.decideRoute': decideRoute,
  'tier.IMPACT_BY_IMPORTANCE': IMPACT_BY_IMPORTANCE,
  'tier.of': tierOf,
  'tier.salienceOf': salienceOf,
  'tier.specificityOf': specificityOf,
  'tier.thresholds': tierThresholds,
  'tier.writeEnabled': tieredWriteEnabled,
  'time.parseEventTime': parseEventTimeFromText,
});
