// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆引擎的假实现：内存版，行为最小但正确。
 * createFake(host) 返回与 ../api.mjs createApi(host) 同形状的对象（OPERATIONS 的每个键一个成员）；测试台（core/testkit
 * assembleFakes）把它放进上层模块的 host.modules.memory：
 *
 *   const memory = createFake(host);              // host.ports 缺省是 createFakePorts()；host.emit 收事件
 *   memory['capture.write']({ userId, contentRaw, writeOrigin });
 *   memory['episodes.search'](userId, '杭州');
 *
 * 有状态的操作只覆盖别的模块真在用的那批（FAKE_OPERATIONS）；名字、参数、返回值的形状与旧树逐个对过（各函数旁注明出处，按旧名写）。
 * 没覆盖的调到会抛 MemoryError(NOT_IN_FAKE) 点名——缺哪个就来这里补，同一条用例要在真引擎上也过（test/contract-suite.mjs 真假共用）。
 * 纯函数与常量（binding:'static'）用 ../ops/static.mjs 里的同一份实现。契约目录里只有这个文件可以 import 本模块内部。
 */
import { MemoryStore } from '../src/memory/store/MemoryStore.mjs';
import { STATIC_OPS } from '../ops/static.mjs';
import { createFakePorts } from '../host/fake-ports.mjs';
import { assertPorts } from '../host/ports.mjs';
import { assertEventPayload } from './events.mjs';
import { OPERATIONS, ADDED_OPERATIONS, ERRORS, MemoryError } from './index.mjs';
import * as Share from '../src/lib/share-scope.mjs';
import { accountTimezone } from '../src/lib/timezone.mjs';
import { shapeDecisions, pausedDecisions } from '../ops/world-reads.mjs';
import { shapeEvents, pausedEvents, shapeConflicts, pausedConflicts, shapeEntities, shapeDimensions, shapeIdentityModel, shapeBasics, shapeReasons, pausedReasons, defaultShare, confirmDimensionLevel } from '../ops/world-reads.mjs';
import { worldClassesOf } from '../ops/world-classes.mjs';
import { sameDayOf } from '../ops/same-day.mjs';
import { createPointed } from '../ops/pointed.mjs';
import { decisionFromProposal, decisionCandidate, sameDecision, correctionYear, correctionChange, correctionKey, correctionCandidate, correctionExcerpt, episodePlace } from '../ops/proposals.mjs';
import { basicsCandidate, periodCandidate, samePeriod, PROPOSAL_PERIOD_KINDS, entityCandidate, valueKey, receiptOf, PROPOSAL_ENTITY_TYPES } from '../ops/proposals.mjs';
import { pickAsk, askV2On, langOfKey, birthFromLegacy, quietReason } from '../src/memory/ask-bank.mjs';
import { inferRelativeTimes, basisLines } from '../src/memory/relative-time.mjs';
import * as Waiting from '../ops/waiting.mjs';
import { episodeTouched, withoutFact } from '../ops/take-back.mjs';
import { isClosedOutside, closedOf, judgeOf, withoutClosedForVisitors } from '../src/memory/closed-outside.mjs';
import { classifyDimensions } from '../src/memory/dimension-classifier.mjs';

const now = () => new Date().toISOString();
let seq = 0;
const newId = (p) => `${p}_fake_${(++seq).toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKC');
// 关键词命中：中文按字、拉丁按词；全部查询片段都出现才算（与旧树 searchEpisodes 的「都要有」同向，打分更粗）
function tokens(q) {
  const t = norm(q).trim();
  if (!t) return [];
  const latin = t.match(/[a-z0-9]+/g) ?? [];
  const cjk = [...t.replace(/[a-z0-9\s\p{P}]/gu, '')];
  return [...latin, ...cjk];
}
const matches = (text, q) => { const want = tokens(q); if (!want.length) return false; const hay = norm(text); return want.every((w) => hay.includes(w)); };

// 与旧树 lib/share-scope.mjs DEFAULT_SHARE 同值（外部 AI 的缺省范围）
const DEFAULT_SHARE = Object.freeze({ preset: 'all', context: 'all', sensitive: 'none', exclude_dims: Object.freeze([]), exclude_people: Object.freeze([]), detail: 'verbatim' });
const INGESTED_CHANNELS = new Set(['sync', 'collector', 'forward']); // 旧树 memory/source-store.mjs
const CODING_PLATFORMS = ['claude_code', 'codex', 'cursor'];
const SOURCE_TYPES = ['file', 'url', 'text', 'chat_export'];
const SOURCE_CHANNELS = ['manual', 'chat', 'sync', 'collector', 'forward', 'gedo', 'gmp'];
const FORGET_KIND = 'memory_forget'; // 旧树 forget-request.mjs FORGET_KIND
// 旧树 memory/types.mjs EPISODE_TYPES：情节只认这 8 种，别的类型 captureMemory 照样建旧层条目、但情节写不进（非 strict 时回 episode: null）
const EPISODE_TYPES = Object.freeze(['important_info', 'personal_trait', 'key_event', 'date_reminder', 'milestone', 'failure_learning', 'decision', 'relationship_event']);
const defaultProfile = () => ({ core_identity: {}, semantic_memory: { dimensions: {} } });
const deepMerge = (a, b) => { for (const [k, v] of Object.entries(b ?? {})) { if (v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object') deepMerge(a[k], v); else a[k] = v; } return a; };
const FORGET_UNDO_MS = 10 * 60 * 1000;

/** 内存版 MemoryStore：旧树 memory/store/MemoryStore.mjs 接口的子集（别的模块经 getMemoryStore() 用到的那些）。 */
export class FakeMemoryStore extends MemoryStore {
  constructor() { super(); this.users = new Map(); }
  get kind() { return 'fake'; }
  #u(userId) {
    if (!this.users.has(userId)) this.users.set(userId, { profile: defaultProfile(), working: {}, episodes: [], lifePreferences: [], embeddings: new Map(), forgotten: [] });
    return this.users.get(userId);
  }
  getProfile(userId) { return this.#u(userId).profile; }
  // 旧树 memory-file.service updateProfile：只合并 core_identity（深合并）与 semantic_memory.dimensions（按维浅合并）
  updateProfile(userId, patch = {}) {
    const p = this.#u(userId).profile;
    if (patch.core_identity) deepMerge(p.core_identity, patch.core_identity);
    if (patch.semantic_memory?.dimensions) for (const [d, data] of Object.entries(patch.semantic_memory.dimensions)) p.semantic_memory.dimensions[d] = { ...p.semantic_memory.dimensions[d], ...data };
    return p;
  }
  replaceProfile(userId, next) { this.#u(userId).profile = { ...defaultProfile(), ...(next ?? {}) }; return this.#u(userId).profile; }
  getLifePreferences(userId) { return this.#u(userId).lifePreferences; }
  saveLifePreferences(userId, list) { this.#u(userId).lifePreferences = Array.isArray(list) ? [...list] : []; return this.#u(userId).lifePreferences; }
  getWorkingMemory(userId) { return this.#u(userId).working; }
  updateWorkingMemory(userId, patch) { Object.assign(this.#u(userId).working, patch ?? {}); return this.#u(userId).working; }
  addEpisode(userId, data) {
    const ep = { id: data?.id ?? newId('ep'), user_id: userId, type: data?.type ?? 'note', content_raw: String(data?.content_raw ?? ''), tags: [...(data?.tags ?? [])],
      dimensions: [...(data?.dimensions ?? [])], entity_ids: [...(data?.entity_ids ?? [])], source_id: data?.source_id ?? null, origin: data?.origin ?? null,
      status: data?.status ?? 'active', tier: data?.tier ?? 'active', ai_excluded: data?.ai_excluded === true, ...(data?.outside_ai_excluded === true ? { outside_ai_excluded: true } : {}), superseded_by: null, created_at: data?.created_at ?? now(),
      // 给世界的读口要的几样（真引擎的情节上本来就有）：不给就不落键
      ...(data?.life_event ? { life_event: data.life_event } : {}), ...(data?.event_time ? { event_time: data.event_time } : {}), ...(data?.authority ? { authority: data.authority } : {}),
      // 性质（计划 / 事件 / 状态 / 观点）：「等你确认」认日子过了的计划要它
      ...(data?.nature ? { nature: data.nature } : {}),
      // 主语（G9）：真引擎经 annotations 落 subject（名字、卡、你在不在场）
      ...(data?.subject?.name ? { subject: { name: String(data.subject.name), entity_id: data.subject.entity_id ?? null, ...(['present', 'hearsay', 'unsure'].includes(data.subject.role) ? { role: data.subject.role } : {}) } } : {}),
      // 地点标注（12-22）：真引擎经 annotations 落 place；by: 'you' 是你改过或收下的更正
      ...(data?.place?.name ? { place: { name: String(data.place.name), city: data.place.city ?? null, country: data.place.country ?? null, entity_id: data.place.entity_id ?? null, ...(data.place.by === 'you' ? { by: 'you' } : {}) } } : {}),
      // 收法（G11）：真引擎经 annotations 落 confirmed_via（single | batch）
      ...(data?.confirmed_via ? { confirmed_via: data.confirmed_via } : {}) };
    this.#u(userId).episodes.push(ep);
    return ep;
  }
  // 旧树：新的在前；缺省不含 AI 不可见与被取代的
  listEpisodes(userId, { type, limit = 100, includeExcluded = false, includeSuperseded = false, lifeOnly = false } = {}) {
    let list = [...this.#u(userId).episodes].reverse();
    if (lifeOnly) list = list.filter((e) => e.life_event || e.nature === 'plan');
    if (!includeExcluded) list = list.filter((e) => !e.ai_excluded);
    if (!includeSuperseded) list = list.filter((e) => !e.superseded_by);
    if (type) list = list.filter((e) => e.type === type);
    return list.slice(0, limit);
  }
  countEpisodes(userId, opts = {}) { return this.listEpisodes(userId, { ...opts, limit: Infinity }).length; }
  searchEpisodes(userId, query, { limit = 5 } = {}) { return this.listEpisodes(userId, { limit: Infinity }).filter((e) => matches(e.content_raw, query)).slice(0, limit); }
  setEpisodeFlag(userId, episodeId, patch) { const ep = this.#u(userId).episodes.find((e) => e.id === episodeId); if (!ep) return null; Object.assign(ep, patch ?? {}); return ep; }
  deleteEpisode(userId, episodeId) { const u = this.#u(userId); const i = u.episodes.findIndex((e) => e.id === episodeId); if (i < 0) return false; u.episodes.splice(i, 1); u.embeddings.delete(episodeId); return true; }
  removeEpisode(userId, episodeId) { return this.deleteEpisode(userId, episodeId); }
  existingEpisodeIds(userId, ids) { const have = new Set(this.#u(userId).episodes.map((e) => e.id)); return new Set((ids ?? []).filter((x) => have.has(x))); }
  currentEpisodes(userId, ids) {
    const byId = new Map(this.#u(userId).episodes.map((e) => [e.id, e]));
    const latest = (id) => { let ep = byId.get(id); for (let i = 0; i < 32 && ep?.superseded_by; i += 1) ep = byId.get(ep.superseded_by); return ep?.superseded_by ? undefined : ep; };
    return new Map([...(ids ?? [])].map((id) => [id, latest(id)]).filter(([, ep]) => ep));
  }
  /** 说了「忘掉」的记一笔（真实现记在 raw-hidden 的账本里），过了撤销时限才算数。 */
  noteForgotten(userId, ids, until) { this.#u(userId).forgotten.push({ ids, until }); }
  forgottenCopies(userId, at = Date.now()) { return new Set(this.#u(userId).forgotten.filter((f) => Date.parse(f.until) <= at).flatMap((f) => f.ids)); }
  saveEpisodeEmbedding(userId, episodeId, vector) { this.#u(userId).embeddings.set(episodeId, vector); }
  listEmbeddedEpisodeIds(userId) { return new Set(this.#u(userId).embeddings.keys()); }
  wipeUserMemory(userId) { this.users.delete(userId); return true; }
}

/** 假实现覆盖的有状态操作（按旧名列；FAKE_OPERATIONS 是换成契约名后的那份）。 */
const FAKE_LEGACY = Object.freeze([
  'getMemoryStore', 'captureMemory', 'searchOwnEpisodes', 'recentOwnEpisodes', 'recallOwnEpisodes', 'isMemoryPaused', 'langOf',
  'applyForget', 'forgetUndoable', 'coversForgotten', 'resolveForgetTargets',
  'listReplyPreferences', 'removeReplyPreference', 'replyPreferenceLines',
  'embedText', 'embedQuery', 'computeState', 'renderStateContext',
  'shareForKey', 'searchMemories', 'recentMemories', 'readProfile', 'countShared', 'visibleEpisodeIds', 'listGoalsShared', 'filterPublicMemories',
  'createSource', 'getSource', 'listSources', 'updateSource', 'deleteSource', 'isCodingSessionSource', 'readChunks',
  // 11-15（分身页 v2 的旧树改动移植）：avatar 点名要的来源口——原件 / 正文读写、归集判定、对外发布过判定；改动记录的订阅（avatar + world）
  'saveText', 'readText', 'readRaw', 'isIngestedSource', 'isPublishedOrigin',
  'onChangeRecorded', // 实现在下面 added 里（PR #135 起就有），这里列上是让 FAKE_OPERATIONS 认它
]);
const LEGACY_TO_NAME = Object.fromEntries(Object.entries(OPERATIONS).map(([name, op]) => [op.legacy, name]));
/** 假实现覆盖的有状态操作（契约名）。契约测试守着：被两个以上上层模块直接用的必须在这里。 */
export const FAKE_OPERATIONS = Object.freeze([...FAKE_LEGACY.map((n) => LEGACY_TO_NAME[n]), ...Object.keys(ADDED_OPERATIONS)]);

/** 还没搬入的常量，假实现照旧树的值给（出处：forget-request / memory-reads / share-scope / context-builder / types / lib/constants）。 */
const FAKE_CONSTS = Object.freeze({
  FORGET_MAX: 10,
  MAX_SEARCH_LIMIT: 20,
  SENSITIVE_DIMS: Object.freeze({ health: 'health', finance: 'finance' }),
  CITATION_RE: /\[M\d{1,3}\]/,
  FICTIONAL_TAGS: Object.freeze(['sim', 'parallel_life', 'parallel_world']),
  LIFE_EVENT_KINDS: Object.freeze(['relocation', 'education', 'career', 'family', 'health', 'finance', 'journey', 'achievement', 'relationship', 'turning']),
  LIFE_DIMENSIONS: Object.freeze(['health', 'career', 'family', 'finance', 'growth', 'social', 'hobby', 'self_realization']),
});

/**
 * @param {{ ports?: object, emit?: (name: string, payload: object) => void }} [host]  测试台的假宿主或 { ports, emit }
 *   ports 缺省是 createFakePorts()；emit 缺省丢弃（载荷仍过 assertEventPayload，正文混进事件会在这里就炸）。
 */
export function createFake(host = {}) {
  const ports = assertPorts(host.ports ?? createFakePorts(), { partial: true });
  const emit = (name, payload) => { assertEventPayload(name, payload); host.emit?.(name, payload); };
  const mem = new FakeMemoryStore();
  const sources = new Map(); // userId -> Map(id -> meta)
  const sourceFiles = new Map(); // `${userId}/${sourceId}/raw|text` -> Buffer | string（旧树来源目录里的原件与正文）
  const captures = new Map(); // userId -> capture[]（旧 pendingCaptures 的子集字段）
  const entities = new Map(); // userId -> entity[]（旧 entities 的子集字段）
  const written = new Map(); // itemId -> { item, episodeId }（capture.write 写下时的样子，capture.takeBack 拿它比）
  const capsOf = (userId) => { if (!captures.has(userId)) captures.set(userId, []); return captures.get(userId); };
  const entsOf = (userId) => { if (!entities.has(userId)) entities.set(userId, []); return entities.get(userId); };
  const dedupText = (s) => norm(s).replace(/[\s\p{P}]+/gu, '');
  const notes = new Map(); // `${userId}/${noteId}` -> 笔记（只有种子入口写）
  const srcOf = (userId) => { if (!sources.has(userId)) sources.set(userId, new Map()); return sources.get(userId); };
  const settings = (userId) => ports.identity?.settings?.(userId) ?? {};
  const settingsRow = (userId) => ports.identity?.settingsRow?.(userId) ?? null;

  // 旧树 memory/context-builder.mjs isMemoryPaused
  const isMemoryPaused = (userId) => settings(userId)?.privacy_settings?.pause_memory === true;
  // 没写年份的「大二那年」算出的那一段：与真引擎 asks.service relativeTimesFor 同一个纯函数、同样的锚点与闸（假实现不缓存）
  const inferredTimesOf = (userId, { lang = null, withAnchor = false } = {}) => {
    const s = settings(userId);
    if (s?.privacy_settings?.allow_guess === false || isMemoryPaused(userId)) return {};
    const p = mem.getProfile(userId) ?? {};
    const ci = p.core_identity ?? {};
    const basics = ci.basics ?? {};
    const at = new Date();
    const birthFrom = basics.birth?.value ? 'basics' : 'legacy';
    const birth = birthFrom === 'basics' ? basics.birth : birthFromLegacy(ci.birthday, at.getUTCFullYear());
    const raw = inferRelativeTimes({
      episodes: mem.listEpisodes(userId, { limit: Infinity, includeExcluded: true }), birth,
      periods: p.semantic_memory?.life?.periods ?? [], home: [basics.hometown?.name, basics.birthplace?.name].filter(Boolean), now: at,
    });
    const L = langOfKey(lang || s?.language);
    const out = {};
    for (const [id, x] of Object.entries(raw)) {
      out[id] = { value: x.value, ...(x.end ? { end: x.end } : {}), precision: x.precision, approximate: true, basis: basisLines(x.basis, L) };
      if (withAnchor) out[id].anchor = x.basis?.anchor === 'said' ? { kind: 'said', id: x.basis.said_id ?? null } : { kind: 'birth', from: birthFrom };
    }
    return out;
  };
  // 旧树 memory/recall.mjs
  const recentOwnEpisodes = (userId, { limit = 5 } = {}) => (isMemoryPaused(userId) ? [] : mem.listEpisodes(userId, { limit }));
  const searchOwnEpisodes = (userId, query, { limit = 5 } = {}) => {
    if (isMemoryPaused(userId)) return [];
    const q = String(query || '').trim();
    return q ? mem.searchEpisodes(userId, q, { limit }) : recentOwnEpisodes(userId, { limit });
  };
  // 旧树 memory/reply-preferences.mjs：存在 settings 行的 reply_preferences 里
  const listReplyPreferences = (userId) => (userId ? (Array.isArray(settingsRow(userId)?.reply_preferences) ? settingsRow(userId).reply_preferences : []) : []);
  // 旧树 mcp/memory-reads.mjs：暂停时三种读都回信封 + notice
  const paused = (schema) => ({ schema, count: 0, items: [], notice: 'memory_paused_by_owner' });
  const shape = (ep) => ({ id: ep.id, type: ep.type, content: ep.content_raw, created_at: ep.created_at, dimensions: ep.dimensions });
  const visible = (ep) => !ep.ai_excluded && !isClosedOutside(ep) && ep.status !== 'provisional' && ep.tier !== 'cold';

  const impl = {
    getMemoryStore: () => mem,

    // 旧树 memory/capture.mjs：返回 { item, episode }；userId 必填（store 参数在新引擎里不再需要，传了也不用）
    captureMemory({ userId, type, contentRaw, tags = [], source, dimensions = [], entityIds = [], sourceId = null, writeOrigin = null, status, tier, createdAt, strict = false } = {}) {
      if (!userId) throw new Error('captureMemory: store and userId are required');
      const item = { id: newId('mem'), user_id: userId, type, content_raw: String(contentRaw ?? ''), tags: [...tags], source: source ?? null, created_at: createdAt ?? now() };
      if (!EPISODE_TYPES.includes(type)) {
        const err = new Error(`Invalid episode type: ${type}. Must be one of: ${EPISODE_TYPES.join(', ')}`);
        if (strict) throw err;
        return { item, episode: null };
      }
      const episode = mem.addEpisode(userId, { type, content_raw: item.content_raw, tags, dimensions, entity_ids: entityIds, source_id: sourceId, origin: writeOrigin, status, tier, created_at: item.created_at });
      emit('memory.episode_written', { user_id: userId, episode_id: episode.id, type, origin: writeOrigin, tier: episode.tier });
      written.set(item.id, { item, episodeId: episode.id });
      return { item, episode };
    },
    searchOwnEpisodes,
    recentOwnEpisodes,
    // 旧树：没给查询词＝最近几条；否则只走碎片路
    async recallOwnEpisodes(userId, query, { limit = 5 } = {}) { return searchOwnEpisodes(userId, query, { limit }); },
    isMemoryPaused,
    // 旧树 memory/engines/i18n.mjs：只认 zh / ja，其余 en
    langOf(userId) { const l = settings(userId)?.language; return l === 'zh' ? 'zh' : l === 'ja' ? 'ja' : 'en'; },

    // 旧树 memory/forget-request.mjs applyForget：返回 { capture, items, settled }；mode 'suppress' 只挡不删
    applyForget(user, { episodeIds = [], requestText = null, mode = 'forget', recordIds = [] } = {}) {
      const userId = user?.id;
      const none = { capture: null, items: [], settled: Promise.resolve() };
      if (!userId) return none;
      const targets = mem.listEpisodes(userId, { limit: Infinity }).filter((e) => episodeIds.includes(e.id));
      if (!targets.length) return none;
      for (const ep of targets) mem.setEpisodeFlag(userId, ep.id, { ai_excluded: true });
      const undoUntil = new Date(Date.now() + FORGET_UNDO_MS).toISOString();
      if (mode !== 'suppress') mem.noteForgotten(userId, targets.map((e) => e.id), undoUntil);
      const capture = { id: newId('cap'), user_id: userId, kind: FORGET_KIND, status: 'confirmed', created_at: now(),
        payload: { episode_ids: targets.map((e) => e.id), record_ids: [...recordIds], request_text: requestText, mode, undo_until: undoUntil, finalized: false } };
      emit('memory.forgotten', { user_id: userId, capture_id: capture.id, episode_ids: capture.payload.episode_ids, record_ids: capture.payload.record_ids, mode, undo_until: undoUntil });
      return { capture, items: targets.map((e) => ({ id: e.id, content: e.content_raw })), settled: Promise.resolve() };
    },
    // 旧树原样
    forgetUndoable(capture, at = Date.now()) {
      if (capture?.kind !== FORGET_KIND || capture.payload?.finalized) return false;
      const until = Date.parse(capture.payload?.undo_until || '');
      return !Number.isFinite(until) || at <= until;
    },
    // 旧树用近似去重 + 分词重合；这里只做「一句包含另一句」，覆盖面窄于真实现、方向一致（不会多判）
    coversForgotten(hint, content) { const h = norm(hint).trim(); const c = norm(content).trim(); return Boolean(h && c && (c.includes(h) || h.includes(c))); },
    // 旧树：查询短于 2 个字回 []；返回情节数组
    async resolveForgetTargets(userId, hint, { limit = 3 } = {}) {
      const q = String(hint ?? '').trim();
      if (!userId || q.length < 2) return [];
      return mem.searchEpisodes(userId, q, { limit });
    },

    listReplyPreferences,
    removeReplyPreference(userId, id) {
      if (!userId || !id) return false;
      const list = listReplyPreferences(userId);
      const next = list.filter((p) => p.id !== id);
      if (next.length === list.length) return false;
      ports.identity?.patchSettings?.(userId, { reply_preferences: next });
      return true;
    },
    replyPreferenceLines(userId) { return listReplyPreferences(userId).map((p) => p.text); },

    // 旧树 memory/embedding.mjs：空文本回 null；这里给确定性的 16 维向量，相同文本同一向量
    async embedText(text) {
      const clean = String(text ?? '').trim();
      if (!clean) return null;
      const v = new Array(16).fill(0);
      for (let i = 0; i < clean.length; i++) v[i % 16] += clean.charCodeAt(i) / 65535;
      const n = Math.hypot(...v) || 1;
      return v.map((x) => x / n);
    },
    async embedQuery(text) { return impl.embedText(text); },

    // 旧树 memory/engines/state-engine.mjs：新用户的快照置信 0；renderStateContext 置信 < 0.1 回 ''
    computeState(userId) { return { user_id: userId, confidence: 0, focus: null, active_goal: null, momentum: null, computed_at: now() }; },
    renderStateContext(snapshot) {
      if (!snapshot || snapshot.confidence < 0.1) return '';
      const lines = [];
      if (snapshot.focus?.label) lines.push(`当前关注：${snapshot.focus.label}`);
      if (snapshot.active_goal?.title) lines.push(`正在推进：${snapshot.active_goal.title}${snapshot.active_goal.progress != null ? `（${snapshot.active_goal.progress}%）` : ''}`);
      return lines.length ? `## 当前状态\n${lines.join('\n')}` : '';
    },

    // 旧树 mcp/memory-reads.mjs（H 层）：范围行没有就回缺省范围
    shareForKey(userId, key) { return { ...DEFAULT_SHARE, ...((key && ports.principal?.share?.(userId, key)) || {}) }; },
    async searchMemories(userId, { query = '', limit = 8 } = {}) {
      const schema = 'gmp/v0.2#episodes';
      if (isMemoryPaused(userId)) return paused(schema);
      const items = mem.listEpisodes(userId, { limit: Infinity }).filter(visible).filter((e) => !String(query).trim() || matches(e.content_raw, query)).slice(0, limit).map(shape);
      return { schema, count: items.length, authority_order: ['user_stated', 'user_confirmed', 'imported', 'inferred'], items };
    },
    recentMemories(userId, { limit = 10 } = {}) {
      const schema = 'gmp/v0.2#episodes';
      if (isMemoryPaused(userId)) return paused(schema);
      const items = mem.listEpisodes(userId, { limit: Infinity }).filter(visible).slice(0, limit).map(shape);
      return { schema, count: items.length, items };
    },
    readProfile(userId) { const p = mem.getProfile(userId) ?? {}; return { schema: 'gmp/v0.2#identity+semantic', identity: { ...(p.identity ?? {}) }, semantic: { ...(p.semantic ?? {}) } }; },
    countShared(userId) {
      const n = { visible: 0, withheld: 0, closed: 0 };
      for (const e of mem.listEpisodes(userId, { limit: Infinity, includeExcluded: true })) n[!e.ai_excluded && isClosedOutside(e) ? 'closed' : visible(e) ? 'visible' : 'withheld'] += 1;
      return n;
    },
    visibleEpisodeIds(userId, ids) { const out = new Set(); if (isMemoryPaused(userId)) return out; const want = new Set(ids ?? []); for (const e of mem.listEpisodes(userId, { limit: Infinity })) if (want.has(e.id) && visible(e)) out.add(e.id); return out; },
    listGoalsShared(userId, { status } = {}) {
      let goals = (ports.context?.goals?.(userId) ?? []).filter((g) => g.ai_excluded !== true);
      if (status) goals = goals.filter((g) => g.status === String(status));
      const out = goals.slice(0, 50).map((g) => ({ id: g.id, title: String(g.title || ''), status: g.status, dimension: g.life_wheel_dimension, progress: g.progress || 0, due_date: g.end_date || null }));
      return { count: out.length, goals: out }; // 旧树 memory-reads listGoalsShared 的形状
    },
    // 旧树 memory/persona-fence.mjs：归集来的（sync / collector / forward）不进对外分身
    filterPublicMemories(userId, items) {
      const list = Array.isArray(items) ? items : [];
      const metas = srcOf(userId);
      return list.filter((it) => {
        if (INGESTED_CHANNELS.has(it?.origin?.channel)) return false;
        if (!it?.source_id) return true;
        const meta = metas.get(it.source_id);
        return Boolean(meta) && !INGESTED_CHANNELS.has(meta.origin?.channel);
      });
    },

    // 旧树 memory/source-store.mjs（文件轨换成内存）
    createSource(userId, fields = {}, rawBuffer = null) {
      const channel = SOURCE_CHANNELS.includes(fields.origin?.channel) ? fields.origin.channel : 'manual';
      const meta = { id: `src_${newId('s')}`, user_id: userId, type: SOURCE_TYPES.includes(fields.type) ? fields.type : 'file', platform: fields.platform ?? null,
        title: String(fields.title || '').slice(0, 160) || null, origin: { ...(fields.origin ?? {}), channel }, collection_id: fields.collection_id || null,
        purposes: { archive: fields.purposes?.archive !== false, extract: fields.purposes?.extract !== false },
        status: 'queued', progress: {}, stats: {}, created_at: now(), updated_at: now(), chunks: [] };
      srcOf(userId).set(meta.id, meta);
      if (rawBuffer && rawBuffer.length) sourceFiles.set(`${userId}/${meta.id}/raw`, Buffer.from(rawBuffer));
      emit('memory.sources_changed', { user_id: userId });
      return meta;
    },
    getSource(userId, sourceId) { return srcOf(userId).get(sourceId) ?? null; },
    listSources(userId) { return [...srcOf(userId).values()].sort((a, b) => b.created_at.localeCompare(a.created_at)); },
    updateSource(userId, sourceId, patch = {}) {
      const meta = srcOf(userId).get(sourceId);
      if (!meta) return null;
      const { progress, stats, ...rest } = patch;
      Object.assign(meta, rest);
      if (progress && typeof progress === 'object') Object.assign(meta.progress, progress);
      if (stats && typeof stats === 'object') Object.assign(meta.stats, stats);
      meta.updated_at = now();
      if ('status' in rest || progress || stats) emit('memory.sources_changed', { user_id: userId });
      return meta;
    },
    deleteSource(userId, sourceId) {
      const ok = srcOf(userId).delete(sourceId);
      for (const k of ['raw', 'text']) sourceFiles.delete(`${userId}/${sourceId}/${k}`);
      if (ok) emit('memory.sources_changed', { user_id: userId });
      return ok;
    },
    // 原件与正文（旧树是来源目录里的两份文件；没有就回 null）
    saveText(userId, sourceId, text) { sourceFiles.set(`${userId}/${sourceId}/text`, String(text || '')); },
    readText(userId, sourceId) { return sourceFiles.get(`${userId}/${sourceId}/text`) ?? null; },
    readRaw(userId, sourceId) { return sourceFiles.get(`${userId}/${sourceId}/raw`) ?? null; },
    isIngestedSource(meta) { return INGESTED_CHANNELS.has(meta?.origin?.channel); },
    // 旧树 memory/source-store.mjs isPublishedOrigin（原样）：只认我们自己抓回来的博客与明确不是受保护账号的 X 同步
    isPublishedOrigin(meta) {
      const o = meta?.origin;
      if (!o) return false;
      if (meta.platform === 'blog') return !INGESTED_CHANNELS.has(o.channel) && typeof o.final_url === 'string' && /^https?:\/\//i.test(o.final_url);
      if (o.channel === 'sync' && o.x && typeof o.x === 'object') return o.x.protected === false;
      return false;
    },
    isCodingSessionSource(meta) { return meta?.type === 'chat_export' && CODING_PLATFORMS.includes(meta?.platform); },
    readChunks(userId, sourceId) { return [...(srcOf(userId).get(sourceId)?.chunks ?? [])]; },
  };

  // 上层点名新加的操作（contract/added.mjs），按名字实现
  const pub = (c) => (c ? (({ _key, ...rest }) => rest)(c) : null);
  const capKey = (kind, payload = {}) => `${kind}|${dedupText(payload.title ?? payload.content ?? payload.text ?? '')}|${kind === 'task' ? payload.due_date || '' : ''}`;
  const assessments = new Map(); // userId -> { versions: [], draft }
  const assessOf = (userId) => { if (!assessments.has(userId)) assessments.set(userId, { versions: [], draft: null }); return assessments.get(userId); };
  const careRules = new Map(); // userId -> rule[]
  const changeListeners = new Set(); // 假实现不记改动记录：订阅收得下、不会被叫到
  const findCap = (userId, id) => capsOf(userId).find((c) => c.id === id) ?? null;
  // ── 给世界的五个只读口：原始行在内存里，形状与出口规矩用真引擎同一份（../ops/world-reads.mjs）──
  const dimAssessments = new Map(); // userId -> 最新一份八维评估
  const identities = new Map(); // userId -> 最新一版身份模型
  const needUser = (op, userId) => { if (!userId) throw new MemoryError(ERRORS.INVALID, `${op}: userId is required`); };
  // 旧树 memory-reads episodeVerdict 的假版：未确认 / 冷藏 / agent 笔记不出，世界范围里虚构的不回流，其余按范围判
  const sharedVisible = (ep, share, excluded) => {
    if (!visible(ep) || ep.authority === 'ai_stated') return false;
    if (Share.isWorldShare(share) && (ep.tags ?? []).some((t) => FAKE_CONSTS.FICTIONAL_TAGS.includes(t))) return false;
    const text = String(ep.content_raw || '');
    return Share.verdictOf(share, {
      context: Share.contextOf({ text, dims: ep.dimensions }), dims: ep.dimensions ?? [],
      sensitive: Share.sensitiveOfOwn(text, { untagged: !Share.isWorldShare(share) && !Array.isArray(ep.sensitive) }),
      excludedPerson: Share.mentionsExcluded(excluded, { ids: ep.entity_ids ?? [], text }), confirmed: Share.isConfirmedAuthority(ep.authority),
    }) !== 'hide';
  };
  // ── 「等你确认」（12-24）：快照按真引擎 buildInboxSnapshot 的字段拼一份小的，归类、写字、收和撤的规矩是同一份（../ops/waiting.mjs）──
  const candidateOf = (c) => {
    const p = c.payload ?? {};
    return { id: c.id, kind: c.kind, type: p.type ?? null, content: p.content || '', title: p.title || null, due_date: p.due_date || null, entity_id: p.entity_id || null, entity_name: p.entity_name || p.name || null,
      fact_key: p.k || null, fact_value: p.v || null, pref_quote: p.quote || null, source: c.source ?? null, category: p.category || null, person_name: p.person?.name || null, platform: p.platform || null,
      evidence: Array.isArray(c.evidence) ? c.evidence : [],
      ...(['organize_merge', 'organize_archive'].includes(c.kind) ? { organize: { keep: p.keep, drop: p.drop, drops: p.drops, episode: p.episode } } : {}) };
  };
  const inboxOf = (userId) => {
    const DAY = 86_400_000; const since = new Date(Date.now() - 7 * DAY).toISOString();
    const rows = capsOf(userId).filter((c) => c.status === 'pending' || (c.status === 'provisional' && c.inbox !== false));
    const nameOf = (id) => srcOf(userId).get(id)?.title ?? null;
    const items = rows.map((c) => ({ id: c.id, origin: Waiting.originOfCapture(c), kind: c.kind, source_id: c.source_id ?? null, importance: c.importance ?? 'normal', created_at: c.created_at,
      expires_at: new Date(Date.parse(c.created_at) + (c.source_id ? 90 : 14) * DAY).toISOString(), candidate: candidateOf(c),
      ...(c.gate?.source ? { agent: { type: c.gate.source.type || null, label: c.gate.source.label || null, host: c.gate.source.host || null } } : {}), ...(c.gate?.risk ? { gate_risk: c.gate.risk } : {}) }))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const saved = new Map();
    for (const c of capsOf(userId)) if (c.status === 'saved' && c.source_id && String(c.decided_at || '') >= since) saved.set(c.source_id, [...(saved.get(c.source_id) ?? []), c]);
    return {
      items, counts: { by_source: [...new Set(rows.map((c) => c.source_id).filter(Boolean))].map((id) => ({ source_id: id, name: nameOf(id) })) },
      auto_saved: [...saved].map(([id, list]) => ({ source_id: id, name: nameOf(id), count: list.length, latest_decided_at: list.map((c) => c.decided_at).sort().at(-1) })),
      auto_saved_review: [], auto_merged: [], nameOf, since,
    };
  };
  const waitingLang = (userId, lang) => (lang ? langOfKey(lang) : impl.langOf(userId));
  const inboxView = (userId, snapshot, lang) => Waiting.shapeInbox(snapshot, { lang, captureOf: (id) => findCap(userId, id), cardOf: (name) => added['entities.matchByName'](userId, name)?.id ?? null });
  // 假的裁决与撤销：只改候选的状态和正文，不落成记忆（真引擎走 inbox.service）。asked 是改过字的那几条收下之前的正文，撤的时候退回去
  const asked = new Map();
  const decideCaps = (userId, decisions, { batchId } = {}) => {
    const out = { confirmed: [], rejected: [], failed: [] };
    for (const d of decisions) {
      const c = findCap(userId, d.id);
      if (!c || !['pending', 'provisional'].includes(c.status)) { out.failed.push({ id: d.id, error: c ? 'already_decided' : 'not_found' }); continue; }
      const ok = d.decision === 'approve';
      if (ok && d.edits) asked.set(c.id, c.payload);
      Object.assign(c, { status: ok ? 'confirmed' : 'rejected', decided_at: now(), ...(ok && d.edits ? { payload: { ...c.payload, ...d.edits } } : {}), ...(batchId ? { decided_batch: batchId } : {}) });
      out[ok ? 'confirmed' : 'rejected'].push(c.id);
    }
    return out;
  };
  const added = {
    // 纯函数（G15 跟进）：真假同一份
    'share.worldClassesOfText': (text) => worldClassesOf({ text: String(text ?? '') }),
    'share.forOwner': (row, cards, field) => Share.shareForOwner(row, cards, field),
    'reads.events'(userId, { share, lifeOnly = false, limit, cursor = null, since = null } = {}) {
      needUser('reads.events', userId);
      if (isMemoryPaused(userId)) return pausedEvents();
      const sh = share ?? defaultShare();
      const excluded = Share.excludedPeopleOf(sh, entsOf(userId));
      const episodes = mem.listEpisodes(userId, { limit: Infinity });
      const visibleIds = new Set(episodes.filter((ep) => sharedVisible(ep, sh, excluded)).map((ep) => ep.id));
      const inferred = inferredTimesOf(userId, { withAnchor: true });
      const birthInBasics = Boolean(mem.getProfile(userId)?.core_identity?.basics?.birth?.value);
      return shapeEvents({ episodes, visibleIds, entities: entsOf(userId), share: sh, lifeOnly, limit, cursor, since, inferred, birthInBasics });
    },
    // G10：判好的证据（真引擎由入库之后那一趟判，假实现由 __seed.reasons 种）；过闸与出形状同一份
    'reads.reasons'(userId, { share, sensitiveDims = [], now = null, lang = null } = {}) {
      needUser('reads.reasons', userId);
      if (isMemoryPaused(userId)) return pausedReasons();
      const sh = share ?? defaultShare();
      const excluded = Share.excludedPeopleOf(sh, entsOf(userId));
      const episodes = mem.listEpisodes(userId, { limit: Infinity });
      const visibleIds = new Set(episodes.filter((ep) => sharedVisible(ep, sh, excluded)).map((ep) => ep.id));
      const open = { ...sh, sensitive: 'full' };
      const gedoSideIds = new Set(episodes.filter((ep) => sharedVisible(ep, open, excluded)).map((ep) => ep.id));
      return shapeReasons({ episodes, visibleIds, gedoSideIds, entities: entsOf(userId), share: sh, sensitiveDims, now: now ?? new Date(), lang: ['zh', 'en', 'ja'].includes(lang) ? lang : 'en' });
    },
    'reads.conflicts'(userId, { share } = {}) {
      needUser('reads.conflicts', userId);
      if (isMemoryPaused(userId)) return pausedConflicts();
      const sh = share ?? defaultShare();
      const excluded = Share.excludedPeopleOf(sh, entsOf(userId));
      const episodes = mem.listEpisodes(userId, { limit: Infinity }).filter((ep) => ep?.life_event?.kind);
      const visibleIds = new Set(episodes.filter((ep) => sharedVisible(ep, sh, excluded)).map((ep) => ep.id));
      return shapeConflicts({ episodes, visibleIds, entities: entsOf(userId), share: sh, dismissed: mem.getProfile(userId)?.semantic_memory?.life?.dismissed_conflicts ?? [] });
    },
    'reads.entities'(userId, { share, types = null } = {}) {
      needUser('reads.entities', userId);
      const periods = (mem.getProfile(userId)?.semantic_memory?.life?.periods ?? []).map((x) => ({ ...x, status: 'confirmed' }));
      return shapeEntities({ entities: entsOf(userId), share: share ?? defaultShare(), types, periods });
    },
    'dimensions.confirmLevel'(userId, dimension, { confirmed = true, at = null } = {}) {
      needUser('dimensions.confirmLevel', userId);
      const next = confirmDimensionLevel(dimAssessments.get(userId) ?? null, dimension, { confirmed, at: at ?? new Date().toISOString() });
      dimAssessments.set(userId, next);
      const v = next.dimensions[dimension];
      return { dimension, level: v.level, confirmed: Boolean(v.owner_confirmed), confirmed_at: v.owner_confirmed?.at ?? null };
    },
    'reads.dimensions'(userId, { share, sensitiveDims = [] } = {}) { needUser('reads.dimensions', userId); return shapeDimensions({ assessment: dimAssessments.get(userId) ?? null, share: share ?? defaultShare(), sensitiveDims }); },
    'reads.visitorProfile'(userId) {
      needUser('reads.visitorProfile', userId);
      const closed = closedOf(mem.listEpisodes(userId, { limit: Infinity, includeExcluded: true, includeSuperseded: true }));
      return withoutClosedForVisitors(mem.getProfile(userId), closed, judgeOf(closed, { classify: classifyDimensions, open: () => mem.listEpisodes(userId, { limit: Infinity }).filter(visible) }));
    },
    'reads.identityModel'(userId) { needUser('reads.identityModel', userId); return shapeIdentityModel({ identity: identities.get(userId) ?? null }); },
    'reads.basics'(userId, { share } = {}) {
      needUser('reads.basics', userId);
      const p = mem.getProfile(userId) ?? {};
      return shapeBasics({ basics: p.core_identity?.basics ?? null, periods: (p.semantic_memory?.life?.periods ?? []).map((x) => ({ ...x, status: 'confirmed' })), entities: entsOf(userId), share: share ?? defaultShare() });
    },
    // ── PR #135（分身页）带来的两个：自传分章规则（旧 autobiography-engine chapterKeyFor，原样）与改动记录的订阅 ──
    'autobiography.chapterKeyFor'(year) { if (year == null) return 'era'; return String(Math.floor(year / 5) * 5); },
    'history.onChangeRecorded'(fn) { if (typeof fn !== 'function') return () => {}; changeListeners.add(fn); return () => changeListeners.delete(fn); },
    // ── 第一个参数是 store 的三个（契约写法与照旧传 null / store 的写法都收，见 ../ops/shims.mjs）──
    'entities.detectMentions'(...a) {
      const [userId, text, { limit = 3 } = {}] = typeof a[0] === 'string' ? a : a.slice(1);
      const hay = norm(text); if (!hay.trim()) return [];
      const hits = [];
      for (const e of entsOf(userId)) {
        if (e.ai_excluded) continue;
        const names = [e.name, ...(e.aliases ?? [])].map(norm).filter((n) => n.length >= 2);
        if (names.some((n) => hay.includes(n))) hits.push(e);
        if (hits.length >= limit) break;
      }
      return hits;
    },
    'entities.getFillGaps': () => [],
    'tier.coldBudgetFor'(...a) {
      const [userId, { perDay } = {}] = typeof a[0] === 'string' ? a : a.slice(1);
      const used = perDay > 0 ? capsOf(userId).filter((c) => c.status === 'provisional' && c.tier === 'cold').length : 0;
      return { perDay: Math.max(0, Number(perDay) || 0), used };
    },
    // ── 候选 ──
    'inbox.list'(userId, { status = null, kind = null, source = null, sourceId = null, limit = 50 } = {}) {
      return capsOf(userId).filter((c) => (!status || c.status === status) && (!kind || c.kind === kind) && (!source || c.source === source) && (!sourceId || c.source_id === sourceId))
        .slice().sort((x, y) => String(y.created_at).localeCompare(String(x.created_at))).slice(0, limit).map(pub);
    },
    'inbox.get': (userId, id) => pub(findCap(userId, id)),
    'capture.get': (userId, id) => pub(findCap(userId, id)),
    'inbox.findDuplicate'(userId, { kind = 'memory', payload = {} } = {}) {
      const key = capKey(kind, payload);
      return pub(capsOf(userId).find((c) => ['pending', 'saved', 'confirmed'].includes(c.status) && c._key === key) ?? null);
    },
    'inbox.create'(userId, row = {}) { const { id } = added['inbox.propose'](userId, row); return pub(findCap(userId, id)); },
    'inbox.touch'(userId, id) { const c = findCap(userId, id); if (!c) return null; c.seen_count = (Number(c.seen_count) || 0) + 1; c.last_seen_at = now(); return pub(c); },
    // G13 的假版：值不归一（真引擎按 mergeBasics 归一，这里收已经归一好的值），其余（already / 同条复用 / 回执）同真引擎
    // 引导补齐（src/memory/ask-bank.mjs 同一份挑法）：假实现不记问答账（没有跳过过的题），熟悉度按画像现算
    'asks.next'(userId, { where = 'empty', lang = null, exclude = [] } = {}) {
      needUser('asks.next', userId);
      if (where === 'empty' && !askV2On()) return null;
      if (isMemoryPaused(userId)) return null;
      const profile = mem.getProfile(userId) ?? {};
      const percent = STATIC_OPS['slots.getFillStatus'](profile, {})?.percent ?? 0;
      return pickAsk({ profile, ledger: null, percent, where: where === 'card' ? 'card' : 'empty', lang: langOfKey(lang || settings(userId)?.language), exclude: Array.isArray(exclude) ? exclude : [] });
    },
    // 假实现不推测（推测要读碎片、图鉴，在真引擎的 guess-rules.mjs）：开着也是 0，三种关的口径同真引擎
    'asks.openGuessCount'(userId) {
      needUser('asks.openGuessCount', userId);
      return 0;
    },
    'asks.quietReason': (text) => quietReason(text),
    // 「等你确认」：假实现不推测（同 asks.openGuessCount），也没有画像变更、复盘和夜里合掉的
    'waiting.list'(userId, { lang = null, now: at = null } = {}) {
      needUser('waiting.list', userId);
      const L = waitingLang(userId, lang);
      const when = at ? new Date(at) : new Date();
      const snapshot = inboxOf(userId);
      const { batches, ...inbox } = inboxView(userId, snapshot, L);
      const tz = settings(userId)?.timezone || 'UTC';
      const checks = Waiting.shapeChecks(mem.listEpisodes(userId, { limit: Infinity, includeSuperseded: true, lifeOnly: true }), {
        dismissed: mem.getProfile(userId)?.semantic_memory?.life?.dismissed_conflicts ?? [],
        today: new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(when), at: when.toISOString(),
      });
      return { ...inbox, batches: batches.map(Waiting.batchSummary), ...checks, guesses: [], kept: Waiting.shapeKept(snapshot, Waiting.acceptedBatches(capsOf(userId), { since: snapshot.since, nameOf: snapshot.nameOf })) };
    },
    'waiting.batch'(userId, key, { lang = null } = {}) {
      needUser('waiting.batch', userId);
      const b = inboxView(userId, inboxOf(userId), waitingLang(userId, lang)).batches.find((x) => x.head.key === key);
      return b ? Waiting.batchDetail(b) : null;
    },
    async 'waiting.decide'(userId, { batch, accept = [], drop = [], edits = {}, batch_id = null } = {}) {
      needUser('waiting.decide', userId);
      const items = inboxOf(userId).items.filter((it) => Waiting.batchKeyOf(it) === batch);
      if (!items.length) return null;
      return Waiting.decideInBatch({
        items, accept, drop, edits, batchId: Waiting.BATCH_ID.test(String(batch_id || '')) ? batch_id : Waiting.newBatchId(), canUndo: Waiting.batchUndoable(items[0].origin),
        known: (id) => !!findCap(userId, id), run: async (decisions, opts) => decideCaps(userId, decisions, opts),
      });
    },
    async 'waiting.undo'(userId, { kind, key, ids, max } = {}) {
      needUser('waiting.undo', userId);
      const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const late = (c) => Date.parse(c.created_at) + (c.source_id ? 90 : 14) * 86_400_000 <= Date.now();
      const back = (list) => {
        const kept = list.filter((c) => !late(c)).map((c) => c.id);
        for (const c of list) Object.assign(c, late(c) ? { ...(c.status === 'confirmed' ? { status: 'undone', decided_at: now() } : {}) } : { status: 'pending', decided_at: null, payload: asked.get(c.id) ?? c.payload }, { decided_batch: null });
        return { undone: list.map((c) => c.id), restored: kept, failed: [] };
      };
      const putBack = (rows) => Waiting.undoEach(rows, async (some) => back(some.map((id) => findCap(userId, id))), { max });
      if (Array.isArray(ids)) return putBack(ids.map((id) => findCap(userId, id)).filter(Boolean));
      if (key && Waiting.PUT_BACK.includes(kind)) return putBack(Waiting.ofBatch(capsOf(userId), { kind, key, since }));
      if (!key || !Object.hasOwn(Waiting.UNDO_BY, String(kind))) throw new MemoryError(ERRORS.INVALID, 'waiting.undo: ids, or kind and key, are required');
      return Waiting.undoAll(async (limit) => {
        const list = capsOf(userId).filter((c) => c.status === 'saved' && (kind === 'auto_saved' ? c.source_id === key && String(c.decided_at || '') >= since : c.turn_id === key)).slice(0, limit);
        for (const c of list) Object.assign(c, { status: 'undone', decided_at: now() });
        return { undone: list.map((c) => c.id), failed: [] };
      }, { max });
    },
    'waiting.handled'(userId, { lang = null, limit = 50 } = {}) {
      needUser('waiting.handled', userId);
      return Waiting.shapeHandled(capsOf(userId), { since: new Date(Date.now() - 7 * 86_400_000).toISOString(), candidateOf, nameOf: (id) => srcOf(userId).get(id)?.title ?? null, lang: waitingLang(userId, lang), limit });
    },
    'time.inferredTimes'(userId, { lang = null } = {}) {
      needUser('time.inferredTimes', userId);
      return inferredTimesOf(userId, { lang });
    },
    'basics.propose'(userId, { field, value, origin = 'world', ref = null } = {}) {
      needUser('basics.propose', userId);
      if (!field || value == null) throw new MemoryError(ERRORS.INVALID, 'basics.propose: field and value are required');
      const key = valueKey(value);
      const cur = mem.getProfile(userId)?.core_identity?.basics?.[field];
      if (cur != null && valueKey(cur) === key) return { status: 'already', receipt_id: null };
      const dup = capsOf(userId).find((c) => c.kind === 'basics_suggest' && c.status === 'pending' && c.payload?.field === field && valueKey(c.payload?.value) === key);
      if (dup) return { status: 'pending', receipt_id: dup.id };
      const { id } = added['inbox.propose'](userId, basicsCandidate({ field, value, origin, ref, lang: 'zh' }));
      return { status: 'pending', receipt_id: id };
    },
    // 时期提议的假版：值不归一（真引擎按 normalizePeriodInput 归一），已有的时期这里没有表，只做「同一条提议已在等你」
    'periods.propose'(userId, { kind, label, start, end = null, place = null, employment_form = null, origin = 'world', ref = null } = {}) {
      needUser('periods.propose', userId);
      if (!PROPOSAL_PERIOD_KINDS.includes(kind) || !String(label ?? '').trim() || !start) throw new MemoryError(ERRORS.INVALID, 'periods.propose: kind, label and start are required');
      const period = { kind, label: String(label).trim().slice(0, 60), start: typeof start === 'object' ? start : { value: String(start), precision: String(start).length > 4 ? 'month' : 'year' },
        end: end ? (typeof end === 'object' ? end : { value: String(end), precision: String(end).length > 4 ? 'month' : 'year' }) : null, ...(place ? { place } : {}), ...(employment_form ? { employment_form } : {}) };
      const dup = capsOf(userId).find((c) => c.kind === 'period_suggest' && c.status === 'pending' && samePeriod(c.payload?.period, period) && (c.payload?.period?.employment_form ?? null) === (period.employment_form ?? null));
      if (dup) return { status: 'pending', receipt_id: dup.id };
      const { id } = added['inbox.propose'](userId, periodCandidate({ period, origin, ref, lang: 'zh' }));
      return { status: 'pending', receipt_id: id };
    },
    // 决定（§3.7）：同真引擎（ops/added.mjs），存在画像的 semantic_memory.life.decisions
    'decisions.propose'(userId, { origin = 'world', ref = null, ...input } = {}) {
      needUser('decisions.propose', userId);
      let decision;
      try { decision = decisionFromProposal(input); } catch (e) { throw new MemoryError(ERRORS.INVALID, `decisions.propose: ${e.message}`); }
      const hit = (mem.getProfile(userId)?.semantic_memory?.life?.decisions ?? []).find((d) => sameDecision(d, decision));
      if (hit) return { status: 'already', receipt_id: null, decision_id: hit.id };
      const dup = capsOf(userId).find((c) => c.kind === 'decision_suggest' && c.status === 'pending' && sameDecision(c.payload?.decision, decision));
      if (dup) return { status: 'pending', receipt_id: dup.id };
      const { id } = added['inbox.propose'](userId, decisionCandidate({ decision, origin, ref, lang: 'zh' }));
      return { status: 'pending', receipt_id: id };
    },
    'decisions.add'(userId, { from_finding = null, ...input } = {}) {
      needUser('decisions.add', userId);
      const chosen = String(input.chosen ?? '').trim();
      if (!chosen) throw new MemoryError(ERRORS.INVALID, 'decisions.add: chosen_required');
      return structuredClone(addDecisionRow(userId, { ...input, chosen, source: 'user', ...(from_finding ? { from_finding } : {}) }));
    },
    'decisions.get'(userId, id) { return structuredClone(mem.getProfile(userId).semantic_memory.life?.decisions?.find((d) => d.id === id) ?? null); },
    'decisions.remove'(userId, id) {
      const life = mem.getProfile(userId)?.semantic_memory?.life;
      const i = (life?.decisions ?? []).findIndex((d) => d.id === id);
      if (i < 0) return false;
      life.decisions.splice(i, 1);
      return true;
    },
    'reads.decisions'(userId, { share } = {}) {
      needUser('reads.decisions', userId);
      if (isMemoryPaused(userId)) return pausedDecisions();
      const sh = share ?? defaultShare();
      const decisions = mem.getProfile(userId)?.semantic_memory?.life?.decisions ?? [];
      const excluded = Share.excludedPeopleOf(sh, entsOf(userId));
      const visibleIds = new Set(mem.listEpisodes(userId, { limit: Infinity }).filter((ep) => sharedVisible(ep, sh, excluded)).map((ep) => ep.id));
      const periodIds = new Set((mem.getProfile(userId)?.semantic_memory?.life?.periods ?? []).map((x) => x.id));
      return shapeDecisions({ decisions, entities: entsOf(userId), share: sh, visibleIds, periodIds });
    },
    'entities.propose'(userId, { name, entity_type = 'person', relation = null, origin = 'world', ref = null } = {}) {
      needUser('entities.propose', userId);
      const n = String(name ?? '').trim().slice(0, 60);
      if (!n) throw new MemoryError(ERRORS.INVALID, 'entities.propose: name is required');
      const type = PROPOSAL_ENTITY_TYPES.includes(entity_type) ? entity_type : 'person';
      const hit = entsOf(userId).find((e) => norm(e.name) === norm(n) && (e.entity_type ?? e.type) === type);
      if (hit) return { status: 'already', receipt_id: null, entity_id: hit.id };
      const dup = capsOf(userId).find((c) => c.kind === 'entity_suggest' && c.status === 'pending' && norm(c.payload?.name) === norm(n));
      if (dup) return { status: 'pending', receipt_id: dup.id };
      const { id } = added['inbox.propose'](userId, entityCandidate({ name: n, entity_type: type, relation, origin, ref, lang: 'zh' }));
      return { status: 'pending', receipt_id: id };
    },
    // 更正一条情节（§4.5）：地点不按城表归一（真引擎按记忆认城的那一套），给了城名或街区就照收；其余（already / 同条复用 / invalid）同真引擎
    'events.proposeCorrection'(userId, { id, event_time = null, place = null, origin = 'world', ref = null } = {}) {
      needUser('events.proposeCorrection', userId);
      const bad = (m) => new MemoryError(ERRORS.INVALID, `events.proposeCorrection: ${m}`);
      const epId = typeof id === 'string' ? id.trim() : '';
      if (!epId || (!event_time && !place)) throw bad('id and event_time or place are required');
      let year = null;
      if (event_time) { try { year = correctionYear(event_time); } catch (e) { throw bad(e.message); } }
      const name = place ? String(place.district || place.city || '').trim() : '';
      if (place && !name) throw bad('place not recognized');
      const normPlace = place ? { name, city: place.city ? String(place.city).trim() : null, country: /^[A-Z]{2}$/.test(String(place.country ?? '')) ? place.country : null, entity_id: null } : null;
      const ep = mem.listEpisodes(userId, { limit: Infinity }).find((e) => e.id === epId);
      if (!ep) throw bad('episode not found');
      const change = correctionChange(ep, { year, place: normPlace });
      if (!Object.keys(change).length) return { status: 'already', receipt_id: null };
      const key = correctionKey(epId, change);
      const dup = capsOf(userId).find((c) => c.kind === 'event_correction_suggest' && c.status === 'pending' && correctionKey(c.payload?.episode_id, c.payload) === key);
      if (dup) return { status: 'pending', receipt_id: dup.id };
      const { id: rid } = added['inbox.propose'](userId, correctionCandidate({ episodeId: epId, change, prev: { event_time: ep.event_time ?? null, place: episodePlace(ep) }, excerpt: correctionExcerpt(ep.content_raw), origin, ref, lang: 'zh' }));
      return { status: 'pending', receipt_id: rid };
    },
    'inbox.receipt'(userId, receiptId) { if (!userId || !receiptId) return null; return receiptOf(pub(findCap(userId, String(receiptId)))); },
    'inbox.withdraw'(userId, id, { reason = 'withdrawn_by_sender', at = null } = {}) {
      const c = findCap(userId, id); if (!c) return false;
      Object.assign(c, { status: 'rejected', rejected_reason: String(reason || 'withdrawn_by_sender'), decided_at: at || now() });
      return true;
    },
    async 'inbox.decide'(userId, decisions = []) { needUser('inbox.decide', userId); return decideCaps(userId, decisions); },
    // ── 人物卡 ──
    'entities.matchByName'(userId, name, { type = null } = {}) {
      const t = norm(name); if (!t) return null;
      const pool = entsOf(userId).filter((e) => !type || (e.entity_type ?? e.type) === type);
      return pool.find((e) => norm(e.name) === t) ?? pool.find((e) => (e.aliases ?? []).some((a) => norm(a) === t)) ?? pool.find((e) => norm(e.name).includes(t) || t.includes(norm(e.name))) ?? null;
    },
    'entities.upsert'(userId, patch = {}) {
      const e = patch.id ? entsOf(userId).find((x) => x.id === patch.id) : null;
      if (e) { Object.assign(e, patch, { updated_at: now() }); return e; }
      const type = patch.entity_type ?? patch.type ?? 'other';
      const row = { aliases: [], facts: [], ...patch, id: newId('ent'), user_id: userId, entity_type: type, type, created_at: now(), updated_at: now() };
      entsOf(userId).push(row);
      return row;
    },
    'entities.upsertFact'(userId, id, { k, v } = {}) {
      const e = entsOf(userId).find((x) => x.id === id); const key = String(k || '').trim();
      if (!e || !key) return null;
      e.facts = Array.isArray(e.facts) ? e.facts : [];
      const i = e.facts.findIndex((f) => f.k === key); const prev = i >= 0 ? e.facts[i].v : null; const val = v == null ? '' : String(v).trim();
      if (!val) { if (i >= 0) e.facts.splice(i, 1); } else if (i >= 0) e.facts[i] = { k: key, v: val }; else e.facts.push({ k: key, v: val });
      return { entity: e, prev };
    },
    // kept 认了但没有那几位：替身不留名字
    'entities.list': (userId, { type = null } = {}) => entsOf(userId).filter((e) => !type || (e.entity_type ?? e.type) === type),
    'entities.seedFromPcp'(userId, entries = []) {
      if (!Array.isArray(entries) || !entries.length) return 0;
      // 真的只种一次：已有 source 'pcp' 的卡就不再种；名字与别名都算、不分类型（与 store.slice 同口径，11-22）
      if (entsOf(userId).some((e) => e.source === 'pcp')) return 0;
      const have = new Set(entsOf(userId).flatMap((e) => [e.name, ...(Array.isArray(e.aliases) ? e.aliases : [])]).map((n) => String(n || '').toLowerCase().trim()));
      let added = 0;
      for (const entry of entries) {
        const name = String(entry?.name || '').trim();
        if (!name || have.has(name.toLowerCase())) continue;
        entsOf(userId).push({ id: newId('ent'), user_id: userId, entity_type: 'person', type: 'person', name, aliases: [], facts: [], relation: entry.role || '', role: entry.role || '', trust: entry.trust || 'med', source: 'pcp', invite_token: null, interaction_count: 0, last_interaction: entry.last_interaction || null, created_at: now(), updated_at: now() });
        have.add(name.toLowerCase()); added += 1;
      }
      return added;
    },
    'entities.delete'(userId, id) {
      const list = entsOf(userId); const i = list.findIndex((e) => e.id === id);
      if (i >= 0) list.splice(i, 1);
      if (id) emit('memory.entity_deleted', { user_id: userId, entity_id: id });
      return i >= 0;
    },
    'entities.generateInviteToken'(userId, id) {
      const e = entsOf(userId).find((x) => x.id === id);
      if (!e || (e.entity_type ?? e.type) !== 'person') return null;
      e.invite_token = newId('inv'); e.updated_at = now();
      return { ...e }; // 与真引擎一样回一份拷贝
    },
    'entities.personCard'(ownerId, cardId) { const e = entsOf(ownerId).find((x) => x.id === cardId); return e && (e.entity_type ?? e.type) === 'person' ? e : null; },
    'entities.byInviteToken'(token) {
      if (!token) return null;
      for (const list of entities.values()) { const e = list.find((x) => (x.entity_type ?? x.type) === 'person' && x.invite_token === token); if (e) return e; }
      return null;
    },
    'entities.matchPersonByName'(ownerId, name) { const e = added['entities.matchByName'](ownerId, name, { type: 'person' }); return e ? { id: e.id } : null; },
    'entities.appendFact'(ownerId, cardId, { k, v } = {}) {
      const e = entsOf(ownerId).find((x) => x.id === cardId);
      if (!e || (e.entity_type ?? e.type) !== 'person' || !String(k ?? '').trim() || !String(v ?? '').trim()) return null;
      e.facts = Array.isArray(e.facts) ? e.facts : [];
      if (e.facts.length < 30) e.facts.push({ k: String(k).trim(), v: String(v).trim() });
      return { id: e.id };
    },
    'entities.takeBackFact'(ownerId, cardId, fact) {
      const e = entsOf(ownerId).find((x) => x.id === cardId);
      const { facts, left } = withoutFact(e?.facts, fact);
      if (left) return left;
      e.facts = facts;
      return 'restored';
    },
    'capture.takeBack'(userId, itemId) {
      const was = written.get(itemId);
      const ep = was?.item.user_id === userId ? mem.listEpisodes(userId, { limit: Infinity, includeExcluded: true, includeSuperseded: true }).find((x) => x.id === was.episodeId) : null;
      if (!ep) return 'gone';
      if (episodeTouched(ep, was.item)) return 'changed';
      mem.removeEpisode(userId, ep.id);
      emit('memory.ai_scope_narrowed', { user_id: userId, reason: 'memory_deleted' });
      return 'restored';
    },
    'entities.touch'(userId, id, ts = now()) { const e = entsOf(userId).find((x) => x.id === id); if (!e) return null; e.last_interaction = ts; e.interaction_count = (e.interaction_count || 0) + 1; return e; },
    // ── 条目、状态、八维（假实现不存旧条目与 ECS，回空）──
    'items.list': () => [],
    'ecs.history': () => [],
    'dimensions.history': () => [],
    // ── 情节、画像、工作记忆、身份、测评 ──
    'episodes.count': (userId, opts = {}) => mem.countEpisodes(userId, opts),
    'episodes.list': (userId, opts = {}) => mem.listEpisodes(userId, opts),
    'episodes.sameDay': (userId, episodeId) => sameDayOf(mem.listEpisodes(userId, { limit: Infinity, includeExcluded: true, includeSuperseded: true }), episodeId, { timezone: accountTimezone(settings(userId)) }),
    'pointed.read': createPointed({
      // 关没关：真引擎问 src/memory/source-store.mjs 的 closedToAi，这里照着写一份
      sources: { ...impl, closedToAi: (meta) => (impl.isCodingSessionSource(meta) ? 'coding' : STATIC_OPS['privacy.mayProcessWithAI'](meta) ? null : meta.privacy_level === 'sensitive' ? 'sensitive' : 'off') },
      // 假实现没有笔记的账：要一条归纳出来的，种的时候带 origin_mindmap_id
      notes: { getNote: (userId, id) => notes.get(`${userId}/${id}`) ?? null, noteExpired: (n) => Boolean(n.valid_until) && Date.parse(n.valid_until) < Date.now(), listEvents: () => [] },
      // 真引擎按意思和字面打分；这里按空行切，有他话里任意两个连着的字就算对上
      searchOne: async (userId, sourceId, { q, limit }) => impl.readText(userId, sourceId).split(/\n{2,}/).map((text, i) => ({ i, text }))
        .filter((c) => [...q].some((_, i) => i + 2 <= q.length && c.text.includes(q.slice(i, i + 2)))).slice(0, limit),
      listEpisodes: (userId) => mem.listEpisodes(userId, { limit: Infinity, includeExcluded: true, includeSuperseded: true }),
      timezoneOf: (userId) => accountTimezone(settings(userId)),
    }),
    'profile.get': (userId) => mem.getProfile(userId),
    'profile.update': (userId, patch = {}) => mem.updateProfile(userId, patch),
    'reads.working': (userId) => mem.getWorkingMemory(userId),
    'identity.latest': () => null,
    'assessment.latest': (userId) => assessOf(userId).versions[0] ?? null,
    'assessment.versions': (userId, { limit = 50 } = {}) => assessOf(userId).versions.slice(0, limit),
    'assessment.draft': (userId) => assessOf(userId).draft,
    'assessment.saveDraft': (userId, draft) => { assessOf(userId).draft = draft ?? null; return assessOf(userId).draft; },
    'assessment.appendVersion': (userId, version) => { assessOf(userId).versions.unshift(version); return version; },
    'assessment.clearDraft': (userId) => { assessOf(userId).draft = null; },
    'procedures.recordCareDismiss'(userId, careType) {
      if (!careRules.has(userId)) careRules.set(userId, []);
      const list = careRules.get(userId);
      const hit = list.find((r) => r.rule_type === 'suppress_care' && r.context?.care_type === careType);
      if (hit) { hit.evidence_count = (hit.evidence_count ?? 1) + 1; hit.active = hit.evidence_count < 3; return { ...hit }; }
      const row = { id: newId('pr'), userId, rule_type: 'suppress_care', description: `用户多次拒绝 ${careType} 类关怀`, context: { care_type: careType }, evidence_count: 1, active: true, created_at: now() };
      list.push(row);
      return { ...row };
    },
    // ── 外部会话与来源 ──
    'sessions.listExternal': (userId, { sourceKey = null } = {}) => (ports.conversations?.list?.(userId) ?? []).filter((x) => !sourceKey || x.source_key === sourceKey),
    'sources.purge'(userId, sourceId) {
      if (!srcOf(userId).has(sourceId)) return false;
      const keep = capsOf(userId).filter((c) => !(c.source_id === sourceId && c.status === 'pending'));
      captures.set(userId, keep);
      impl.deleteSource(userId, sourceId);
      return true;
    },
    // 旧 store.createCapture：同 kind 同内容的待确认候选已在就返回那一条
    'inbox.propose'(userId, { kind = 'memory', payload = {}, source = 'auto_extract', status = 'pending', ...rest } = {}) {
      if (!userId) throw new MemoryError(ERRORS.INVALID, 'inbox.propose: userId is required');
      const key = `${kind}|${dedupText(payload.title ?? payload.content ?? payload.text ?? '')}|${kind === 'task' ? payload.due_date || '' : ''}`;
      const hit = capsOf(userId).find((c) => c.status === 'pending' && c._key === key);
      if (hit) return { id: hit.id };
      const c = { id: newId('cap'), user_id: userId, kind, status, payload: { ...payload }, source, created_at: now(), ...rest, _key: key };
      capsOf(userId).push(c);
      return { id: c.id };
    },
    // 旧 store.countCaptures
    'inbox.count'(userId, { status = null, source = null, sinceMs = null, kind = null, tier = null } = {}) {
      return capsOf(userId).filter((x) => (!status || x.status === status) && (!source || x.source === source) && (!kind || x.kind === kind)
        && (!tier || x.tier === tier) && (sinceMs == null || Date.parse(x.created_at) >= sinceMs)).length;
    },
    // 旧 intake duplicateOf 后半：待确认的待办候选里同一件（这里只比规整后的标题，真引擎还认近似重复）
    'inbox.findPendingTask'(userId, title) {
      const t = dedupText(title);
      if (!t) return null;
      return capsOf(userId).find((c) => c.status === 'pending' && c.kind === 'task' && dedupText(c.payload?.title) === t)?.id ?? null;
    },
    // 旧 store.supersedeCapturesByRecord：假实现只认规整后包含（真引擎还认近似重复 ≥ 0.66）
    'inbox.supersedeByRecord'(userId, { turnId, recordTitle, recordId, mode = 'reject' } = {}) {
      const turn = String(turnId || '').trim(); const needle = dedupText(recordTitle);
      if (!turn || String(recordTitle || '').trim().length < 2) return 0;
      let n = 0;
      for (const c of capsOf(userId)) {
        if (c.turn_id !== turn || c.kind !== 'memory') continue;
        if (mode === 'link' ? !['pending', 'provisional', 'saved'].includes(c.status) : c.status !== 'pending') continue;
        const text = dedupText(c.payload?.content ?? c.payload?.title ?? '');
        if (!text || !(text.includes(needle) || needle.includes(text))) continue;
        if (mode === 'link') c.record_id = recordId || null;
        else Object.assign(c, { status: 'rejected', rejected_reason: 'record_saved', record_id: recordId || null, decided_at: now() });
        n++;
      }
      return n;
    },
    // 旧 store.getEntity 的窄口：只交 id / 名字 / 类型
    'entities.get'(userId, ref) {
      if (!userId || !ref) return null;
      const e = entsOf(userId).find((x) => x.id === String(ref));
      return e ? { id: e.id, name: e.name ?? '', entity_type: e.entity_type ?? e.type ?? 'other' } : null;
    },
    // 旧 intake peopleMentioned：名字或别名（≥ 2 字）出现就算，含 ai_excluded，最多 20 个
    // 健康页的格子：假实现没有向量后端
    'health': () => ({ memory_store: 'fake' }),
    'entities.mentionedPeople'(userId, text) {
      const t = norm(text);
      if (!t) return [];
      const out = [];
      for (const e of entsOf(userId).filter((x) => x.type === 'person')) {
        const names = [e.name, ...(Array.isArray(e.aliases) ? e.aliases : [])].map(norm).filter((n) => n.length >= 2);
        if (names.some((n) => t.includes(n))) out.push(e.id);
      }
      return out.slice(0, 20);
    },
  };

  const api = {};
  for (const [name, op] of Object.entries(OPERATIONS)) {
    if (added[name]) { api[name] = added[name]; continue; }
    if (STATIC_OPS[name] !== undefined) api[name] = STATIC_OPS[name];
    else if (FAKE_LEGACY.includes(op.legacy)) api[name] = impl[op.legacy];
    else if (FAKE_CONSTS[op.legacy] !== undefined) api[name] = FAKE_CONSTS[op.legacy];
    else if (op.kind === 'function' || op.kind === 'class') api[name] = () => { throw new MemoryError(ERRORS.NOT_IN_FAKE, `@gedo/memory fake: ${name} (${op.legacy}) is not in the fake yet — add it to contract/fake.mjs with a case in test/contract-suite.mjs`); };
  }
  // 一条决定落进档案（decisions.add 与种子入口共用；真引擎那边是 memory-file.service saveDecision）
  function addDecisionRow(userId, input) {
    const life = (mem.getProfile(userId).semantic_memory.life ??= {});
    const row = { id: newId('dec'), question: '', alternatives: [], decided_at: null, dimensions: [], leads_to: [], episode_ids: [], source: 'user', ...input,
      decided_at: typeof input.decided_at === 'string' ? { value: input.decided_at, precision: { 4: 'year', 7: 'month' }[input.decided_at.length] ?? 'day' } : (input.decided_at ?? null) };
    (life.decisions ??= []).push(row);
    return row;
  }
  // 测试用的种子入口（不是契约的一部分，不可枚举）：上层模块的测试要先有人物卡才能测接收门
  Object.defineProperty(api, '__seed', { enumerable: false, value: Object.freeze({
    entity(userId, e) { const row = { id: e.id ?? newId('ent'), user_id: userId, type: 'person', aliases: [], ...e }; entsOf(userId).push(row); return row; },
    inviteToken(userId, id) { const e = entsOf(userId).find((x) => x.id === id); if (!e) return null; e.invite_token = newId('inv'); return e.invite_token; },
    // 给世界的读口的用例要的原始行（真引擎那边用引擎自己的写入函数种，见 test/contract.real.test.mjs）
    episode(userId, { type = 'key_event', contentRaw = '', tags = [], dimensions = [], entityIds = [], lifeEvent = null, eventTime = null, authority = null, status, tier, aiExcluded = false, createdAt, annotations = null } = {}) {
      return mem.addEpisode(userId, { type, content_raw: contentRaw, tags, dimensions, entity_ids: entityIds, life_event: lifeEvent, event_time: eventTime, nature: annotations?.nature ?? null, authority, status, tier, ai_excluded: aiExcluded, created_at: createdAt, ...(annotations?.subject ? { subject: annotations.subject } : {}), ...(annotations?.place ? { place: annotations.place } : {}), ...(['single', 'batch'].includes(annotations?.confirmed_via) ? { confirmed_via: annotations.confirmed_via } : {}) });
    },
    note(userId, n = {}) { const row = { id: newId('kn'), type: 'fact', title: '', body: '', valid_until: null, status: 'active', ...n }; notes.set(`${userId}/${row.id}`, row); return row; },
    dimensionAssessment(userId, assessment) { dimAssessments.set(userId, assessment); return assessment; },
    decision: addDecisionRow,
    // 计划闭合（11-26；真引擎那边是 memory-file.service setEpisodeFlag 的 plan_outcome）：只记做没做
    planOutcome(userId, id, outcome) { return mem.setEpisodeFlag(userId, id, { plan_outcome: outcome }); },
    // 改过正文：旧的那版退下、指到新的那版（真引擎那边是 supersede.mjs applySupersede）
    superseded(userId, id, byId) { return mem.setEpisodeFlag(userId, id, { status: 'superseded', superseded_by: byId }); },
    // 判好的证据（G10；真引擎那边是 memory-file.service setEpisodeReasons）：rows [{ id, reasons, reasons_at }]
    reasons(userId, rows = []) {
      let n = 0;
      for (const r of rows) {
        const ep = mem.listEpisodes(userId, { limit: Infinity, includeExcluded: true }).find((e) => e.id === r.id);
        if (!ep) continue;
        ep.reasons = (Array.isArray(r.reasons) ? r.reasons : []).slice(0, 3).filter((x) => x && typeof x.id === 'string' && (x.stance === 'for' || x.stance === 'against'))
          .map((x) => ({ id: x.id, stance: x.stance, ...(x.said === true ? { said: true } : {}) }));
        ep.reasons_at = r.reasons_at ?? new Date().toISOString();
        n += 1;
      }
      return n;
    },
    identity(userId, version) { identities.set(userId, version); return version; },
    // 一条一条收 / 不要（12-24；真引擎那边是 inbox.service decideInboxBatch）
    decide: decideCaps,
    period(userId, input) {
      const p = mem.getProfile(userId);
      const life = (p.semantic_memory.life ??= {});
      const row = { id: newId('per'), ...input, start: typeof input.start === 'string' ? { value: input.start, precision: input.start.length > 4 ? 'month' : 'year' } : input.start, end: typeof input.end === 'string' ? { value: input.end, precision: input.end.length > 4 ? 'month' : 'year' } : (input.end ?? null), place: typeof input.place === 'string' ? { name: input.place } : (input.place ?? undefined) };
      (life.periods ??= []).push(row);
      return row;
    },
  }) });
  return Object.freeze(api);
}
