// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * contract/added.mjs 里那几个新操作的真实现（上层点名要的、旧树没有具名导出的）。全部落在引擎自己的切片上，经 Store() 适配器。
 * 只给 ../api.mjs 用；假实现在 ../contract/fake.mjs。
 */
import { Store } from '../src/lib/store.mjs';
import { getMemoryStore } from '../src/memory/store/index.mjs';
import { cancelJobsBySource } from '../src/lib/job-queue.mjs';
import * as SourceStore from '../src/memory/source-store.mjs';
import {
  getDimensionAssessmentHistory, countEpisodes, listEpisodes, getProfile, updateProfile, getWorkingMemory, getLatestIdentity,
  getLatestAssessment, getAssessmentVersions, getAssessmentDraft, saveAssessmentDraft, appendAssessmentVersion, clearAssessmentDraft,
  getDimensionAssessment, listPeriods, listDecisions, saveDecision, deleteDecision,
} from '../src/memory/memory-file.service.mjs';
import { visibleEpisodeIds, visitorProfile } from '../src/mcp/memory-reads.mjs';
import { isMemoryPaused } from '../src/memory/context-builder.mjs';
import { shapeDecisions, pausedDecisions } from './world-reads.mjs';
import { shareForOwner } from '../src/lib/share-scope.mjs';
import { shapeEvents, pausedEvents, shapeConflicts, pausedConflicts, shapeEntities, shapeDimensions, shapeIdentityModel, shapeBasics, shapeReasons, pausedReasons, defaultShare, confirmDimensionLevel } from './world-reads.mjs';
import { normalizeLang } from '../src/lib/language.mjs';
import { worldClassesOf } from './world-classes.mjs';
import { sameDayOf } from './same-day.mjs';
import { createPointed } from './pointed.mjs';
import { archiveSearch } from '../src/memory/archive-search.mjs';
import { getNote, listEvents, noteExpired } from '../src/memory/knowledge-store.mjs';
import { recordIdOfEpisode } from '../src/memory/record-link.mjs';
import { nextAsk, openGuesses, openGuessCount, relativeTimesFor } from '../src/memory/asks.service.mjs';
import { askV2On, quietReason } from '../src/memory/ask-bank.mjs';

const nowIso = () => new Date().toISOString();
/** 旧 CareAgent：同类关怀被拒满这么多次就停推。 */
const MAX_CARE_DISMISS = 3;
import { normalizeForDedup, isNearDuplicate } from '../src/lib/dedup.mjs';
import { detectKind as detectLifeEventKind } from '../src/memory/life-event.mjs';
import { BASICS_FIELDS, mergeBasics, normalizePeriodInput } from '../src/memory/memory-file.service.mjs';
import { decisionFromProposal, decisionCandidate, sameDecision } from './proposals.mjs';
import { basicsCandidate, entityCandidate, periodCandidate, samePeriod, valueKey, receiptOf, langKey, PROPOSAL_ENTITY_TYPES, PROPOSAL_PERIOD_KINDS } from './proposals.mjs';
import { correctionYear, correctionChange, correctionKey, correctionCandidate, correctionExcerpt, episodePlace } from './proposals.mjs';
import { lookupPlace, detectPlacesInText } from '../src/lib/geo/cities.mjs';
import { isSealedPlaceholder } from '../src/lib/vault-codec.mjs';
import { buildInboxSnapshot, decideInboxBatch, processCaptureDecisions, putCapturesBack, undoCapturesBatch } from '../src/memory/inbox.service.mjs';
import { captureToCandidate } from '../src/services/conversation.service.mjs';
import { langOf } from '../src/memory/engines/i18n.mjs';
import { accountTimezone, resolveNow, toWallClock } from '../src/lib/timezone.mjs';
import * as W from './waiting.mjs';
import { deleteEpisodeWithHistory } from '../src/memory/capture.mjs';
import { listChanges } from '../src/memory/change-log.mjs';
import { publish } from '../src/_host/events.mjs';
import { nameFinder } from '../src/memory/entity-match.mjs';
import { episodeTouched, withoutFact } from './take-back.mjs';

/**
 * 世界给的地点（{ city?, district?, country? }，今天只给得出城或街区的名字）归一成情节上的样子 { name, city, country, entity_id }：
 * 城名、街区名在记忆的城表里认得出就落到那座城和国家（名字取你给的那个）；认不出、给了两个字母的国家代码的照收（城空着）；都没有回 null。
 */
function correctionPlace(input) {
  if (!input || typeof input !== 'object') return null;
  const city = String(input.city ?? '').trim().slice(0, 60);
  const district = String(input.district ?? '').trim().slice(0, 60);
  const cc = String(input.country ?? '').trim().toUpperCase();
  const country = /^[A-Z]{2}$/.test(cc) ? cc : null;
  const name = district || city;
  if (!name) return null;
  for (const cand of [city, district]) {
    if (!cand) continue;
    const hit = lookupPlace(cand) || detectPlacesInText(cand)[0] || null;
    if (hit && (hit.city || hit.country)) return { name, city: hit.city ?? null, country: hit.country ?? country, entity_id: null };
  }
  return country ? { name, city: null, country, entity_id: null } : null;
}

const store = Store();

// ── 「等你确认」（./waiting.mjs 归类，这里只管取）──
const waitingLang = (userId, lang) => langKey(lang ? normalizeLang(lang) : langOf(userId));
const weekAgo = () => new Date(Date.now() - 7 * 86_400_000).toISOString();
const inboxOf = (userId) => buildInboxSnapshot({ id: userId }, { itemsLimit: Infinity });
/** 候选原行，按编号取。整份里条条都要看一眼原行，先一次取齐，不一条条去表里找。 */
const captureOf = (userId) => { let by; return (id) => (by ??= new Map(['pending', 'provisional'].flatMap((status) => store.listCaptures(userId, { status, limit: 100000, maxAgeDays: 36500 })).map((c) => [c.id, c]))).get(id) ?? null; };
/** 这个名字现有的那张卡，认法和收下那一刻一样。整份里条条都要认，卡只取一次。 */
const cardOf = (userId) => { let find; return (name) => (find ??= nameFinder(store.listEntities(userId)))(name)?.id ?? null; };
const inboxView = (userId, snapshot, lang) => W.shapeInbox(snapshot, { lang, captureOf: captureOf(userId), cardOf: cardOf(userId) });
const sourceNameOf = (userId) => (id) => SourceStore.getSource(userId, id)?.title || null;
const decidedRows = (userId, status) => store.listCaptures(userId, { status, limit: 100000 });
const decided = (userId) => [...decidedRows(userId, 'confirmed'), ...decidedRows(userId, 'rejected')];

// 旧 lib/dedup.mjs captureText / captureDedupKey 的待办分支（findPendingTask 只比待办）
const taskText = (payload = {}) => String(payload.title || payload.content || '');
const taskDedupKey = (payload = {}) => `task|${normalizeForDedup(taskText(payload))}|${payload.due_date || ''}`;
const lower = (v) => String(v ?? '').toLowerCase();
const needUser = (op, userId) => { if (!userId) throw Object.assign(new Error(`${op}: userId is required`), { code: 'invalid' }); };
const cardsOf = (userId) => { try { return store.listCardsAndKept(userId) || []; } catch { return []; } };

export const ADDED_IMPL = Object.freeze({
  // ── 给 Gedo 世界的五个只读口──
  /** G1：给不给一条仍由 reads.visibleIds 那道闸定（memory-reads episodeVerdict），这里只取行、翻页、出形状。 */
  'reads.events'(userId, { share, lifeOnly = false, limit, cursor = null, since = null } = {}) {
    needUser('reads.events', userId);
    if (isMemoryPaused(userId)) return pausedEvents();
    const s = share ?? defaultShare();
    let episodes = listEpisodes(userId, { limit: 100000 }) || [];
    if (lifeOnly) episodes = episodes.filter((ep) => ep?.life_event?.kind);
    const visibleIds = visibleEpisodeIds(userId, episodes.map((ep) => ep.id), s);
    // 没写年份的「大二那年」算出的那一段（§9「P3 续二」②；闸在 world-reads inferredTimeOf）
    let inferred = {};
    try { inferred = relativeTimesFor(userId, { withAnchor: true }); } catch { inferred = {}; }
    const birthInBasics = Boolean(getProfile(userId)?.core_identity?.basics?.birth?.value);
    return shapeEvents({ episodes, visibleIds, entities: cardsOf(userId), share: s, lifeOnly, limit, cursor, since, inferred, birthInBasics });
  },
  /** G9：互相矛盾的组（对不上的几对，只给两边都出得去的） */
  'reads.conflicts'(userId, { share } = {}) {
    needUser('reads.conflicts', userId);
    if (isMemoryPaused(userId)) return pausedConflicts();
    const s = share ?? defaultShare();
    const episodes = (listEpisodes(userId, { limit: 100000 }) || []).filter((ep) => ep?.life_event?.kind);
    const visibleIds = visibleEpisodeIds(userId, episodes.map((ep) => ep.id), s);
    const dismissed = getProfile(userId)?.semantic_memory?.life?.dismissed_conflicts ?? [];
    return shapeConflicts({ episodes, visibleIds, entities: cardsOf(userId), share: s, dismissed });
  },
  /** G2 */
  'reads.entities'(userId, { share, types = null } = {}) {
    needUser('reads.entities', userId);
    return shapeEntities({ entities: cardsOf(userId), share: share ?? defaultShare(), types, periods: listPeriods(userId)?.periods ?? [] });
  },
  /** G3 */
  'reads.dimensions'(userId, { share, sensitiveDims = [] } = {}) {
    needUser('reads.dimensions', userId);
    return shapeDimensions({ assessment: getDimensionAssessment(userId), share: share ?? defaultShare(), sensitiveDims });
  },
  /** 你确认（或撤掉确认）一维的档：记在最新一份评估的那一维上（11-25 定）。 */
  'dimensions.confirmLevel'(userId, dimension, { confirmed = true, at = null } = {}) {
    needUser('dimensions.confirmLevel', userId);
    const next = confirmDimensionLevel(getDimensionAssessment(userId), dimension, { confirmed, at: at ?? nowIso() });
    getMemoryStore().saveDimensionAssessment(userId, next);
    const v = next.dimensions[dimension];
    return { dimension, level: v.level, confirmed: Boolean(v.owner_confirmed), confirmed_at: v.owner_confirmed?.at ?? null };
  },
  /** 决定（§3.7）：你确认过的那几条；带来的碎片只留过了范围那道闸的，时期只留你确认过的。 */
  'reads.decisions'(userId, { share } = {}) {
    needUser('reads.decisions', userId);
    if (isMemoryPaused(userId)) return pausedDecisions();
    const s = share ?? defaultShare();
    const decisions = listDecisions(userId).decisions || [];
    const epIds = decisions.flatMap((d) => (d.leads_to || []).filter((l) => l.kind === 'episode').map((l) => l.id));
    const visibleIds = epIds.length ? visibleEpisodeIds(userId, epIds, s) : new Set();
    const periodIds = new Set((listPeriods(userId)?.periods || []).filter((p) => p.status === 'confirmed').map((p) => p.id));
    return shapeDecisions({ decisions, entities: cardsOf(userId), share: s, visibleIds, periodIds });
  },
  /**
   * G10：找原因的证据。判是入库之后那一趟做的（src/memory/reason-sweep.mjs），这里只取行、过闸、出形状。
   * 健康、财务两维的概括取「同一道闸只放开敏感类那一层」的情节（原始记录不出 Gedo，出去的只有那一句）。
   */
  'reads.reasons'(userId, { share, sensitiveDims = [], now = null, lang = null } = {}) {
    needUser('reads.reasons', userId);
    if (isMemoryPaused(userId)) return pausedReasons();
    const s = share ?? defaultShare();
    const episodes = listEpisodes(userId, { limit: 100000 }) || [];
    const ids = episodes.map((ep) => ep.id);
    const visibleIds = visibleEpisodeIds(userId, ids, s);
    const gedoSideIds = visibleEpisodeIds(userId, ids, { ...s, sensitive: 'full' });
    let language = lang;
    if (!language) { try { language = store.getSettings?.(userId)?.language; } catch { language = null; } }
    return shapeReasons({ episodes, visibleIds, gedoSideIds, entities: cardsOf(userId), share: s, sensitiveDims, now: now ?? new Date(), lang: normalizeLang(language) });
  },
  /** G4 */
  'reads.identityModel'(userId) {
    needUser('reads.identityModel', userId);
    return shapeIdentityModel({ identity: getLatestIdentity(userId) });
  },
  /** 分身对访客说的那几样：你只对外面的 AI 关上的，那几格里也不带。 */
  'reads.visitorProfile'(userId) {
    needUser('reads.visitorProfile', userId);
    return visitorProfile(userId);
  },
  /** G5 */
  'reads.basics'(userId, { share } = {}) {
    needUser('reads.basics', userId);
    return shapeBasics({
      basics: getProfile(userId)?.core_identity?.basics ?? null,
      periods: listPeriods(userId)?.periods ?? [],
      entities: cardsOf(userId),
      share: share ?? defaultShare(),
    });
  },
  // ── 外来的提议落成待确认（世界开发方案 G13）：写回基础事实、提议图鉴卡；回执号＝候选 id ──
  /** 写回一项基础事实：值先按画像同一套规矩归一（不合规矩即 invalid）；已经是这个值回 already；同一条已在等你回那一条。 */
  'asks.next'(userId, { where = 'empty', lang = null, exclude = [] } = {}) {
    needUser('asks.next', userId);
    if (where === 'empty' && !askV2On()) return null;
    return nextAsk(userId, { where: where === 'card' ? 'card' : 'empty', lang, exclude: Array.isArray(exclude) ? exclude : [] });
  },
  /** 简报每周那一张只要数（§5.4 E）：开关不是 on、不让推测、暂停记忆都回 0。 */
  'asks.openGuessCount'(userId) {
    needUser('asks.openGuessCount', userId);
    return openGuessCount(userId);
  },
  'asks.quietReason': (text) => quietReason(text),
  'time.inferredTimes'(userId, { lang = null } = {}) {
    needUser('time.inferredTimes', userId);
    try { return relativeTimesFor(userId, { lang }); } catch { return {}; }
  },
  'basics.propose'(userId, { field, value, origin = 'world', ref = null } = {}) {
    if (!userId) throw Object.assign(new Error('basics.propose: userId is required'), { code: 'invalid' });
    if (!BASICS_FIELDS.includes(field)) throw Object.assign(new Error(`basics.propose: unknown field ${field}`), { code: 'invalid' });
    let normalized;
    try { normalized = mergeBasics({}, { [field]: value })[field]; }
    catch (e) { throw Object.assign(new Error(`basics.propose: ${e.message}`), { code: 'invalid' }); }
    if (normalized == null || (Array.isArray(normalized) && !normalized.length)) {
      throw Object.assign(new Error('basics.propose: empty value'), { code: 'invalid' });
    }
    const key = valueKey(normalized);
    const cur = getProfile(userId)?.core_identity?.basics?.[field];
    if (cur != null && valueKey(cur) === key) return { status: 'already', receipt_id: null };
    const pend = store.listCaptures(userId, { status: 'pending', kind: 'basics_suggest', limit: 200, maxAgeDays: 36500 }) || [];
    const dup = pend.find((c) => c.payload?.field === field && valueKey(c.payload?.value) === key);
    if (dup) return { status: 'pending', receipt_id: dup.id };
    const lang = langKey(store.getSettings(userId)?.language);
    const row = store.createCapture(userId, basicsCandidate({ field, value: normalized, origin, ref, lang }));
    return { status: 'pending', receipt_id: row.id };
  },
  /**
   * 提议一段时期（世界开发方案 11-26：住过的城、上学的城、现在的阶段、用工形式写回 Gedo）：进待确认，收下才成为确认过的时期。
   * 已经有同一段（同种类、同一年起、同名）：用工形式也一样或没带 → already（带那一段的 id）；带了不一样的用工形式 → 提议给那一段补这一格。
   */
  'periods.propose'(userId, { kind, label, start, end = null, place = null, employment_form = null, origin = 'world', ref = null } = {}) {
    if (!userId) throw Object.assign(new Error('periods.propose: userId is required'), { code: 'invalid' });
    if (!PROPOSAL_PERIOD_KINDS.includes(kind)) throw Object.assign(new Error(`periods.propose: kind ${kind} is not open to proposals`), { code: 'invalid' });
    let period;
    try { period = normalizePeriodInput({ kind, label, start, end, ...(place ? { place } : {}), ...(employment_form ? { employment_form } : {}) }); }
    catch (e) { throw Object.assign(new Error(`periods.propose: ${e.message}`), { code: 'invalid' }); }
    const confirmed = (listPeriods(userId).periods || []).filter((p) => p.status === 'confirmed');
    const hit = confirmed.find((p) => samePeriod(p, period));
    if (hit && (!period.employment_form || hit.employment_form === period.employment_form)) return { status: 'already', receipt_id: null, period_id: hit.id };
    const pend = store.listCaptures(userId, { status: 'pending', kind: 'period_suggest', limit: 200, maxAgeDays: 36500 }) || [];
    const dup = pend.find((c) => samePeriod(c.payload?.period, period) && (c.payload?.period?.employment_form ?? null) === (period.employment_form ?? null));
    if (dup) return { status: 'pending', receipt_id: dup.id };
    const lang = langKey(store.getSettings(userId)?.language);
    const row = store.createCapture(userId, periodCandidate({ period, targetId: hit?.id ?? null, origin, ref, lang }));
    return { status: 'pending', receipt_id: row.id };
  },
  /**
   * 提议改一条已有情节的年份或地点（世界开发方案 §4.5「给记忆车道的需求」，11-27：沙盘「待核对」里你改的）：进待确认，收下才改。
   * 情节要是这个人的、看得见的（删了、被取代了、排除了的抛 invalid）；年份四位到今年；地点按记忆认城的那一套归一，
   * 认不出又没给国家的抛 invalid。和现在一样的那一样不算，都一样回 already；同一条情节同样的改法已在等你回那一条。
   */
  'events.proposeCorrection'(userId, { id, event_time = null, place = null, origin = 'world', ref = null } = {}) {
    const bad = (m) => Object.assign(new Error(`events.proposeCorrection: ${m}`), { code: 'invalid' });
    if (!userId) throw bad('userId is required');
    const epId = typeof id === 'string' ? id.trim() : '';
    if (!epId) throw bad('id is required');
    if (!event_time && !place) throw bad('event_time or place is required');
    let year = null;
    if (event_time) { try { year = correctionYear(event_time); } catch (e) { throw bad(e.message); } }
    const normPlace = place ? correctionPlace(place) : null;
    if (place && !normPlace) throw bad('place not recognized');
    const ep = (getMemoryStore().listEpisodes(userId, { limit: 100000 }) || []).find((e) => e.id === epId);
    if (!ep) throw bad('episode not found');
    const change = correctionChange(ep, { year, place: normPlace });
    if (!Object.keys(change).length) return { status: 'already', receipt_id: null };
    const key = correctionKey(epId, change);
    const pend = store.listCaptures(userId, { status: 'pending', kind: 'event_correction_suggest', limit: 200, maxAgeDays: 36500 }) || [];
    const dup = pend.find((c) => correctionKey(c.payload?.episode_id, c.payload) === key);
    if (dup) return { status: 'pending', receipt_id: dup.id };
    const raw = String(ep.content_raw ?? '');
    const row = store.createCapture(userId, correctionCandidate({
      episodeId: epId, change, prev: { event_time: ep.event_time ?? null, place: episodePlace(ep) },
      excerpt: isSealedPlaceholder(raw) ? '' : correctionExcerpt(raw), origin, ref, lang: langKey(store.getSettings(userId)?.language),
    }));
    return { status: 'pending', receipt_id: row.id };
  },
  /** 提议一条决定（MEMORY_LIFE_REDESIGN §3.7：世界复盘交回的）：同一件已经有了回 already（带 id）；同一条提议已在等你回那一条。 */
  'decisions.propose'(userId, { origin = 'world', ref = null, ...input } = {}) {
    if (!userId) throw Object.assign(new Error('decisions.propose: userId is required'), { code: 'invalid' });
    let decision;
    try { decision = decisionFromProposal(input); }
    catch (e) { throw Object.assign(new Error(`decisions.propose: ${e.message}`), { code: 'invalid' }); }
    const hit = (listDecisions(userId).decisions || []).find((d) => sameDecision(d, decision));
    if (hit) return { status: 'already', receipt_id: null, decision_id: hit.id };
    const pend = store.listCaptures(userId, { status: 'pending', kind: 'decision_suggest', limit: 200, maxAgeDays: 36500 }) || [];
    const dup = pend.find((c) => sameDecision(c.payload?.decision, decision));
    if (dup) return { status: 'pending', receipt_id: dup.id };
    const row = store.createCapture(userId, decisionCandidate({ decision, origin, ref, lang: langKey(store.getSettings(userId)?.language) }));
    return { status: 'pending', receipt_id: row.id };
  },
  /** 你自己点出来的一条决定（chat：认了一条发现，记成决定）：直接写下，不进待确认。 */
  'decisions.add'(userId, { from_finding = null, ...input } = {}) {
    if (!userId) throw Object.assign(new Error('decisions.add: userId is required'), { code: 'invalid' });
    try { return saveDecision(userId, { ...input, source: 'user' }, { from_finding }); }
    catch (e) { throw Object.assign(new Error(`decisions.add: ${e.message}`), { code: 'invalid' }); }
  },
  'decisions.get'(userId, id) { return (userId && id && (listDecisions(userId).decisions || []).find((d) => d.id === String(id))) || null; },
  'decisions.remove'(userId, id) { return Boolean(userId && id) && deleteDecision(userId, String(id)); },
  /** 提议一张图鉴卡：同名的卡已经有了回 already（带卡 id）；同名的提议已在等你回那一条。 */
  'entities.propose'(userId, { name, entity_type = 'person', relation = null, origin = 'world', ref = null } = {}) {
    if (!userId) throw Object.assign(new Error('entities.propose: userId is required'), { code: 'invalid' });
    const n = String(name ?? '').trim().slice(0, 60);
    if (!n) throw Object.assign(new Error('entities.propose: name is required'), { code: 'invalid' });
    const type = PROPOSAL_ENTITY_TYPES.includes(entity_type) ? entity_type : 'person';
    const hit = store.matchEntityByName(userId, n, { type });
    if (hit) return { status: 'already', receipt_id: null, entity_id: hit.id };
    const lower = n.toLowerCase();
    const pend = store.listCaptures(userId, { status: 'pending', kind: 'entity_suggest', limit: 200, maxAgeDays: 36500 }) || [];
    const dup = pend.find((c) => String(c.payload?.name ?? '').trim().toLowerCase() === lower);
    if (dup) return { status: 'pending', receipt_id: dup.id };
    const lang = langKey(store.getSettings(userId)?.language);
    const row = store.createCapture(userId, entityCandidate({ name: n, entity_type: type, relation, origin, ref, lang }));
    return { status: 'pending', receipt_id: row.id };
  },
  /** 按回执号查状态：只给状态、种类、时间与落成了哪一条；不是这几类外来提议的、不是这个人的回 null。 */
  'inbox.receipt'(userId, receiptId) {
    if (!userId || !receiptId) return null;
    return receiptOf(store.getCapture(userId, String(receiptId)));
  },
  /** 目标办完写成人生事件（tasks，§3.5.1）：只按关键词判种类，不走主语闸。 */
  'time.lifeEventKindOf': (text) => detectLifeEventKind(String(text ?? '')) || null,
  /** 给世界的待办标题判类（G15 跟进）：记忆的敏感类 + 关系和婚育，同 reads.events 那一套。 */
  'share.worldClassesOfText': (text) => worldClassesOf({ text: String(text ?? '') }),
  /** 存着的一份范围 → 给你自己看的那一份：名单里已经没有人物卡的，说得出他叫什么。 */
  'share.forOwner': (row, cards, field) => shareForOwner(row, cards, field),
  /** 健康页的 memory_store 格子：向量索引后端的名字。 */
  'health': () => ({ memory_store: String(getMemoryStore().kind) }),
  // ── 候选 ──
  'inbox.list': (userId, opts = {}) => store.listCaptures(userId, opts),
  'inbox.get': (userId, captureId) => store.getCapture(userId, captureId),
  'capture.get': (userId, captureId) => store.getCapture(userId, captureId),
  'inbox.findDuplicate': (userId, { kind, payload } = {}) => store.findDuplicateCapture(userId, { kind, payload }),
  'inbox.create': (userId, row = {}) => store.createCapture(userId, row),
  'inbox.touch': (userId, captureId) => store.touchCapture(userId, captureId),
  /** 旧 a2a/inbound.mjs 撤单：那一条记成被拒，理由写明。 */
  'inbox.withdraw'(userId, captureId, { reason = 'withdrawn_by_sender', at = null } = {}) {
    if (!store.getCapture(userId, captureId)) return false;
    return !!store.updateCapture(userId, captureId, { status: 'rejected', rejected_reason: String(reason || 'withdrawn_by_sender'), decided_at: at || nowIso() });
  },
  async 'inbox.decide'(userId, decisions = []) {
    needUser('inbox.decide', userId);
    return processCaptureDecisions({ id: userId }, decisions);
  },
  // ── 人物卡 ──
  'entities.matchByName': (userId, name, opts = {}) => store.matchEntityByName(userId, name, opts),
  'entities.upsert': (userId, patch = {}) => store.upsertEntity(userId, patch),
  'entities.upsertFact': (userId, entityId, fact = {}) => store.upsertEntityFact(userId, entityId, fact),
  'entities.touch': (userId, entityId, ts) => store.touchEntity(userId, entityId, ...(ts ? [ts] : [])),
  'entities.list': (userId, { type, kept } = {}) => (kept ? store.listCardsAndKept(userId).filter((e) => !type || e.entity_type === type) : store.listEntities(userId, { type })),
  'entities.seedFromPcp': (userId, entries = []) => store.seedRelationshipsFromPcp(userId, entries),
  /** Store 适配器的 deleteEntity：删卡后（只要给了 id）发 memory.entity_deleted。 */
  'entities.delete': (userId, id) => !!store.deleteEntity(userId, id),
  'entities.generateInviteToken': (userId, id) => store.generateInviteToken(userId, id),
  /** 旧 store.getRelationship：主人的一张 person 卡。 */
  'entities.personCard'(ownerId, cardId) {
    if (!ownerId || !cardId) return null;
    const e = store.getEntity(ownerId, String(cardId));
    return e && e.entity_type === 'person' ? e : null;
  },
  'entities.byInviteToken': (token) => (token ? store.findPersonByInviteToken(String(token)) : null),
  'entities.matchPersonByName'(ownerId, name) {
    const e = name ? store.matchEntityByName(ownerId, String(name), { type: 'person' }) : null;
    return e ? { id: e.id } : null;
  },
  /** 旧 persona-adopt：追加一条事实（不按键替换），落盘时照旧过 30 条上限。 */
  'entities.appendFact'(ownerId, cardId, { k, v } = {}) {
    const card = ownerId && cardId ? store.getEntity(ownerId, String(cardId)) : null;
    if (!card || card.entity_type !== 'person' || !String(k ?? '').trim() || !String(v ?? '').trim()) return null;
    const saved = store.upsertEntity(ownerId, { id: card.id, facts: [...(card.facts || []), { k: String(k), v: String(v) }] });
    return saved ? { id: saved.id } : null;
  },
  /** 撤回上面加的那一句；字改过了的留着。 */
  'entities.takeBackFact'(ownerId, cardId, fact) {
    const card = ownerId && cardId ? store.getEntity(ownerId, String(cardId)) : null;
    const { facts, left } = withoutFact(card?.facts, fact);
    if (left) return left;
    store.upsertEntity(ownerId, { id: card.id, facts });
    return 'restored';
  },
  /** 撤回 capture.write 刚写的那一条；你后来动过的留着。删法与记忆页删一条相同。 */
  'capture.takeBack'(userId, itemId) {
    const item = itemId ? store.listMemoryItems(userId).find((x) => x.id === itemId) : null;
    if (!item) return 'gone';
    const ep = listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true })
      .find((e) => e.legacy_item_id === item.id || e.id === item.content_struct?.episode_id);
    // 情节没写成、只落了旧层那半条的：收掉它
    if (!ep) return store.deleteMemoryItem(userId, item.id) ? 'restored' : 'gone';
    if (episodeTouched(ep, item, listChanges(userId, { episodeIds: [ep.id] }))) return 'changed';
    if (!deleteEpisodeWithHistory({ store, userId, episodeId: ep.id }).removed) return 'gone';
    publish('memory.ai_scope_narrowed', { user_id: userId, reason: 'memory_deleted' });
    return 'restored';
  },
  // ── 条目、状态、八维 ──
  'items.list': (userId) => store.listMemoryItems(userId),
  'ecs.history': (userId, opts = {}) => store.getECSHistory(userId, opts),
  'dimensions.history': (userId, opts = {}) => getDimensionAssessmentHistory(userId, opts),
  // ── 情节、画像、工作记忆、身份、测评（引擎自己的文件）──
  'episodes.count': (userId, opts = {}) => countEpisodes(userId, opts),
  'episodes.list': (userId, opts = {}) => listEpisodes(userId, opts),
  'episodes.sameDay': (userId, episodeId) => sameDayOf(listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }), episodeId, {
    timezone: accountTimezone(store.getSettings(userId)), recordIdOf: recordIdOfEpisode,
  }),
  // 用户指着的一份资料、一条笔记、一条记忆：规矩在 ./pointed.mjs
  'pointed.read': createPointed({
    sources: SourceStore, notes: { getNote, noteExpired, listEvents },
    searchOne: (userId, sourceId, { q, limit }) => archiveSearch(userId, { q, sourceId, limit }),
    listEpisodes: (userId) => listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }),
    timezoneOf: (userId) => accountTimezone(store.getSettings(userId)),
  }),
  'profile.get': (userId) => getProfile(userId),
  'profile.update': (userId, patch = {}, opts = {}) => updateProfile(userId, patch, opts),
  'reads.working': (userId) => getWorkingMemory(userId),
  'identity.latest': (userId) => getLatestIdentity(userId),
  'assessment.latest': (userId) => getLatestAssessment(userId),
  'assessment.versions': (userId, opts = {}) => getAssessmentVersions(userId, opts),
  'assessment.draft': (userId) => getAssessmentDraft(userId),
  'assessment.saveDraft': (userId, draft) => saveAssessmentDraft(userId, draft),
  'assessment.appendVersion': (userId, version) => appendAssessmentVersion(userId, version),
  'assessment.clearDraft': (userId) => clearAssessmentDraft(userId),
  /** 旧 CareAgent.recordCareDismiss（原样口径；规则存在记忆的 proceduralRules）。*/
  'procedures.recordCareDismiss'(userId, careType) {
    const rules = store.listProceduralRules(userId) ?? [];
    const existing = rules.find((r) => r.rule_type === 'suppress_care' && r.context?.care_type === careType);
    if (existing) {
      const newCount = (existing.evidence_count ?? 1) + 1;
      return store.updateProceduralRule(existing.id, { evidence_count: newCount, active: newCount < MAX_CARE_DISMISS });
    }
    return store.createProceduralRule({ userId, rule_type: 'suppress_care', description: `用户多次拒绝 ${careType} 类关怀`, context: { care_type: careType }, evidence_count: 1, active: true });
  },
  // ── 外部会话与来源 ──
  'sessions.listExternal': (userId, opts = {}) => store.listExternalSessions(userId, opts),
  /** 旧 DELETE /v1/memory/sources/:id：取消任务 + 清未决候选 + 删目录。已确认碎片保留（归用户记忆管理）。 */
  'sources.purge'(userId, sourceId) {
    if (!SourceStore.getSource(userId, sourceId)) return false;
    cancelJobsBySource(userId, sourceId);
    store.deleteCapturesBySource(userId, sourceId);
    SourceStore.deleteSource(userId, sourceId);
    return true;
  },
  // ── 12-24 chat 点名：「等你确认」──
  'waiting.list'(userId, { lang = null, now = null } = {}) {
    needUser('waiting.list', userId);
    const L = waitingLang(userId, lang);
    const at = resolveNow(now);
    const snapshot = inboxOf(userId);
    const { batches, ...inbox } = inboxView(userId, snapshot, L);
    const checks = W.shapeChecks(listEpisodes(userId, { limit: 100000, includeSuperseded: true, lifeOnly: true }), {
      dismissed: getProfile(userId)?.semantic_memory?.life?.dismissed_conflicts || [],
      today: toWallClock(accountTimezone(store.getSettings(userId)), at).slice(0, 10), at: at.toISOString(),
    });
    return {
      ...inbox, batches: batches.map(W.batchSummary), ...checks,
      guesses: askV2On() ? W.shapeGuesses(openGuesses(userId, { lang: L, now: at })) : [],
      kept: W.shapeKept(snapshot, W.acceptedBatches(decidedRows(userId, 'confirmed'), { since: weekAgo(), nameOf: sourceNameOf(userId) })),
    };
  },
  'waiting.batch'(userId, key, { lang = null } = {}) {
    needUser('waiting.batch', userId);
    const b = inboxView(userId, inboxOf(userId), waitingLang(userId, lang)).batches.find((x) => x.head.key === key);
    return b ? W.batchDetail(b) : null;
  },
  async 'waiting.decide'(userId, { batch, accept = [], drop = [], edits = {}, batch_id = null, more = false } = {}) {
    needUser('waiting.decide', userId);
    const items = inboxOf(userId).items.filter((it) => !it.conflict && W.batchKeyOf(it) === batch);
    // 接着上一段发的时候，这一批可能已经只剩几条，也可能一条不剩：后一种回 null，客户端当作已经处理完
    if (!items.length) return null;
    return W.decideInBatch({
      items, accept, drop, edits, more, batchId: W.BATCH_ID.test(String(batch_id || '')) ? batch_id : W.newBatchId(), canUndo: W.batchUndoable(items[0].origin),
      known: (id) => !!store.getCapture(userId, id),
      run: (decisions, opts) => decideInboxBatch({ id: userId }, decisions, opts),
    });
  },
  async 'waiting.undo'(userId, { kind, key, ids, max } = {}) {
    needUser('waiting.undo', userId);
    const user = { id: userId };
    const putBack = (rows) => W.undoEach(rows, (some) => putCapturesBack(user, some), { max });
    if (Array.isArray(ids)) return putBack(ids.map((id) => store.getCapture(userId, String(id))).filter(Boolean));
    if (key && W.PUT_BACK.includes(kind)) return putBack(W.ofBatch(decided(userId), { kind, key: String(key), since: weekAgo() }));
    if (!key || !Object.hasOwn(W.UNDO_BY, String(kind))) throw Object.assign(new Error('waiting.undo: ids, or kind and key, are required'), { code: 'invalid' });
    return W.undoAll((limit) => undoCapturesBatch(user, { [W.UNDO_BY[kind]]: String(key), limit }), { max });
  },
  'waiting.handled'(userId, { lang = null, limit = 50 } = {}) {
    needUser('waiting.handled', userId);
    const L = waitingLang(userId, lang);
    return W.shapeHandled(decided(userId), { since: weekAgo(), candidateOf: (c) => captureToCandidate(c, L), nameOf: sourceNameOf(userId), lang: L, limit });
  },
  /** 旧 store.createCapture：同内容待确认的已在就返回那一条（切片里的 findDuplicate 与旧树同口径）。 */
  'inbox.propose'(userId, candidate = {}) {
    if (!userId) throw Object.assign(new Error('inbox.propose: userId is required'), { code: 'invalid' });
    const row = store.createCapture(userId, candidate);
    return { id: row.id };
  },
  /** 旧 store.countCaptures。 */
  'inbox.count'(userId, filter = {}) {
    return store.countCaptures(userId, filter);
  },
  /** 旧 intake.service duplicateOf 的后半：待确认的待办候选里同一件——去重键相同或近似重复。 */
  'inbox.findPendingTask'(userId, title) {
    const t = normalizeForDedup(title);
    if (!t) return null;
    const key = taskDedupKey({ title });
    const pend = store.listCaptures(userId, { status: 'pending', kind: 'task', limit: 200 }) || [];
    const hit = pend.find((c) => taskDedupKey(c.payload || {}) === key || isNearDuplicate(t, normalizeForDedup(c.payload?.title)));
    return hit ? hit.id : null;
  },
  /** 旧 store.supersedeCapturesByRecord。 */
  'inbox.supersedeByRecord'(userId, opts = {}) {
    return store.supersedeCapturesByRecord(userId, opts);
  },
  /** 旧 store.getEntity 的窄口：只交 id / 名字 / 类型。 */
  'entities.get'(userId, ref) {
    if (!userId || !ref) return null;
    const e = store.getEntity(userId, String(ref));
    return e ? { id: e.id, name: e.name ?? '', entity_type: e.entity_type ?? 'other' } : null;
  },
  /** 旧 intake.service peopleMentioned：名字或别名（≥ 2 字）出现就算，含 ai_excluded，最多 20 个。 */
  'entities.mentionedPeople'(userId, text) {
    const t = lower(text);
    if (!t) return [];
    let list = [];
    try { list = store.listEntities(userId, { type: 'person' }) || []; } catch { list = []; }
    const out = [];
    for (const e of list) {
      const names = [e.name, ...(Array.isArray(e.aliases) ? e.aliases : [])].map(lower).filter((n) => n.length >= 2);
      if (names.some((n) => t.includes(n))) out.push(e.id);
    }
    return out.slice(0, 20);
  },
});
