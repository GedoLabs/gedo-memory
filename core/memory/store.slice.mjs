// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆引擎的集合切片。集合名、行形状、ownerKey、密封字段与旧树一致——
 * 换装时数据一行不迁（§10.5）。每个集合写明封或不封（sovereignty checkSealDeclarations 的口径：sealed + tier / plain + why）。
 * 方法：旧 lib/store.mjs 里归切片的 32 个（scripts/cuts.mjs STORE_METHOD_OWNER 里 owner 'slice' 的行），见文件末尾 methods(s)；
 * 引擎经 src/lib/store.mjs 的 Store() 用它们（那里再把端口、事件、内核那几类方法拼成旧的 72 个方法）。
 *
 * 引擎自己的文件轨（data/memories/{userId}/：画像、情节 JSONL、向量、来源、知识）与 pgvector 表不是 store 集合，
 * 由 src/memory/store/ 的 MemoryStore 实现管，见 manifest.ownStorage。
 */
// 切片只 import 引擎自己（同包 src/ 下的引擎文件与纯函数适配器），全都在模块顶层不碰宿主——manifest.mjs 静态引这个文件。
import { episodeFingerprint, normalizeEvidence, normalizeTags, keepMachineTags } from './src/memory/types.mjs';
import { tieredWriteEnabled } from './src/memory/tiering.mjs';
import { LIFE_DIMENSIONS } from './src/lib/constants.mjs';
import { nameFinder } from './src/memory/entity-match.mjs';
import { keptAfterChange, keptAfterMerge, withKept } from './src/memory/kept-people.mjs';
import { nowIso, randomId } from './src/lib/crypto.mjs';
import { normalizeForDedup, isNearDuplicate, isSameFact, captureText, captureDedupKey } from './src/lib/dedup.mjs';
import { noticeChanged } from './src/lib/live-bus.mjs';

export const collections = Object.freeze({
  memoryItems: Object.freeze({ default: [], ownerKey: 'user_id', storage: 'doc', seal: 'sealed', tier: 'episode', sealed: Object.freeze(['content_raw', 'content_struct', 'tags']) }),
  pendingCaptures: Object.freeze({ default: [], ownerKey: 'user_id', storage: 'doc', seal: 'sealed', tier: 'episode', sealed: Object.freeze(['payload', 'evidence[].excerpt', 'gate.source.label']) }),
  entities: Object.freeze({ default: [], ownerKey: 'user_id', storage: 'doc', seal: 'sealed', tier: 'semantic',
    sealed: Object.freeze(['name', 'aliases', 'relation', 'role', 'facts[].k', 'facts[].v', 'note', 'emoji', 'image_url', 'tags', 'persona_nickname', 'ai_summary']),
    keepPlaintext: Object.freeze({ invite_token: '邀请令牌：跨用户按令牌查（邀请认领），是令牌不是内容' }) }),
  keptPeople: Object.freeze({ default: [], ownerKey: 'user_id', storage: 'doc', seal: 'sealed', tier: 'semantic', sealed: Object.freeze(['name', 'aliases']) }),
  importJobs: Object.freeze({ default: [], ownerKey: 'user_id', storage: 'doc', seal: 'sealed', tier: 'archive', sealed: Object.freeze(['report', 'error', 'source']) }),
  sessionBatches: Object.freeze({ default: [], ownerKey: 'user_id', storage: 'doc', seal: 'plain', why: '会话写入的批次账本：request_id、消息 id、计数、状态与时间——没有原话（原话在 conversationMessages）' }),
  proceduralRules: Object.freeze({ default: [], ownerKey: 'userId', storage: 'doc', seal: 'plain', why: '规则描述由 agent 模板生成，不含用户原话' }),
  ecsHistory: Object.freeze({ default: [], ownerKey: 'user_id', storage: 'doc', seal: 'plain', why: '四个分数' }),
});

/**
 * 引擎自己的文件轨（data/ 下按人分的目录）怎么封：与旧树 lib/sealed-fields.mjs FILE_TRACKS 里 memories/* 的 30 条逐条相同。
 * sovereignty 的覆盖闸 checkSealDeclarations 按 manifest.fileTracks 校验，密封迁移器按它遍历。
 */
export const fileTracks = Object.freeze([
  Object.freeze({"pattern": "memories/*/episodes/*.jsonl", "tier": "episode", "unit": "line", "fields": ["content_raw", "content_struct", "tags", "evidence", "life_event", "fingerprint"]}),
  Object.freeze({"pattern": "memories/*/forgotten.json", "tier": "semantic", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/embeddings.json", "tier": "episode", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/raw/*.jsonl", "tier": "archive", "unit": "line", "fields": ["content_raw"]}),
  Object.freeze({"pattern": "memories/*/raw/embeddings.jsonl", "tier": "archive", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/raw/pairs-embeddings.jsonl", "tier": "archive", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/profile.json", "tier": "semantic", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/working.json", "tier": "semantic", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/conflicts.json", "tier": "semantic", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/consolidation.log", "tier": "semantic", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/procedural.json", "tier": "semantic", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/identity/versions.jsonl", "tier": "semantic", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/slot-fills.json", "tier": "semantic", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/guesses.json", "tier": "semantic", "unit": "file", "note": "存下来的推测（MEMORY_UNDERSTANDING_LOOP §4.4，P1b）：关于你本人的猜测，带依据"}),
  Object.freeze({"pattern": "memories/*/profile-snapshots.jsonl", "tier": "semantic", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/collections.json", "tier": "semantic", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/knowledge/*.json", "tier": "semantic", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/knowledge/*.jsonl", "tier": "semantic", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/records-embeddings.jsonl", "tier": "semantic", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/narrative/*.json", "tier": "reflect", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/autobiography.json", "tier": "reflect", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/mind-tree.json", "tier": "reflect", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/dimension-assessment/*.json", "tier": "reflect", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/dimension-assessment/*.jsonl", "tier": "reflect", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/assessment/*.json", "tier": "reflect", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/assessment/*.jsonl", "tier": "reflect", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/mindmaps/*.md", "tier": "reflect", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/sources/*/raw.bin", "tier": "attach", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/sources/*/text.txt", "tier": "archive", "unit": "file"}),
  Object.freeze({"pattern": "memories/*/sources/*/chunks.jsonl", "tier": "archive", "unit": "lines"}),
  Object.freeze({"pattern": "memories/*/sources/*/meta.json", "tier": "archive", "unit": "file"}),
]);

/** 引擎取钥匙的用途（sovereignty PURPOSE_TIERS 的键）：夜间巩固与整理、来源导入、会话写入、外部 AI 经 MCP 读记忆 / 读会话原话。 */
export const purposes = Object.freeze(['dream', 'ingest', 'session_ingest', 'mcp', 'mcp_sessions']);

// ════════════════════════════════════════════════════════════════════════════
// 方法
// ════════════════════════════════════════════════════════════════════════════
//
// 存储换成内核给的句柄 s.col(name)：同步；get / all 返回副本；update(id, patch) 浅合并、id 不变。
// 旧方法读的是整份 store.json 里按插入顺序排的数组；内核的 all() 不保证顺序（「排序由调用方做」），
// 所以凡是旧逻辑依赖插入顺序的（「最后 50 条」「第一条对得上的」），这里一律先按 created_at 稳定排序（inOrder）。
// 旧方法返回 store 里那一行的活引用，这里返回副本——引擎里没有「改返回值当写回」的用法（写回都经 update*）。
//
// 旧树里顺手碰别的模块集合的两处，这里只留记忆这一半：
//   deleteEntity     旧的还删 relationships 的同 id 旧行（avatar）与挂在卡上的熟人边 connections（avatar）——
//                    改由 Store() 适配器发事件（memory.entity_deleted，待登记），avatar 订阅后自己删。
//   getTreeSnapshot  旧的直接读 tasks / goals——改为调用方（Store() 适配器经 context 端口）把它们传进来。
// 旧的 _ensureEntities（把 legacy relationships 懒迁成 person 卡、置 entities_migrated_at）不再做：
// 那是读 avatar 集合的一次性数据迁移，生产早已跑过；换装前的数据核对（§10.5）确认 entities_migrated_at 在即可。

/** 记录草稿的待确认期限（旧 store.mjs:22，分级存储 §4.3 拍板第 7 条）。 */
const RECORD_SUGGEST_EXPIRE_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 会话批次结束后留多久（旧 store.mjs:1432）。 */
const SESSION_BATCH_KEEP_MS = 30 * 24 * 3600 * 1000;
/** ECS 行上调用方写得了的字段（旧 store.mjs:1456）。 */
const ECS_SCORE_FIELDS = ['completion_rate', 'plan_stability', 'reflection_completed', 'total'];
/** 图鉴实体（旧 store.mjs:1459–1460）。 */
export const ENTITY_TYPES = new Set(['person', 'pet', 'object', 'place', 'event', 'org', 'other']);
const ENTITY_MAX_FACTS = 30;

/** 按 created_at 稳定排序（缺省排最前），代替旧树数组的插入顺序。 */
function inOrder(rows) {
  return rows.slice().sort((a, b) => String(a?.created_at || '').localeCompare(String(b?.created_at || '')));
}

// ── 去重判据：isSameFact / captureText / captureDedupKey 从 src/lib/dedup.mjs 拿（那份是旧 lib/dedup.mjs 的整份拷贝）

// ── 图鉴实体的整形（旧 store.mjs:1463–1495）

/** Clamp facts to a clean ordered [{ k, v }] string list. */
function sanitizeFacts(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const f of list) {
    const k = String(f?.k ?? '').trim();
    const v = String(f?.v ?? '').trim();
    if (!k || !v) continue;
    out.push({ k, v });
    if (out.length >= ENTITY_MAX_FACTS) break;
  }
  return out;
}

// ── 人物卡的起止、地点卡的公开 / 个人与精度（世界开发方案 G16；世界总纲 §6.2、§20.1「人随时间变」）──
// 都只在写入方给了才落键（不给＝形状照旧，存量行与金样不变）；给 null＝清掉。
// 同住不记在卡上：记在「一生」的同住、伴侣时期上，时期点名是哪几张人物卡（memory-file.service PERIOD_PEOPLE_KINDS）。
/** 人从哪天起不在你的生活里了：断了联系 / 去世 / 别的。 */
export const PERSON_END_REASONS = Object.freeze(['lost_touch', 'deceased', 'other']);
/** 公开地点（学校、公司、地区、公园、场馆，世界按名字搜索定位）/ 个人地点（你的家、朋友的家，默认只到街区）。 */
export const PLACE_KINDS = Object.freeze(['public', 'personal']);
/** 地点写到哪一档（总纲 §6.2 五档）：街区 / 城区或县镇 / 城 / 省或地区 / 国家。 */
export const PLACE_PRECISIONS = Object.freeze(['block', 'district', 'city', 'region', 'country']);
/** 'YYYY' 或 'YYYY-MM'（月 1–12）；别的不要。 */
function cardWhen(v) {
  const s = String(v ?? '').trim();
  const m = /^(\d{4})(?:-(\d{2}))?$/.exec(s);
  if (!m) return null;
  if (m[2] && (Number(m[2]) < 1 || Number(m[2]) > 12)) return null;
  return s;
}
const whenKey = (v) => (v.length === 4 ? `${v}-00` : v);

/** 人物卡的起止 { from, to, end }：从哪天起、到哪天为止、为什么止。终点不早于起点；没有终点就没有原因；都空回 null。 */
export function normalizePersonSpan(input) {
  if (!input || typeof input !== 'object') return null;
  const from = cardWhen(input.from);
  let to = cardWhen(input.to);
  if (from && to && whenKey(to) < whenKey(from)) to = null;
  const end = to && PERSON_END_REASONS.includes(input.end) ? input.end : null;
  if (!from && !to) return null;
  return { from, to, end };
}

/** 关系按时间段记最多几段（改版方案 §10.8：第一版只记每个人和你的关系，带时间，不做人与人的边）。 */
export const RELATION_HISTORY_MAX = 10;

/**
 * 人物卡上「和你的关系怎么变过」：[{ relation, from, to }]，按起点排。relation 是你写的关系词（截到 30 字）；
 * from 必填（YYYY 或 YYYY-MM），to 可空（到今天还是）、不早于 from；同一段（关系词与起点都一样）只留一条；都不成形回 null。
 * 卡上的 relation 照旧是现在的那一个，这里只记变化的来龙去脉。
 */
export function normalizeRelationHistory(input) {
  if (!Array.isArray(input)) return null;
  const out = []; const seen = new Set();
  for (const row of input) {
    if (!row || typeof row !== 'object') continue;
    const relation = String(row.relation ?? '').trim().slice(0, 30);
    const from = cardWhen(row.from);
    if (!relation || !from) continue;
    let to = cardWhen(row.to);
    if (to && whenKey(to) < whenKey(from)) to = null;
    const key = `${relation}|${from}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ relation, from, to });
  }
  out.sort((x, y) => whenKey(x.from).localeCompare(whenKey(y.from)));
  return out.length ? out.slice(0, RELATION_HISTORY_MAX) : null;
}

/**
 * 写入时：给了哪一项才动哪一项；卡换了种类，原来那一类专属的项清掉（只清有值的，没有的不添 null）。
 * 旧树 lib/store.mjs 的 upsertEntity 也调这一份（旧进程里记忆引擎的 Store 适配器落回旧树那份 store）。
 */
export function applyEntityCardShape(e, patch) {
  if ('span' in patch) e.span = normalizePersonSpan(patch.span);
  if ('relations' in patch) e.relations = normalizeRelationHistory(patch.relations);
  if ('place_kind' in patch) e.place_kind = PLACE_KINDS.includes(patch.place_kind) ? patch.place_kind : null;
  if ('place_precision' in patch) e.place_precision = PLACE_PRECISIONS.includes(patch.place_precision) ? patch.place_precision : null;
  if (e.entity_type !== 'person' && e.span) e.span = null;
  if (e.entity_type !== 'person' && e.relations) e.relations = null;
  if (e.entity_type !== 'place') {
    if (e.place_kind) e.place_kind = null;
    if (e.place_precision) e.place_precision = null;
  }
}

/** Default missing fields in place (legacy/migrated rows). */
function normalizeEntity(e) {
  if (!e) return e;
  if (!ENTITY_TYPES.has(e.entity_type)) e.entity_type = 'other';
  if (!Array.isArray(e.aliases)) e.aliases = [];
  if (!Array.isArray(e.facts)) e.facts = [];
  if (!Array.isArray(e.dimensions)) e.dimensions = [];
  if (!Array.isArray(e.tags)) e.tags = [];
  e.ai_excluded = e.ai_excluded === true;
  e.avatar_visible = e.avatar_visible === true;
  // 卡面 AI 总结（系统字段，entity-summary.service 生成；不在 EDITABLE 白名单）
  if (typeof e.ai_summary !== 'string') e.ai_summary = '';
  if (!e.ai_summary_meta || typeof e.ai_summary_meta !== 'object') e.ai_summary_meta = null;
  return e;
}

// ── 删掉的记忆，候选里不留正文（12-15）────────────────────────────────────────
// 旧 lib/store.mjs 也用这三个（同 applyEntityCardShape 的做法）：两边一份口径，换装前后的行互相认得。

/** 删掉以后还挡多久同一句话（与 findDuplicateCapture 的缺省 withinDays 同值）。 */
export const SCRUBBED_DEDUP_DAYS = 7;

/** 候选的去重指纹：带服务端密钥的 HMAC（同遗忘名单），不能拿候选句子去比出「这个人记过这句」。没有正文回 null。 */
export function captureFingerprint(kind, payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (!normalizeForDedup(captureText(kind, p))) return null;
  return episodeFingerprint('capture', captureDedupKey(kind, p));
}

/**
 * 把一条候选清成「只剩指纹」要写的字段：正文、证据摘录、要取代的旧条原文、来源名都去掉。
 * 已经过了 7 天的连指纹也不留（没用了）。id、状态、时间与各种 id 留着——撤销状态与计数要用。
 */
export function scrubbedCaptureFields(c, { decidedAt = c.decided_at, now = Date.now() } = {}) {
  const fresh = now - (Date.parse(decidedAt || c.created_at || '') || 0) < SCRUBBED_DEDUP_DAYS * DAY_MS;
  return {
    payload: {}, evidence: [], supersede_targets: [],
    ...(c.gate ? { gate: null } : {}),
    content_fp: fresh ? (c.content_fp || captureFingerprint(c.kind, c.payload)) : null,
    scrubbed_at: c.scrubbed_at || new Date(now).toISOString(),
  };
}

/** 行（副本）去掉 id 后整行写回：col.update 是浅合并，整行给出就是「改成这样」。 */
function rest(row) {
  const { id: _id, ...fields } = row;
  return fields;
}

/**
 * 32 个方法。s 是内核给的本模块句柄（core/kernel/contract/host.mjs STORE_HANDLE），只认上面声明的集合。
 * 签名、缺省值、过滤、排序、行形状、返回值与旧树逐条相同；不同之处写在各方法上。
 */
export function methods(s) {
  const caps = () => s.col('pendingCaptures');
  const ents = () => s.col('entities');
  const kept = () => s.col('keptPeople');
  const items = () => s.col('memoryItems');
  const rules = () => s.col('proceduralRules');
  const batches = () => s.col('sessionBatches');
  const ecs = () => s.col('ecsHistory');
  const jobs = () => s.col('importJobs');
  const own = (col, userId, id) => { const r = id ? col.get(id) : null; return r && r.user_id === userId ? r : null; };
  // 「对 AI 隐藏」的人没了卡，名字留在 keptPeople（规则在 src/memory/kept-people.mjs；改卡的那几处各自跟着改）
  const listKept = (userId) => kept().all().filter((r) => r.user_id === userId);
  const keptRow = (userId, cardId) => listKept(userId).find((r) => r.card_id === cardId) ?? null;
  function setKept(userId, cardId, next) {
    const row = keptRow(userId, cardId);
    if (!next) { if (row) kept().remove(row.id); return; }
    if (row) kept().update(row.id, { ...next, updated_at: nowIso() });
    else kept().insert({ id: randomId(), user_id: userId, ...next, created_at: nowIso(), updated_at: nowIso() });
  }

  // 旧 store.mjs:1559 _findDuplicateCapture
  function findDuplicate(userId, { kind, payload = {}, withinDays = 7 } = {}) {
    // 每说一次「忘掉」就是一次：撤销了再忘，不能把撤销过的那张回执交回来（那样既撤不了、夜里也不会删）
    if (kind === 'memory_forget') return null;
    const key = captureDedupKey(kind, payload);
    const text = captureText(kind, payload);
    const cutoff = Date.now() - withinDays * DAY_MS;
    let nearest = null;
    for (const c of inOrder(caps().all((r) => r.user_id === userId && r.kind === kind))) {
      const live = c.status === 'pending' || c.status === 'saved'
        || c.status === 'confirmed' || c.status === 'provisional';
      if (!live) {
        const when = new Date(c.decided_at || c.created_at || 0).getTime();
        if (when < cutoff) continue; // stale dismissal — allow resurface
      }
      // 正文清掉了的（记忆已删）：只认指纹，不比字面
      if (c.scrubbed_at) { if (c.content_fp && c.content_fp === captureFingerprint(kind, payload)) return c; continue; }
      if (captureDedupKey(c.kind, c.payload || {}) === key) return c;
      // 近重复还要值相同（ASSESSMENT P2）
      if (!nearest && isSameFact(captureText(c.kind, c.payload || {}), text)) nearest = c;
    }
    return nearest;
  }

  // 旧 store.mjs:1581 _expireStaleCaptures —— 从没定过的 pending 过期；来源导入候选不走这条（随来源生命周期管理）
  function expireStale(userId, days = 14) {
    if (days <= 0) return false;
    const now = Date.now();
    const cutoff = now - days * DAY_MS;
    const recordCutoff = tieredWriteEnabled() ? now - Math.max(days, RECORD_SUGGEST_EXPIRE_DAYS) * DAY_MS : cutoff;
    let changed = false;
    for (const c of caps().all((r) => r.user_id === userId && r.status === 'pending' && !r.source_id)) {
      if (new Date(c.created_at || 0).getTime() < (c.kind === 'record_suggest' ? recordCutoff : cutoff)) {
        caps().update(c.id, { status: 'expired', decided_at: nowIso() });
        changed = true;
      }
    }
    return changed;
  }

  function listEntities(userId, { type } = {}) {
    return inOrder(ents().all((e) => e.user_id === userId && (!type || e.entity_type === type))).map(normalizeEntity);
  }

  function getSessionBatch(userId, requestId) {
    return inOrder(batches().all((b) => b.user_id === userId && b.request_id === requestId))[0] || null;
  }

  return {
    // ═══ 候选（pendingCaptures）═══

    /**
     * 旧 store.mjs:9472。生命周期：pending → confirmed | rejected；saved → undone；provisional → confirmed | rejected。
     * 写库前再判一次重（调用方应先 findDuplicateCapture）；收件箱有新候选就发一句提示（live-bus，旧树同）。
     */
    createCapture(userId, {
      kind = 'memory', status = 'pending', payload = {},
      confidence = 0.5, confidence_explicit = false, importance = 'normal', slot_id = null,
      episode_id = null, memory_item_id = null, task_id = null,
      conversation_id = null, source = 'auto_extract', source_id = null,
      turn_id = null,
      evidence = [],
      intent = 'statement', supersede_targets = [],
      source_trust = null,
      gate = null,
      tier = null, inbox = true, route_reason = null, unit_id = null,
    } = {}) {
      const dup = findDuplicate(userId, { kind, payload });
      if (dup) return dup;
      const capture = caps().insert({
        id: randomId(),
        user_id: userId,
        kind,
        status,
        payload,
        confidence,
        confidence_explicit,
        importance,
        slot_id,
        episode_id,
        memory_item_id,
        task_id,
        conversation_id,
        turn_id,
        source,
        source_id,
        evidence: normalizeEvidence(evidence),
        intent: intent === 'correction' || intent === 'open_loop' ? intent : 'statement',
        supersede_targets: Array.isArray(supersede_targets) ? supersede_targets.slice(0, 3) : [],
        ...(source_trust === 'external' ? { source_trust: 'external' } : {}),
        ...(gate && typeof gate === 'object' ? { gate } : {}),
        ...(tier ? { tier } : {}),
        ...(inbox === false ? { inbox: false } : {}),
        ...(route_reason ? { route_reason: String(route_reason).slice(0, 40) } : {}),
        ...(unit_id ? { unit_id: String(unit_id).slice(0, 80) } : {}),
        created_at: nowIso(),
        decided_at: null,
      });
      noticeChanged(userId, 'inbox');
      return capture;
    },

    /** 旧 store.mjs:9544 */
    findDuplicateCapture(userId, opts = {}) {
      return findDuplicate(userId, opts);
    },

    /** 旧 store.mjs:9547。读的同时机会式过期（maxAgeDays 天没定的 pending → expired）。新的在前。 */
    listCaptures(userId, { status, kind, sourceId, limit = 50, maxAgeDays = 14 } = {}) {
      expireStale(userId, maxAgeDays);
      return inOrder(caps().all((x) => x.user_id === userId
        && (!status || x.status === status)
        && (!kind || x.kind === kind)
        && (!sourceId || x.source_id === sourceId)))
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
        .slice(0, limit);
    },

    /** 旧 store.mjs:9560 */
    getCapture(userId, id) {
      return own(caps(), userId, id);
    },

    /** 旧 store.mjs:9568。只数不取：不排序、不触发过期。sinceMs 是 epoch 毫秒。 */
    countCaptures(userId, { status = null, source = null, sinceMs = null, kind = null, tier = null } = {}) {
      let n = 0;
      for (const x of caps().all((r) => r.user_id === userId)) {
        if (status && x.status !== status) continue;
        if (source && x.source !== source) continue;
        if (kind && x.kind !== kind) continue;
        if (tier && x.tier !== tier) continue;
        if (sinceMs != null && !(Date.parse(x.created_at) >= sinceMs)) continue;
        n += 1;
      }
      return n;
    },

    /** 旧 store.mjs:9635。空 turnId 一律空数组（历史候选的 turn_id 是 null，按空值匹配会扫出全表）。 */
    listCapturesOfTurn(userId, turnId) {
      const turn = String(turnId || '').trim();
      if (!turn) return [];
      return inOrder(caps().all((x) => x.user_id === userId && x.turn_id === turn));
    },

    /** 旧 store.mjs:9758。删除某来源的未决候选；已确认 / 已拒绝的留作历史。返回删掉几条。 */
    deleteCapturesBySource(userId, sourceId) {
      if (!sourceId) return 0;
      let removed = 0;
      for (const x of caps().all((r) => r.user_id === userId && r.source_id === sourceId && r.status === 'pending')) {
        if (caps().remove(x.id)) removed += 1;
      }
      return removed;
    },

    /** 旧 store.mjs:6588。删一段对话时连带它提出来的、还没定的候选。 */
    deleteCapturesByConversation(userId, conversationId) {
      if (!conversationId) return 0;
      let removed = 0;
      for (const x of caps().all((r) => r.user_id === userId && r.conversation_id === conversationId && r.status === 'pending')) {
        if (caps().remove(x.id)) removed += 1;
      }
      return removed;
    },

    /** 旧 store.mjs:9769。只改白名单里的键；改了 status 就提示收件箱（live-bus，旧树同）。 */
    updateCapture(userId, id, patch = {}) {
      const capture = own(caps(), userId, id);
      if (!capture) return null;
      const EDITABLE = ['status', 'payload', 'episode_id', 'memory_item_id', 'task_id', 'record_id', 'rejected_reason', 'decided_at',
        // 分级存储（2026-10 §4.3）
        'tier', 'inbox', 'route_reason', 'unit_id', 'seen_count', 'last_seen_at', 'cold_converted_at',
        // 「等你确认」里整批收下的那一批（整批撤销按它找）
        'decided_batch',
        'taken_back'];   // 你撤销的（不是后来把记忆删了）
      const next = {};
      for (const key of EDITABLE) if (key in patch) next[key] = patch[key];
      const row = caps().update(capture.id, next);
      if ('status' in patch) noticeChanged(userId, 'inbox');
      return row;
    },

    /** 旧 store.mjs:9793。「又提了一次」：只记次数与时间，不改状态。 */
    /**
     * 旧 store.mjs:9659。存了一条记录以后，同一轮里说的是同一件事的碎片候选：reject（缺省）＝待确认的拒掉、记 record_saved；
     * link（数值双写开着）＝不拒，回填 record_id、状态不动（调用方再把碎片链上）。返回改了几条。
     */
    supersedeCapturesByRecord(userId, { turnId, recordTitle, recordId, mode = 'reject' } = {}) {
      const turn = String(turnId || '').trim();
      const title = String(recordTitle || '').trim();
      if (!turn || title.length < 2) return 0;
      const needle = normalizeForDedup(title);
      const link = mode === 'link';
      let superseded = 0;
      for (const c of caps().all()) {
        if (c.user_id !== userId || c.turn_id !== turn) continue;
        if (c.kind !== 'memory') continue;
        if (link ? !['pending', 'provisional', 'saved'].includes(c.status) : c.status !== 'pending') continue;
        const text = normalizeForDedup(captureText(c.kind, c.payload || {}));
        if (!text) continue;
        const hit = isNearDuplicate(title, captureText(c.kind, c.payload || {}), 0.66) || text.includes(needle) || needle.includes(text);
        if (!hit) continue;
        if (link) { caps().update(c.id, { record_id: recordId || null }); superseded++; continue; }
        caps().update(c.id, { status: 'rejected', rejected_reason: 'record_saved', record_id: recordId || null, decided_at: nowIso() });
        superseded++;
      }
      return superseded;
    },

    /**
     * 旧 store.mjs:9702。来源导入候选的兜底过期（夜间 import janitor，全用户）：导入候选豁免了 14 天的机会式过期，
     * 这条 90 天的防待确认无限膨胀。只动 pending（provisional 不过期：它是转正 / 驳回已在库情节的唯一把手）。返回过期了几条。
     */
    expireImportCaptures(days = 90) {
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      let changed = 0;
      for (const c of caps().all()) {
        if (c.source_id && c.status === 'pending' && new Date(c.created_at || 0).getTime() < cutoff) {
          caps().update(c.id, { status: 'expired', decided_at: nowIso() });
          changed += 1;
        }
      }
      return changed;
    },

    /** 旧 store.mjs:9808。删了一条情节：由它落下的候选（已收下 / 已确认 / 暂存）一并标成 status（缺省 undone），正文清掉、只留指纹。返回改了几条。 */
    markCapturesForEpisode(userId, episodeId, status = 'undone') {
      if (!episodeId) return 0;
      let n = 0;
      for (const c of caps().all()) {
        if (c.user_id !== userId || c.episode_id !== episodeId) continue;
        if (!['saved', 'confirmed', 'provisional'].includes(c.status)) continue;
        const decidedAt = nowIso();
        caps().update(c.id, { status, decided_at: decidedAt, ...scrubbedCaptureFields(c, { decidedAt }) });
        n += 1;
      }
      return n;
    },

    /**
     * 存量清理（夜间任务）：碎片已经删了、正文还留着的候选，清成只剩指纹；过了 7 天的指纹也去掉。
     * isGone(episodeId)＝这条碎片确实删了。待确认的不碰。返回改了几条。
     */
    scrubDeletedCaptures(userId, isGone) {
      let n = 0;
      for (const c of caps().all((x) => x.user_id === userId && x.episode_id && x.status !== 'pending')) {
        if (c.scrubbed_at) {
          if (c.content_fp && !scrubbedCaptureFields(c).content_fp) { caps().update(c.id, { content_fp: null }); n += 1; }
          continue;
        }
        if (c.status !== 'undone' && !isGone(c.episode_id)) continue;
        const live = ['saved', 'confirmed', 'provisional'].includes(c.status);
        caps().update(c.id, { ...(live ? { status: 'undone' } : {}), ...scrubbedCaptureFields(c) });
        n += 1;
      }
      return n;
    },

    touchCapture(userId, id) {
      const capture = own(caps(), userId, id);
      if (!capture) return null;
      return caps().update(capture.id, { seen_count: (Number(capture.seen_count) || 0) + 1, last_seen_at: nowIso() });
    },

    // ═══ 人物卡（entities）═══

    /** 旧 store.mjs:8674 */
    listEntities,

    /** 旧 store.mjs:8681 */
    getEntity(userId, id) {
      return normalizeEntity(own(ents(), userId, id));
    },

    /** 没了卡、名字还留着的「对 AI 隐藏」的人：[{ card_id, name, aliases, … }]。 */
    listKeptPeople: listKept,
    /** 放开一位：把留着的名字删掉。返回有没有这一位。 */
    releaseKeptPerson(userId, cardId) {
      const row = keptRow(userId, cardId);
      return row ? kept().remove(row.id) : false;
    },
    /** 全部图鉴卡，加上没了卡、名字还留着的那几位（样子是标着隐藏的人物卡）：按名字认「不给谁」的地方用它，别的地方用 listEntities。 */
    listCardsAndKept: (userId) => withKept(listEntities(userId), listKept(userId)),

    /** 旧 store.mjs:8894：这一轮提到了这张卡（回合后抽取挂碎片时）——记最近互动时刻、互动次数 +1。 */
    touchEntity(userId, id, ts = nowIso()) {
      const e = own(ents(), userId, id);
      if (!e) return null;
      return ents().update(e.id, { last_interaction: ts, interaction_count: (e.interaction_count || 0) + 1 });
    },

    /** 旧 store.mjs:8686。没 id（或 id 不是这个人的卡）就新建；只收白名单；person 的 relation 与 role 互相镜像。 */
    upsertEntity(userId, patch = {}) {
      let e = patch.id ? own(ents(), userId, patch.id) : null;
      const isNew = !e;
      const before = e ? { ...e } : null;
      if (!e) {
        e = {
          id: randomId(),
          user_id: userId,
          entity_type: 'other',
          name: '',
          aliases: [],
          emoji: '',
          image_url: null,
          relation: '',
          facts: [],
          note: '',
          dimensions: [],
          tags: [],
          ai_excluded: false,
          avatar_visible: false,
          source: 'manual',
          role: '',
          trust: 'med',
          invite_token: null,
          contributed_by: null,
          interaction_count: 0,
          last_interaction: null,
          ai_summary: '',
          ai_summary_meta: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        };
      }
      const EDITABLE = [
        'entity_type', 'name', 'aliases', 'emoji', 'image_url', 'relation',
        'facts', 'note', 'dimensions', 'tags', 'ai_excluded', 'avatar_visible',
        'source', 'role', 'trust', 'contributed_by',
        // 分身怎么称呼 TA
        'persona_nickname',
      ];
      for (const key of EDITABLE) if (key in patch) e[key] = patch[key];
      if ('persona_nickname' in patch) {
        const nick = String(patch.persona_nickname ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
        e.persona_nickname = nick || null;
      }
      if (!ENTITY_TYPES.has(e.entity_type)) e.entity_type = 'other';
      applyEntityCardShape(e, patch);
      e.facts = sanitizeFacts(e.facts);
      e.dimensions = (Array.isArray(e.dimensions) ? e.dimensions : [])
        .filter((d) => LIFE_DIMENSIONS.includes(d));
      e.ai_excluded = e.ai_excluded === true;
      e.avatar_visible = e.avatar_visible === true;
      if (e.entity_type === 'person') {
        if ('relation' in patch && !('role' in patch)) e.role = e.relation;
        else if ('role' in patch && !('relation' in patch)) e.relation = e.role;
      }
      e.updated_at = nowIso();
      const saved = isNew ? ents().insert(e) : ents().update(e.id, rest(e));
      setKept(userId, e.id, keptAfterChange(before, e, keptRow(userId, e.id)));
      return normalizeEntity(saved);
    },

    /** 旧 store.mjs:8753。卡面 AI 总结（系统字段）：刻意不动 updated_at。 */
    setEntityAiSummary(userId, id, summary, meta = null) {
      const e = own(ents(), userId, id);
      if (!e) return null;
      return normalizeEntity(ents().update(e.id, {
        ai_summary: typeof summary === 'string' ? summary : '',
        ai_summary_meta: meta && typeof meta === 'object' ? meta : null,
      }));
    },

    /**
     * 旧 store.mjs:8763。返回卡是否真删掉了。只删记忆这一半：旧方法顺手删的 relationships 同 id 旧行与
     * connections（owner_id = 主人、card_id = 这张卡）都是 avatar 的集合，由 Store() 适配器发事件交给 avatar。
     */
    deleteEntity(userId, id) {
      const e = own(ents(), userId, id);
      if (!e) return false;
      setKept(userId, id, keptAfterChange(e, null, keptRow(userId, id)));
      return ents().remove(e.id);
    },

    /**
     * 旧 store.mjs:8823。把 source 并进 target：别名、事实（不过 30 条）、维度、互动次数与最近互动、备注；总结置脏；
     * 指向 source 的待确认候选改指 target；删 source。旧方法同一次写里还改了记录的 links.entity_id、删了 relationships 的同 id 行——
     * 两张都不是记忆的表，由 Store 适配器发 memory.entity_merged，records 与 avatar 订阅后各自改。
     */
    mergeEntities(userId, sourceId, targetId) {
      if (!sourceId || !targetId || sourceId === targetId) return null;
      const src0 = own(ents(), userId, sourceId);
      const dst0 = own(ents(), userId, targetId);
      if (!src0 || !dst0) return null;
      const src = normalizeEntity({ ...src0 });
      const dst = normalizeEntity({ ...dst0 });
      const aliasSet = new Set([...(dst.aliases || []), ...(src.aliases || [])]);
      if (src.name && src.name !== dst.name) aliasSet.add(src.name);
      dst.aliases = [...aliasSet].filter(Boolean).slice(0, 12);
      const dstKeys = new Set(dst.facts.map((f) => f.k));
      for (const f of src.facts) {
        if (dst.facts.length >= ENTITY_MAX_FACTS) break;
        if (!dstKeys.has(f.k)) { dst.facts.push({ k: f.k, v: f.v }); dstKeys.add(f.k); }
      }
      dst.dimensions = [...new Set([...(dst.dimensions || []), ...(src.dimensions || [])])].filter((d) => LIFE_DIMENSIONS.includes(d));
      dst.interaction_count = (dst.interaction_count || 0) + (src.interaction_count || 0);
      if ((src.last_interaction || '') > (dst.last_interaction || '')) dst.last_interaction = src.last_interaction;
      if (src.note && src.note !== dst.note) dst.note = dst.note ? `${dst.note}\n${src.note}` : src.note;
      // 合并改变了总结素材：清 source_hash 置脏，调用方触发重生成
      if (dst.ai_summary_meta) dst.ai_summary_meta = { ...dst.ai_summary_meta, source_hash: '' };
      dst.updated_at = nowIso();
      // 待确认候选回链：entity_fact / entity_suggest 指向 source 的改指 target
      for (const c of caps().all()) {
        if (c.user_id === userId && c.payload?.entity_id === sourceId) caps().update(c.id, { payload: { ...c.payload, entity_id: targetId } });
      }
      // 「对 AI 隐藏」跟过去：两张里有一张是，并完的就是
      const keep = keptAfterMerge({ source: src, target: dst0, merged: dst }, { source: keptRow(userId, sourceId), target: keptRow(userId, targetId) });
      if (keep.hide) dst.ai_excluded = true;
      setKept(userId, sourceId, null);
      setKept(userId, targetId, keep.row);
      const saved = ents().update(dst.id, rest(dst));
      ents().remove(src0.id);
      return normalizeEntity(saved);
    },

    /** 旧 store.mjs:9179 getRelationshipByInviteToken：专属邀请链接认人（跨用户查，只认 person；invite_token 留明文就是为了这一查）。 */
    findPersonByInviteToken(token) {
      if (!token) return null;
      return normalizeEntity(ents().all((e) => e.entity_type === 'person' && e.invite_token === token)[0] ?? null);
    },

    /** 旧 store.mjs:8933。给一张人物卡换一个邀请令牌（只认 person）。 */
    generateInviteToken(userId, id) {
      const e = own(ents(), userId, id);
      if (!e || e.entity_type !== 'person') return null;
      return normalizeEntity(ents().update(e.id, { invite_token: randomId(), updated_at: nowIso() }));
    },

    /** 旧 store.mjs:8947。从 PCP 的 relationship_map / key_relationships 一次性种人物卡；同名（不分大小写）的跳过。返回新加几张。 */
    seedRelationshipsFromPcp(userId, entries = []) {
      if (!Array.isArray(entries) || entries.length === 0) return 0;
      const mine = ents().all().filter((e) => e.user_id === userId);
      // 真的只种一次（11-22）：列卡片的两条路由每次 GET 都来调；已经种过（有 source 'pcp' 的卡）就不再种——
      // 否则改了名的卡会被按旧名重种一张、删掉的又冒回来（用户实测「改名多出重复卡片、重复卡删不掉」）。
      // 画像后来新增的人走整理建议（consolidation suggestEntities 的 declared 一路）。
      if (mine.some((e) => e.source === 'pcp')) return 0;
      // 名字与别名都算、不分卡的类型：已经建成宠物 / 物件卡的不再种一张同名的人
      const existing = new Set(mine.flatMap((e) => [e.name, ...(Array.isArray(e.aliases) ? e.aliases : [])]).map((n) => String(n || '').toLowerCase().trim()));
      let added = 0;
      for (const entry of entries) {
        const name = String(entry?.name || '').trim();
        if (!name || existing.has(name.toLowerCase())) continue;
        ents().insert({
          id: randomId(), user_id: userId, entity_type: 'person', name, aliases: [], emoji: '', image_url: null,
          relation: entry.role || '', facts: [], note: '', dimensions: [], tags: [], ai_excluded: false, avatar_visible: false,
          source: 'pcp', role: entry.role || '', trust: entry.trust || 'med', invite_token: null, contributed_by: null,
          interaction_count: 0, last_interaction: entry.last_interaction || null, created_at: nowIso(), updated_at: nowIso(),
        });
        existing.add(name.toLowerCase());
        added += 1;
      }
      return added;
    },

    /**
     * 旧 store.mjs:8779。改 / 加 / 删卡上的一条事实（v 空＝删这个键）。返回 { entity, prev } 供撤销；
     * k 为 relation 时写卡片自己的 relation 字段（person 同步 role）。事实满 30 条再加新键 → null。
     */
    upsertEntityFact(userId, id, { k, v } = {}) {
      const key = String(k || '').trim();
      if (!key) return null;
      const found = own(ents(), userId, id);
      if (!found) return null;
      const e = normalizeEntity(found);
      if (key === 'relation') {
        const prev = e.relation ? String(e.relation) : null;
        const val = v === null || v === undefined ? '' : String(v).trim().slice(0, 60);
        e.relation = val;
        if (e.entity_type === 'person') e.role = val;
        e.updated_at = nowIso();
        return { entity: normalizeEntity(ents().update(e.id, rest(e))), prev };
      }
      const idx = e.facts.findIndex((f) => f.k === key);
      const prev = idx >= 0 ? e.facts[idx].v : null;
      const val = v === null || v === undefined ? '' : String(v).trim();
      if (!val) {
        if (idx >= 0) e.facts.splice(idx, 1);
      } else if (idx >= 0) {
        e.facts[idx] = { k: key, v: val };
      } else {
        if (e.facts.length >= ENTITY_MAX_FACTS) return null;
        e.facts.push({ k: key, v: val });
      }
      e.updated_at = nowIso();
      return { entity: normalizeEntity(ents().update(e.id, rest(e))), prev };
    },

    /** 旧 store.mjs:8880。名字 → 卡：先精确（名字或别名），再互含。 */
    matchEntityByName(userId, name, { type } = {}) {
      return nameFinder(listEntities(userId, { type }))(name);
    },

    // ═══ 旧层条目（memoryItems）═══

    /** 旧 store.mjs:2113（第二个参数没有缺省值，与旧树同：不传即抛 TypeError）。 */
    createMemoryItem(userId, { type, content_raw, tags = [], source = 'text', content_struct = {} }) {
      return items().insert({
        id: randomId(),
        user_id: userId,
        type,
        content_raw,
        content_struct,
        tags: normalizeTags(tags),
        source,
        created_at: nowIso(),
      });
    },

    /** 旧 store.mjs:2130。空查询给最后 50 条（新的在前）；否则正文或标签包含查询词的最后 50 条。 */
    /** 这个人的全部旧记忆条目，先建的在前（旧 getInsightStats 直接读 s.memoryItems；tasks 的快照统计经契约 items.list 要它）。 */
    listMemoryItems(userId) {
      return inOrder(items().all((m) => m.user_id === userId));
    },

    // ═══ 流程规则（proceduralRules；旧 store.mjs:7688–7720，持有者字段历史上是 userId）═══

    listProceduralRules(userId) {
      return rules().all((r) => r.userId === userId).map((r) => ({ ...r }));
    },

    createProceduralRule({ userId, rule_type, description, context, evidence_count, active } = {}) {
      return { ...rules().insert({
        id: `pr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        userId,
        rule_type: rule_type || 'suppress_care',
        description: String(description || '').slice(0, 200),
        context: context || {},
        evidence_count: evidence_count ?? 1,
        active: active ?? true,
        created_at: nowIso(),
        updated_at: nowIso(),
      }) };
    },

    updateProceduralRule(ruleId, { evidence_count, active } = {}) {
      const rule = rules().get(ruleId);
      if (!rule) return null;
      const patch = { updated_at: nowIso() };
      if (evidence_count !== undefined) patch.evidence_count = evidence_count;
      if (active !== undefined) patch.active = active;
      return { ...rules().update(ruleId, patch) };
    },

    searchMemory(userId, q) {
      const query = (q || '').toLowerCase().trim();
      const list = inOrder(items().all((m) => m.user_id === userId));
      if (!query) return list.slice(-50).reverse();
      return list
        .filter((m) => (m.content_raw || '').toLowerCase().includes(query) || normalizeTags(m.tags).some((t) => t.includes(query)))
        .slice(-50)
        .reverse();
    },

    /** 旧 store.mjs:9824。路由层已白名单 patch；preserveMachineTags 时机器标签（slot: / source: …）从原行补回。 */
    updateMemoryItem(userId, id, patch = {}, { preserveMachineTags = false } = {}) {
      const item = own(items(), userId, id);
      if (!item) return null;
      if (preserveMachineTags && Array.isArray(patch.tags)) {
        patch = { ...patch, tags: keepMachineTags(patch.tags, item.tags) };
      }
      return items().update(item.id, patch);
    },

    /** 旧 store.mjs:9837。硬删一条（自动收下的撤销）。返回是否删了。 */
    deleteMemoryItem(userId, id) {
      const item = own(items(), userId, id);
      return item ? items().remove(item.id) : false;
    },

    // ═══ ECS ═══

    /** 旧 store.mjs:3998。每人每天（UTC 日期）一行；已有就只合并四个分数字段里带了的。 */
    recordECS(userId, data) {
      const input = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      const today = new Date().toISOString().split('T')[0];
      const existing = inOrder(ecs().all((e) => e.user_id === userId && e.date === today))[0];
      if (existing) {
        const next = {};
        for (const key of ECS_SCORE_FIELDS) {
          if (Object.hasOwn(input, key)) next[key] = input[key];
        }
        return ecs().update(existing.id, next);
      }
      return ecs().insert({
        id: randomId(),
        user_id: userId,
        date: today,
        completion_rate: input.completion_rate || 0,
        plan_stability: input.plan_stability || 0,
        reflection_completed: input.reflection_completed || false,
        total: input.total || 0,
        created_at: nowIso(),
      });
    },

    /** 旧 store.mjs:4027。最近 days 天，按日期升序。 */
    getECSHistory(userId, { days = 30 } = {}) {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - days);
      return inOrder(ecs().all((e) => e.user_id === userId && new Date(e.date) >= cutoff))
        .sort((a, b) => new Date(a.date) - new Date(b.date));
    },

    // ═══ 导入任务 ═══

    /** 旧 store.mjs:4514 */
    getImportJob(userId, id) {
      return own(jobs(), userId, id);
    },

    // ═══ 会话写入的批次账本（sessionBatches）═══

    /** 旧 store.mjs:6523 */
    getSessionBatch,

    /** 旧 store.mjs:6527 */
    getSessionBatchById(id) {
      return id ? batches().get(id) : null;
    },

    /** 旧 store.mjs:6532。request_id 撞了就回已有那一行（带 _existing）；顺手清掉 30 天前已结束的行（全体）。 */
    addSessionBatch(userId, row) {
      const dup = getSessionBatch(userId, row.request_id);
      if (dup) return { ...dup, _existing: true };
      const cutoff = Date.now() - SESSION_BATCH_KEEP_MS;
      for (const b of batches().all((x) => x.finished_at && Date.parse(x.finished_at) < cutoff)) batches().remove(b.id);
      return batches().insert({
        id: randomId(), user_id: userId,
        request_id: String(row.request_id).slice(0, 200),
        conversation_id: row.conversation_id, source_key: row.source_key, policy: row.policy,
        ...(row.assistant ? { assistant: row.assistant } : {}),
        status: row.status || 'stored',
        message_ids: Array.isArray(row.message_ids) ? row.message_ids.slice(0, 200) : [],
        user_turns: row.user_turns || 0,
        first_at: row.first_at || null, last_at: row.last_at || null,
        created_at: nowIso(), finished_at: null, result: null, error: null, not_before: null,
      });
    },

    /** 旧 store.mjs:6554。只改这几个键。 */
    updateSessionBatch(id, patch = {}) {
      const b = id ? batches().get(id) : null;
      if (!b) return null;
      const next = {};
      for (const k of ['status', 'finished_at', 'result', 'error', 'not_before', 'policy', 'cursor']) if (k in patch) next[k] = patch[k];
      return batches().update(b.id, next);
    },

    /** 旧 store.mjs:6563。没做完的批次（重启恢复用，全体），先来的在前。 */
    listUnfinishedSessionBatches() {
      return batches().all((b) => b.status === 'stored' || b.status === 'processing' || b.status === 'deferred')
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    },

    /** 旧 store.mjs:6570。这条连接、这段时间里按某个策略处理过的轮数（每日上限用）。 */
    countSessionTurns(userId, { sourceKey, sinceMs, policy = 'as_own' } = {}) {
      let n = 0;
      for (const b of batches().all((r) => r.user_id === userId)) {
        if (sourceKey && b.source_key !== sourceKey) continue;
        if (sinceMs && Date.parse(b.created_at) < sinceMs) continue;
        n += Number(b.result?.turns_by_policy?.[policy] || 0);
      }
      return n;
    },

    /** 旧 store.mjs:6579。返回删掉几行。 */
    deleteSessionBatchesByConversation(userId, conversationId) {
      let removed = 0;
      for (const b of batches().all((r) => r.user_id === userId && r.conversation_id === conversationId)) {
        if (batches().remove(b.id)) removed += 1;
      }
      return removed;
    },

    // ═══ 认知树兜底快照 ═══

    /**
     * 旧 store.mjs:2775。根系 / 技能从记忆这一半（memoryItems）算；目标与待办是别的模块的数据，旧方法直接读 tasks / goals，
     * 这里改由调用方传入（Store() 适配器经 context 端口的 goals / tasks 取，那里给的已是 taskForClient 之后的形状）。
     * tasks 给什么顺序都行：取最近建的 20 条、新的在前（旧：插入顺序的最后 20 条倒序）。
     */
    getTreeSnapshot(userId, { goals = [], tasks = [] } = {}) {
      const memoryItems = inOrder(items().all((m) => m.user_id === userId));
      const recentTasks = inOrder(Array.isArray(tasks) ? tasks : []).slice(-20).reverse();
      const roots = memoryItems.slice(-10).reverse().map((m) => ({
        id: m.id,
        label: m.type,
        content: m.content_raw.slice(0, 60),
        tags: normalizeTags(m.tags),
      }));
      const skills = [];
      const skillSet = new Set();
      for (const m of memoryItems) {
        for (const tag of normalizeTags(m.tags)) {
          if (tag.startsWith('skill:')) skillSet.add(tag.replace(/^skill:/, ''));
        }
      }
      for (const sk of Array.from(skillSet).slice(0, 12)) {
        skills.push({ id: `skill:${sk}`, label: sk });
      }
      const branches = []; // 规划/执行完成后补齐
      return { roots, skills, branches, goals: Array.isArray(goals) ? goals : [], tasks: recentTasks };
    },
  };
}
