// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 统一收件箱服务（IA v2 批次0）。
 *
 * 三个确认队列的聚合门面：来源导入候选 + 聊天新发现（同为 pendingCaptures）
 * + 画像变更（profile conflicts）。单条 decide、批量 decide-batch、收件箱
 * decide、undo/undo-batch 全部复用这里的实现，保证配额门与部分失败语义只有
 * 一个口径。
 *
 * 存储适配刻意收口在本模块：底层是双存储（store.mjs 全局 JSON 的 captures +
 * per-user 文件树的 episodes/profile），PG 迁移时只需重写此处。
 */

import { isDeepStrictEqual } from 'node:util';
import { Store } from '../lib/store.mjs';
import { createBillingService } from '../services/billing.service.mjs';
import { captureToCandidate } from '../services/conversation.service.mjs';
import { langOf } from './engines/i18n.mjs';
import { getMemoryStore } from './store/index.mjs';
import { captureMemory } from './capture.mjs';
import { markDirty as markEntitySummaryDirty } from './entity-summary.service.mjs';
import { isMemoryPaused } from './context-builder.mjs';
import { getPendingConflicts } from './conflict-resolver.mjs';
import { dimensionsFor } from './dimension-classifier.mjs';
import { parseEventTimeFromText } from './event-time.mjs';
import { classifyLifeEventByRules } from './life-event.mjs';
import { embedEpisode } from './embedding.mjs';
import { EPISODE_TYPES, episodeAnnotations } from './types.mjs';
import { BASICS_FIELDS } from './memory-file.service.mjs';
import * as SourceStore from './source-store.mjs';
import { trackSkillEvent } from '../skills/telemetry.mjs';
import { RecordService } from '../services/record.service.mjs';
import { normalizePreference, mergePreference, findNeverEntry } from './life-preferences.mjs';
import { applySupersede } from './supersede.mjs';
import { bandOf } from './capture-band.mjs';
import { isSealedPlaceholder } from '../lib/vault-codec.mjs';
import { canonicalFactKey, cleanRelationValue } from './entity-relation.mjs';
import { ENTITY_SUGGEST_MAX_EVIDENCE } from './entity-registry.mjs';
import { hiddenPeople } from './hidden-people.mjs';
import { addReplyPreference, removeReplyPreference } from './reply-preferences.mjs';
import { runAsUser } from '../lib/request-user.mjs';
import { applyOrganize, undoOrganize, isOrganizeKind } from './organize.service.mjs';
import { applyProcedure, undoProcedure } from './procedures.mjs';
import { undoForget, forgetUndoable, FORGET_KIND } from './forget-request.mjs';
import { convertExpiredCaptures } from './capture-expiry.mjs';
import { numericDualWriteEnabled, linkEpisodeToRecord, unlinkRecordEverywhere } from './record-link.mjs';
import { unhideRawSources } from './raw-hidden.mjs';

const store = Store();
const billing = createBillingService(store);
const MemoryFileService = getMemoryStore();

// ── 高置信自动收下（IA v2 批次1）────────────────────────────────────────
// 判据本身零依赖，已抽到叶子模块 `capture-band.mjs`——MCP server 只为判一次
// 分档就把 billing 拽进模块图不合适，而在两处各写一遍判据迟早会分叉。
// 这里原样 re-export：既有 `from '../memory/inbox.service.mjs'` 一个不用改。
export {
  AUTO_ACCEPT_MIN_CONFIDENCE, AUTO_ACCEPT_MAX_PER_SOURCE, AUTO_ACCEPT_ABS_MAX, CAPTURE_BANDS,
  bandOf, resolveAutoAcceptEnabled, autoAcceptGate, autoAcceptCapFor,
} from './capture-band.mjs';

// 结束了的目标（与旧 store 的 DONE_GOAL_STATES、capture.mjs 认「还在追」的那一套同一组）
const CLOSED_GOAL_STATES = new Set(['completed', 'abandoned', 'archived', 'cancelled']);

/**
 * 候选上带来的目标 id 能不能接：只认这个人自己的、还没结束的目标，能接回 id，否则 null。
 * 经 store.listGoals（旧门面直接读、新树经 context 端口）按人取——别的账号的 id 在这里根本找不到；
 * 读不到（端口不在、出错）也当没有，收下不因为它失败。
 */
function liveGoalIdOf(userId, goalId) {
  if (typeof goalId !== 'string' || !goalId) return null;
  let goals;
  try { goals = store.listGoals(userId) || []; } catch { return null; }
  const g = goals.find((x) => x && x.id === goalId);
  if (!g || (g.user_id && g.user_id !== userId) || CLOSED_GOAL_STATES.has(g.status)) return null;
  return g.id;
}

/** 收下时你能改的几格（改了类型，抽取时给的性质跟着让位）。 */
const EDITABLE_KEYS = Object.freeze(['content', 'title', 'due_date', 'tags', 'type', 'nature', 'dimensions']);

/**
 * Approve 一条 capture：套用户行内编辑 + materialise 到对应存储。
 * memory → memoryItems(旧) + episodes(新，带 source_id 回链)；task → tasks；
 * entity_fact / entity_suggest → 图鉴卡。返回要写回 capture 的 patch。
 *
 * `opts.auto`：这次收下**没有人按过确认**（导入管线的高置信自动收下）。它定 memory
 * 的写入路径：`import_auto`（徽标「自动收下」、过遗忘闸）而不是 `inbox_confirm`。
 * 必须由调用方显式给 —— 此前是从 `capture.status === 'saved'` 推断，可管线是先物化、
 * 后标 saved，调用那一刻候选还是 pending，于是自动收下一律被记成了「我确认过的」，
 * 遗忘闸也一次没挡过（09-07 → 09-30）。
 *
 * 自动收下撞上遗忘指纹时什么都不写，抛 `code: 'MEMORY_FORGOTTEN'`，候选怎么处置
 * 由调用方定。
 */
// async since records went to PG：record_suggest 落库经 RecordService.create
// 可能走网络，整条确认链跟着 async 化。
export async function approveCaptureWithEdits(user, capture, editsInput, { auto = false, via = 'single' } = {}) {
  const edits = editsInput && typeof editsInput === 'object' ? editsInput : {};
  const payload = { ...capture.payload };
  if (typeof edits.content === 'string' && edits.content.trim()) payload.content = edits.content.trim();
  if (typeof edits.title === 'string' && edits.title.trim()) payload.title = edits.title.trim().slice(0, 120);
  if (edits.due_date !== undefined) payload.due_date = edits.due_date || null;
  if (Array.isArray(edits.tags)) payload.tags = edits.tags.map(String).slice(0, 8);
  // 来源中心确认界面允许改类型与维度（旧调用方不传即无影响）
  if (typeof edits.type === 'string' && EPISODE_TYPES.includes(edits.type)) {
    // 待确认里改了性质（编辑态的四个 chip 落到 type）：抽取 v2 给的 nature 是改之前的判断，跟着让位
    if (edits.type !== payload.type) delete payload.nature;
    payload.type = edits.type;
  }
  if (Array.isArray(edits.dimensions)) payload.dimensions = edits.dimensions.map(String).slice(0, 8);
  // 你改过的那几格，留一份改之前的：撤了退回待确认，退的是原文（putCapturesBack）。本来没有这一格的记 null
  const was = EDITABLE_KEYS.filter((k) => !isDeepStrictEqual(payload[k], capture.payload?.[k])).map((k) => [k, capture.payload?.[k] ?? null]);
  if (was.length) payload.before_edit = Object.fromEntries(was);

  const patch = { status: 'confirmed', payload, decided_at: new Date().toISOString() };
  if (capture.kind === 'task') {
    // 挂在哪个目标下（世界复盘调整没给日子的目标，改成目标下的一个待办，E3 b，12-10）：payload.goal_id 只认你自己的、
    // 还没结束的目标；不是你的、没有这个目标、已经结束的，丢掉 id（候选上也不留）——待办照建，只是不挂目标。
    const goalId = liveGoalIdOf(user.id, payload.goal_id);
    if (goalId) payload.goal_id = goalId; else delete payload.goal_id;
    const created = store.createTasks(user.id, [{
      title: payload.title || payload.content || '对话中提到的待办',
      due_date: payload.due_date || null,
      priority: 'medium',
      ...(goalId ? { goal_id: goalId } : {}),
      // 你在收件箱点了收下的记「你」；导入自动收下（auto）的记系统
      created_via: auto ? 'system' : 'user',
    }]);
    patch.task_id = created[0]?.id || null;
    // 别的 AI 提来、你收下的待办：带上来源与「外来」标（AGENT_INFRA §6.6）——此前这里把来源丢了，
    // 收下之后它就和你自己写的待办分不开；Gedo 自己的模型以后读到它，也得知道这段文字不是你写的。
    if (capture.gate && patch.task_id) {
      const t = store.getTask(user.id, patch.task_id);
      if (t && !t.metadata?.origin) {
        store.updateTask(user.id, patch.task_id, {
          metadata: {
            ...(t.metadata || {}),
            origin: { type: 'agent', source: capture.gate.source || null, untrusted: true, notes: payload.notes || null },
            gate: { ...capture.gate, decision: 'accepted_by_you' },
          },
        });
      }
    }
  } else if (capture.kind === 'entity_fact') {
    // 实体事实：落到图鉴卡（没有卡先建卡），payload.prev 供 undo 还原。
    // upsertEntity 只认 id：无 id 时必须先按名字匹配复用，否则同名实体的多条
    // 事实（批量导入确认的常态）会各建一张重复卡。
    let entityId = payload.entity_id || null;
    if (!entityId) {
      const matched = store.matchEntityByName(user.id, payload.entity_name || '');
      const entity = matched || store.upsertEntity(user.id, {
        entity_type: payload.entity_type || 'person',
        name: payload.entity_name || '',
        source: 'auto_suggest',
      });
      entityId = entity.id;
      payload.entity_id = entityId;
    }
    // 关系键归一（I1）：新抽取已经是 relation，这里接住修复之前就躺在待确认里的
    // 「relationship = My wife」——收下后落到卡片的 relation 字段，撤销按同一个键还原。
    payload.k = canonicalFactKey(payload.k);
    if (payload.k === 'relation') payload.v = cleanRelationValue(payload.v);
    const applied = store.upsertEntityFact(user.id, entityId, { k: payload.k, v: payload.v });
    if (!applied) throw new Error('entity_fact_apply_failed');
    payload.prev = applied.prev;
    markEntitySummaryDirty(user.id, entityId);
  } else if (capture.kind === 'record_suggest') {
    // 记录建议：收下才真正落 records ——
    // 出卡 ≠ 落库的同一条纪律。normalizeRecordInput 在 create 里把关字段。
    // 数值双写（记忆模块优化方案 2026-10 §4.2）：出处带上出卡那一轮（turn / 会话），替谁量的挂 subject_id
    const dual = numericDualWriteEnabled();
    const rec = await RecordService.create(user.id, {
      kind: payload.record_kind,
      title: payload.title || '',
      fields: payload.fields || {},
      ...(dual && payload.links && typeof payload.links === 'object' ? { links: payload.links } : {}),
      // 出处：suggestRecords 是从碎片里
      // 提出来的，候选 payload 本来就带着证据碎片 id —— 此前落库时被丢掉，于是
      // 「这条碎片结晶成了什么」永远答不上来。这里把它接上。
      origin: {
        channel: 'suggest',
        ...(dual && capture.turn_id ? { turn_id: capture.turn_id } : {}),
        ...(dual && capture.conversation_id ? { conversation_id: capture.conversation_id } : {}),
        ...(Array.isArray(payload.episode_ids) && payload.episode_ids.length
          ? { episode_ids: payload.episode_ids }
          : {}),
      },
    });
    patch.record_id = rec.id;
    // 同轮配过对的（unit_id）：碎片打 `record:<id>` 链上记录，同单元的碎片候选回填 record_id。
    // 夜间 suggestRecords 的草稿也带 episode_ids，但它没有 unit_id——那是「从碎片提出来的」，不是同一句话的两面，不链。
    if (dual && capture.unit_id) {
      for (const eid of payload.episode_ids || []) linkEpisodeToRecord(user.id, eid, rec, { actor: 'user' });
      try {
        for (const c of store.listCapturesOfTurn(user.id, capture.turn_id)) {
          if (c.id !== capture.id && c.kind === 'memory' && c.unit_id === capture.unit_id) store.updateCapture(user.id, c.id, { record_id: rec.id });
        }
      } catch (e) { console.warn('[inbox] unit record_id backfill failed:', e?.message || e); }
    }
  } else if (capture.kind === 'preference_suggest') {
    // 生活偏好（G18 / R2 的家）：**确认制回写**。走确认收件箱而不是直接写画像，
    // 是因为偏好会被每个场景复用 —— 一条猜错的偏好比没有偏好糟得多，
    // 而用户在这里点的每一下都看得见原话与来源。
    const accepted = normalizePreference(payload.pref_key, payload.pref_value, {
      quote: payload.quote || '',
      source_record_id: payload.source_record_id || null,
    });
    if (!accepted.ok) throw new Error(`preference_invalid: ${accepted.reason}`);
    const prefs = MemoryFileService.getLifePreferences(user.id);
    // 撤销要还原的是**改之前那一条**（与 entity_fact 的 prev 同一手法）。
    // `never` 是清单，prev 记的是清单里**已有的同一条**：有它，这次收下就是空操作（合并去重），
    // 撤销时也就不该去摘 —— 摘掉的会是上一次确认的那条。
    payload.prev = accepted.key === 'never'
      ? findNeverEntry(prefs.never, accepted.entry.value)
      : prefs[accepted.key] ?? null;
    MemoryFileService.saveLifePreferences(user.id, mergePreference(prefs, accepted));
  } else if (capture.kind === 'reply_preference_suggest') {
    // 回复偏好（一分钟搬家的 instruction 行，§8 Q6）：不进记忆，写进设置，由对话在默认
    // 角色下带上。payload.pref_id 供撤销；同文已存在时不重复加，撤销也就不删别人的那条。
    const added = addReplyPreference(user.id, {
      text: payload.content || '',
      platform: payload.platform || null,
      source: 'import',
    });
    if (!added) throw new Error('reply_preference_empty');
    payload.pref_id = added.created ? added.entry.id : null;
  } else if (capture.kind === 'procedure_suggest') {
    // 做法（O4）：收下才写进 procedural.json；rule_id 留给撤销
    payload.rule_id = applyProcedure(user.id, capture);
  } else if (isOrganizeKind(capture.kind)) {
    // 整理批次（O2）：合并 / 归档。夜里只提议，这里——你点了收下——才动记忆；
    // 撤销底（prev）存进 payload，undo 照它还原。必须排在末尾那个「当记忆落库」的 else 之前。
    const { prev } = applyOrganize(user.id, capture);
    payload.prev = prev;
  } else if (capture.kind === 'basics_suggest') {
    // 写回基础事实（世界开发方案 G13；MEMORY_LIFE_REDESIGN §6.2「初始化提问的答案 → 基础事实」）：
    // 收下才写进画像，来源等级按这一次是逐条还是批量收下；改之前的那一项存进 payload.prev，撤销照它还原。
    const field = String(payload.field || '');
    if (!BASICS_FIELDS.includes(field)) throw new Error('basics_field_invalid');
    const cur = MemoryFileService.getProfile(user.id)?.core_identity?.basics || {};
    payload.prev = cur[field] === undefined ? null : cur[field];
    payload.prev_source = cur.source?.[field] ?? null;
    MemoryFileService.updateProfile(user.id, { core_identity: { basics: { [field]: payload.value ?? null } } }, {
      actor: 'user', basicsGrade: via === 'batch' ? 'bulk_accepted' : 'self_confirmed',
    });
  } else if (capture.kind === 'period_suggest') {
    // 提议一段时期（世界开发方案 11-26：住过的城、上学的城、现在的阶段、用工形式写回 Gedo 走这里）：收下才成为确认过的时期。
    // 带 target_id 的是给已有的一段补一格（现在只有用工形式）：改之前的值存进 payload.prev_form，撤销照它还原。
    const period = payload.period && typeof payload.period === 'object' ? payload.period : null;
    if (!period) throw new Error('period_invalid');
    if (payload.target_id) {
      const cur = (MemoryFileService.listPeriods(user.id).periods || []).find((p) => p.id === payload.target_id);
      if (!cur) throw new Error('period_not_found');
      payload.prev_form = cur.employment_form ?? null;
      MemoryFileService.savePeriod(user.id, { employment_form: period.employment_form ?? null }, { id: payload.target_id });
      payload.period_id = payload.target_id;
    } else {
      const saved = MemoryFileService.savePeriod(user.id, period);
      payload.period_id = saved?.id ?? null;
      payload.period_created = true;
    }
  } else if (capture.kind === 'event_correction_suggest') {
    // 更正一条情节的年份 / 地点（世界开发方案 §4.5，11-27：沙盘「待核对」里你改的）：收下才改那条情节。
    // 时间精确到年，或到月（12-22）；地点改人生节点上的地点和地点标注；来源等级按逐条 / 批量。改之前的值存进 payload.prev，撤销照它还原。
    const epId = String(payload.episode_id || '');
    const ep = (MemoryFileService.listEpisodes(user.id, { limit: 100000 }) || []).find((e) => e.id === epId);
    if (!ep) throw new Error('episode_not_found');
    payload.prev = {
      event_time: ep.event_time ?? null, place: ep.place ?? null, life_place: ep.life_event?.place ?? null, life_provenance: ep.life_event?.provenance ?? null,
      confirmed_via: ep.confirmed_via ?? null, confirmed_at: ep.confirmed_at ?? null,
    };
    const patch = { confirmed_via: via === 'batch' ? 'batch' : 'single', confirmed_at: new Date().toISOString() };
    if (payload.event_time?.value) patch.event_time = { value: String(payload.event_time.value), precision: payload.event_time.precision === 'month' ? 'month' : 'year', approximate: false };
    if (payload.place) {
      patch.place = { ...payload.place, by: 'you' };                          // 你收下的更正：给世界时不再标「推测」（12-22）
      if (ep.life_event) patch.life_event = { place: payload.place };
    }
    MemoryFileService.setEpisodeFlag(user.id, epId, patch, { op: 'correction' });
  } else if (capture.kind === 'decision_suggest') {
    // 决定（MEMORY_LIFE_REDESIGN_2026-11 §3.7，11-26）：夜里从类型为决定的碎片收拢的、世界复盘交回的，收下才成为一条决定。
    // 新建的那一条的 id 存进 payload.decision_id，撤销照它删
    const decision = payload.decision && typeof payload.decision === 'object' ? payload.decision : null;
    if (!decision) throw new Error('decision_invalid');
    const saved = MemoryFileService.saveDecision(user.id, decision);
    payload.decision_id = saved?.id ?? null;
  } else if (capture.kind === 'entity_suggest') {
    // 建卡建议：创建卡片并把证据碎片回链到卡上（合并式，不清空既有关联）。
    const matchedSuggest = store.matchEntityByName(user.id, payload.name || payload.entity_name || '');
    const createdEntity = matchedSuggest || store.upsertEntity(user.id, {
      entity_type: payload.entity_type || 'person',
      name: payload.name || payload.entity_name || '',
      // 提议时带了和你的关系（世界开发方案 G13：世界里新出现的人）：新建的卡照写；已有的卡不改
      ...(payload.relation ? { relation: String(payload.relation).slice(0, 40) } : {}),
      source: 'auto_suggest',
    });
    payload.entity_id = createdEntity.id;
    // 撤销只删这一次建出来的卡：建议出来之后、收下之前，同名的卡可能已经有了（你手建的、别的建议收下的），
    // 那张卡不归这次收下管。
    payload.entity_created = !matchedSuggest;
    for (const epId of (payload.episode_ids || []).slice(0, ENTITY_SUGGEST_MAX_EVIDENCE)) {
      try { MemoryFileService.setEpisodeFlag(user.id, epId, { add_entity_ids: [createdEntity.id] }); } catch { /* best-effort */ }
    }
    markEntitySummaryDirty(user.id, createdEntity.id);
  } else {
    const content_raw = payload.content || '';
    const type = payload.type || 'important_info';
    const tags = payload.tags || [];
    // 人物行（一分钟搬家的 person，I1）：名字与关系在解析时就拆好了。收下这一刻认出或
    // 建一张人物卡，把这条记忆挂上去——否则「Aiko 是我妻子」进了记忆，图鉴里却没有 Aiko。
    // 撤销不删卡：同一个人往往有好几行，别的行可能已经挂在这张卡上。
    if (payload.person?.name) {
      try {
        const matched = store.matchEntityByName(user.id, payload.person.name);
        const card = matched || store.upsertEntity(user.id, {
          entity_type: 'person',
          name: payload.person.name,
          ...(payload.person.relation ? { relation: payload.person.relation } : {}),
          source: 'auto_suggest',
        });
        if (matched && payload.person.relation && !matched.relation) {
          store.upsertEntity(user.id, { id: matched.id, relation: payload.person.relation });
        }
        if (card?.id) {
          payload.entity_ids = [...new Set([...(Array.isArray(payload.entity_ids) ? payload.entity_ids : []), card.id])];
        }
      } catch (e) {
        // 卡建不上不该拦住这条记忆本身
        console.warn('[inbox] person card for move item failed:', e?.message || e);
      }
    }
    // 这句话是哪天说的（导入的旧聊天 / 搬家清单的 said_at，B4）：当碎片的记下时间——旧聊天里的「下个月搬家」
    // 不该被当成今天刚说的，答题时按它换算相对时间。认不出或在将来的不用（照旧取此刻）。
    const saidMs = Date.parse(payload.said_at || '');
    const saidAt = Number.isFinite(saidMs) && saidMs <= Date.now() ? new Date(saidMs) : null;
    // 确认状态要真（G11、总纲 §17.5「确认时间不能等于生成时间」）：你点「收下」的，记下时间是这句话被记成候选的那一刻
    // （不是你点收下的这一刻），收下的那一刻另记在 confirmed_at（见下面 annotations）。自动收下的照旧取此刻。
    const capturedMs = Date.parse(capture.created_at || '');
    const recordedAt = saidAt || (!auto && Number.isFinite(capturedMs) && capturedMs <= Date.now() ? new Date(capturedMs) : null);
    // v2 B5：双写走 captureMemory 单入口（item ↔ episode 互链；strict：episode 写失败向上抛，
    // capture 不会被标成已物化）。两侧 source 口径本来就不同，分开传。
    const captured = captureMemory({
      store, userId: user.id, type, contentRaw: content_raw, tags,
      ...(recordedAt ? { createdAt: recordedAt.toISOString() } : {}),
      itemSource: capture.source === 'import' ? 'import' : 'auto_extract',
      source: capture.source === 'import' || capture.source_id ? 'import' : 'auto_extract',
      // 来源回链：episode 记住产出它的导入 Source，支撑记忆流「按来源过滤」。
      sourceId: capture.source_id || null,
      // 用户点过「收下」→ inbox_confirm；导入管线自动收下 → import_auto（见函数头）。
      writeOrigin: auto ? 'import_auto' : 'inbox_confirm',
      // 证据随候选带过来：确认之后用户仍要能回看「凭哪句话」。
      evidence: capture.evidence,
      contentStruct: { summary: content_raw.slice(0, 80) },
      reminderDate: payload.reminder_date || null,
      confidence: capture.confidence,
      entityIds: Array.isArray(payload.entity_ids) ? payload.entity_ids : [],
      ...dimensionsFor(payload.dimensions, content_raw, tags),
      // 人生节点与事件时间：抽取时已经算好并存进 payload（conversation.service），
      // 这里只是把它带过物化这一步。payload 没有（旧 capture / 导入管线）就现算一次
      // ——否则「先进收件箱、后确认」的碎片会永远没有节点标注，而同一句话直接
      // 自动收下的却有，同一条信息两个结果。
      // 「昨天」按这句话说出来的那天算（记成候选的那一刻），不按你点收下的今天
      eventTime: payload.event_time || parseEventTimeFromText(content_raw, { now: recordedAt || new Date() }),
      lifeEvent: payload.life_event || classifyLifeEventByRules(content_raw, { tags }),
      // 双时间（信任面 V4 §9）：外部 agent 写「临时住址，下个月到期」时给的那两个
      // 日期，要跟着候选走完确认这一步——否则一条天然有期限的记忆会永远有效，
      // 而用户根本不知道当初还标过期限。
      //
      // `expires_at` 落的是 **`invalid_at`（现实何时不再成立）而不是 `expired_at`
      // （系统何时把它作废）**。两者在 R2 里是不同的轴：写错会让一条要到下个月
      // 才失效的记忆当场作废——而且是静默的，因为 expired_at 有值就是「已作废」。
      validAt: payload.valid_at || null,
      invalidAt: payload.expires_at || null,
      // 抽取 v2 的标注（性质 / 主语 / 地点）：抽取时存进 payload，物化这一步带过去
      // 确认的方式与时间（G11）：自动收下的不记；你点的记逐条还是批量，确认时间单独记（碎片的 created_at 可能是原话的时间）
      annotations: {
        ...episodeAnnotations(payload),
        ...(auto ? {} : { confirmed_via: via === 'batch' ? 'batch' : 'single', confirmed_at: new Date().toISOString() }),
      },
      strict: true,
    });
    // 被遗忘指纹拦下（信任面 V2 §2.3）。只有 auto 这条路会走到：inbox_confirm 不过
    // 遗忘闸。抛而不是交回一个 patch —— 不认识它的调用方会照常把 patch 写回 capture，
    // 把一条什么都没落的候选标成已收下。
    if (captured.dropped === 'forgotten') {
      const e = new Error('capture_forgotten');
      e.code = 'MEMORY_FORGOTTEN';
      throw e;
    }
    const { item, episode: ep } = captured;
    patch.memory_item_id = item.id;
    patch.episode_id = ep.id;
    // 纠正生效（信任面 V2 §4.3）：用户点「收下」的这一刻，被推翻的那几条才退场。
    // 取代不是删除——旧条标 superseded + expired_at，详情页仍查得到「你曾经说过…」。
    const targets = (capture.supersede_targets || []).map((x) => x?.id).filter(Boolean);
    if (capture.intent === 'correction' && targets.length) {
      try {
        const n = applySupersede(user.id, { newEpisodeId: ep.id, targetIds: targets });
        if (n) patch.superseded_count = n;
      } catch (e) {
        // 取代失败不该让确认本身失败：新记忆已经在库里了，旧的多留一会儿是
        // 可恢复的，而把整次确认判失败会让用户以为什么都没发生。
        console.error('[inbox] applySupersede error:', e);
      }
    }
    // 新碎片挂到了卡上 → 相关卡的总结素材变了
    for (const eid of (Array.isArray(payload.entity_ids) ? payload.entity_ids : [])) {
      markEntitySummaryDirty(user.id, eid);
    }
  }
  return patch;
}

/** 还原一条已 materialise 的 capture（undo / undo-batch 共用）。 */
export async function undoCaptureMaterialised(user, capture) {
  if (capture.episode_id) {
    MemoryFileService.deleteEpisode(user.id, capture.episode_id, { actor: 'user' });
    for (const eid of (Array.isArray(capture.payload?.entity_ids) ? capture.payload.entity_ids : [])) {
      markEntitySummaryDirty(user.id, eid);
    }
  }
  if (capture.memory_item_id) store.deleteMemoryItem(user.id, capture.memory_item_id);
  if (capture.task_id) store.deleteTask(user.id, capture.task_id);
  if (capture.kind === 'entity_fact' && capture.payload?.entity_id && capture.payload?.k) {
    // 还原改动的事实：prev 为 null 时表示当时是新增，撤销即删除该键。
    store.upsertEntityFact(user.id, capture.payload.entity_id, {
      k: capture.payload.k,
      v: capture.payload.prev ?? null,
    });
    markEntitySummaryDirty(user.id, capture.payload.entity_id);
  }
  // entity_created 缺省（这个字段之前收下的）照旧删——那时收下几乎都是新建的卡。
  if (capture.kind === 'entity_suggest' && capture.payload?.entity_id && capture.payload.entity_created !== false) {
    store.deleteEntity(user.id, capture.payload.entity_id);
  }
  // 收下的决定：删掉这一次建的那一条
  if (capture.kind === 'decision_suggest' && capture.payload?.decision_id) {
    MemoryFileService.deleteDecision(user.id, capture.payload.decision_id);
  }
  // 提议的时期：新建的那一段删掉；只补了一格的把那一格还原
  if (capture.kind === 'period_suggest' && capture.payload?.period_id) {
    if (capture.payload.period_created) MemoryFileService.deletePeriod(user.id, capture.payload.period_id);
    else MemoryFileService.savePeriod(user.id, { employment_form: capture.payload.prev_form ?? null }, { id: capture.payload.period_id });
  }
  // 更正一条情节：还原成收下之前的事件时间、地点和确认状态
  if (capture.kind === 'event_correction_suggest' && capture.payload?.episode_id && capture.payload?.prev) {
    const prev = capture.payload.prev;
    const patch = { confirmed_via: prev.confirmed_via ?? null, confirmed_at: prev.confirmed_at ?? null };
    if (capture.payload.event_time) patch.event_time = prev.event_time ?? null;
    if (capture.payload.place) {
      patch.place = prev.place ?? null;
      if (prev.life_place !== undefined) patch.life_event = { place: prev.life_place ?? null, ...(prev.life_provenance ? { provenance: prev.life_provenance } : {}) };
    }
    try { MemoryFileService.setEpisodeFlag(user.id, capture.payload.episode_id, patch, { op: 'correction_undo' }); } catch { /* 情节已删：撤销算完成 */ }
  }
  // 写回的基础事实：还原成收下之前的那一项（之前是空的就清空）；来源等级按之前的记
  if (capture.kind === 'basics_suggest' && BASICS_FIELDS.includes(String(capture.payload?.field || ''))) {
    MemoryFileService.updateProfile(user.id, { core_identity: { basics: { [capture.payload.field]: capture.payload.prev ?? null } } }, {
      actor: 'user', basicsGrade: capture.payload.prev_source || 'self_written',
    });
  }
  if (capture.kind === 'preference_suggest' && capture.payload?.pref_key) {
    // 还原：改之前是什么就写回什么；当时是新增（prev 为 null）就删掉这一项。
    // `never` 是清单：撤销时把这一条从清单里摘掉，不动其余几条；收下时它就已在清单里
    // （prev 有值）说明那次收下什么都没改，撤销也就什么都不动。
    const prefs = MemoryFileService.getLifePreferences(user.id);
    const { pref_key: key, pref_value: value, prev } = capture.payload;
    if (key === 'never') {
      const added = prev ? null : findNeverEntry(prefs.never, value);
      if (added) prefs.never = prefs.never.filter(x => x !== added);
    } else if (prev) {
      prefs[key] = prev;
    } else {
      delete prefs[key];
    }
    MemoryFileService.saveLifePreferences(user.id, prefs);
  }
  if (capture.kind === 'record_suggest' && capture.record_id) {
    // 撤销收下＝这条记录从没存在过：链着它的碎片只清链，不标「记录已删」（先清，下面删除时就找不到链了）
    try {
      const rec = await RecordService.get(user.id, capture.record_id);
      if (rec) unlinkRecordEverywhere(user.id, rec, { deleted: false, scan: numericDualWriteEnabled() });
    } catch { /* 清不掉不阻断撤销 */ }
    try { await RecordService.delete(user.id, capture.record_id); } catch { /* 已删则算撤销完成 */ }
  }
  if (capture.kind === 'reply_preference_suggest' && capture.payload?.pref_id) {
    removeReplyPreference(user.id, capture.payload.pref_id);
  }
  if (isOrganizeKind(capture.kind)) undoOrganize(user.id, capture);
  if (capture.kind === 'procedure_suggest') undoProcedure(user.id, capture);
  // 对话里说的「忘掉」（B5）：撤销窗口内改回可见、撤掉指纹；窗口过了已经真删，路由先挡（not_undoable）
  if (capture.kind === FORGET_KIND) undoForget(user, capture);
  // 碎片在开头就删了：候选里的那份正文跟着清（12-15）。放最后——上面几步还要读 payload
  if (capture.episode_id) {
    store.markCapturesForEpisode(user.id, capture.episode_id);
    // 删掉记忆也会把它标成 undone。多记这一笔，对话里那一行才分得清是撤销了还是删掉了（1.0 第 1 批）
    store.updateCapture(user.id, capture.id, { taken_back: true });
  }
}

/**
 * 批量裁决 captures（decide-batch 与收件箱共用）。
 * memory 类逐条过记忆条数配额（ENTITLEMENT_MODE=warn 只记不拦）；
 * 部分失败语义：quota_exceeded / materialise_failed 落 failed[]，其余继续。
 * 来源统计回写；某来源再无 pending 时 review → done。
 */
/**
 * 一分钟搬家收下之后，画像当场更新。
 *
 * 画像（身份 / 语义层）只由固化来改：夜间任务或手动「一键梳理」。刚从别家 AI 搬来几十条的人，
 * 画像要等到第二天才有东西——「复制给 ChatGPT」拿到的是一段空白，对外接入读到的画像也是空的。
 * 这里在收下之后补跑一次夜间档固化（它本来就只处理还没固化过的碎片）。同一个人同时只跑一次；
 * 以这个人的身份跑，拒绝过第三方 AI 共享的人照样在出站口被拦下。不计费：与夜间任务同一性质。
 * 暂停了记忆的不补（这一趟会读旧的）：收下的几条照存，恢复以后的那一晚一起整理。下面猜建卡那一趟一样。
 */
/** 这两趟也记在他名下，注销时等它收完尾。这一层够不着登记处，起进程的那一方递进来；没递就不记。*/
let trackWork = (_userId, work) => work;
export function setWorkTracker(track) { trackWork = track; }
const profileRefreshInFlight = new Set();
/** 分段收的一批还没收完，欠着一次。 */
const profileRefreshOwed = new Set();
function scheduleProfileRefresh(userId) {
  if (!userId || profileRefreshInFlight.has(userId)) return;
  profileRefreshInFlight.add(userId);
  const timer = setTimeout(() => {
    trackWork(userId, runAsUser(userId, async () => {
      if (isMemoryPaused(userId)) return;
      const { consolidate } = await import('./consolidation.service.mjs');
      await consolidate(userId, { level: 'nightly' });
    })
      .catch((e) => console.warn('[inbox] profile refresh after move failed:', e?.message || e))
      .finally(() => profileRefreshInFlight.delete(userId)));
  }, 0);
  timer.unref?.();
}

/**
 * 导入的候选收下之后，当场跑一次图鉴建卡建议。
 *
 * 建卡建议原本只在夜间整理里跑，一晚只看最新 30 条没整理过的碎片：一次导入收下几十条，
 * 猫咪「妹妹」在里面出现了十几次，图鉴里却要等到第二天才可能问一句（10-24 用户反馈）。
 * 只跑建卡建议，不碰画像、不标「已整理」。逐条点收下的人会连着触发好几次：从第一次起攒一会儿，
 * 一并跑一次。等待时长可由 ENTITY_SUGGEST_DEBOUNCE_MS 覆盖（测试给 0）。
 */
const entitySuggestQueue = new Map(); // userId → Set<episodeId>
function scheduleEntitySuggest(userId, episodeIds) {
  if (!userId || episodeIds.length === 0) return;
  const queued = entitySuggestQueue.get(userId);
  if (queued) { for (const id of episodeIds) queued.add(id); return; }
  const ids = new Set(episodeIds);
  entitySuggestQueue.set(userId, ids);
  const raw = Number(process.env.ENTITY_SUGGEST_DEBOUNCE_MS);
  const delay = Number.isFinite(raw) && raw >= 0 ? raw : 20_000;
  const timer = setTimeout(() => {
    entitySuggestQueue.delete(userId);
    trackWork(userId, runAsUser(userId, async () => {
      if (isMemoryPaused(userId)) return;
      const { suggestEntitiesForEpisodeIds } = await import('./consolidation.service.mjs');
      await suggestEntitiesForEpisodeIds(userId, [...ids]);
    }).catch((e) => console.warn('[inbox] entity suggest after import failed:', e?.message || e)));
  }, delay);
  timer.unref?.();
}

// ── 决定的候选（MEMORY_LIFE_REDESIGN_2026-11 §3.7 / §4.2 第 5 条「收拢决定」，11-26）───────────────────────────
// 夜里那一趟：类型为决定的碎片还没成为一条决定的，收拢成「决定」候选进待确认（kind decision_suggest），收下才写。
// 不调模型：选了什么照碎片原话（截到 160 字），当时在选什么、没选的有哪些留给你收下后补。
// 同一条碎片只提一次——候选不管你收下、没收还是过期了都算提过；已经挂在某条决定上的不提。一个人一晚最多提 20 条（新的在前）。
const DECISION_WORD = { zh: '决定', en: 'Decision', ja: '決めたこと' };
export function collectDecisionCandidates(userId, { limit = 20 } = {}) {
  const linked = new Set((MemoryFileService.listDecisions(userId)?.decisions || []).flatMap((d) => d.episode_ids || []));
  const proposed = new Set((store.listCaptures(userId, { kind: 'decision_suggest', limit: 5000, maxAgeDays: 36500 }) || [])
    .flatMap((c) => c.payload?.decision?.episode_ids || []));
  const eps = (MemoryFileService.listEpisodes(userId, { limit: 100000 }) || [])
    .filter((ep) => ep?.type === 'decision' && ep.status !== 'provisional' && !ep.superseded_by && !linked.has(ep.id) && !proposed.has(ep.id)
      && String(ep.content_raw || '').trim() && !isSealedPlaceholder(ep.content_raw))
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .slice(0, limit);
  const word = DECISION_WORD[langOf(userId)] || DECISION_WORD.en;
  let n = 0;
  for (const ep of eps) {
    const chosen = String(ep.content_raw).trim().slice(0, 160);
    const decision = {
      question: '', chosen, alternatives: [],
      decided_at: ep.event_time?.value ? { value: ep.event_time.value, precision: ep.event_time.precision ?? null } : null,
      dimensions: Array.isArray(ep.dimensions) ? ep.dimensions : [],
      leads_to: [], episode_ids: [ep.id], source: 'chat',
    };
    store.createCapture(userId, {
      kind: 'decision_suggest', status: 'pending', source: 'organizer', confidence: 0.6, importance: 'normal',
      payload: { decision, content: `${word} · ${chosen}`, episode_ids: [ep.id] },
    });
    n += 1;
  }
  return { proposed: n };
}

/**
 * `batchId`（1.0 界面「等你确认」的整批收）：这一次收下的、去掉的候选都带上批号，整批撤销按它找（ops/waiting.mjs 的 ofBatch）。
 * 已经在用（provisional）的不带——撤销会把在用的那条删掉，不给整批撤。`batch` 说明这是整批里切出来的一段
 * （切着做），免得最后剩一条时被记成逐条看过。`more` 说后面还有几段：搬家清单收完补跑一次画像，等最后一段再跑，
 * 不在第一段收完就开跑（它看不见后面几段，还会一段跑一次）。三样都不给，和以前一字不差。
 */
export async function processCaptureDecisions(user, decisions, { batchId = null, batch = false, more = false } = {}) {
  const warnMode = process.env.ENTITLEMENT_MODE === 'warn';
  let moveAccepted = 0;
  const importedEpisodeIds = [];
  const confirmed = [];
  const rejected = [];
  const failed = [];
  const bySource = new Map(); // source_id → { accepted, rejected }
  const bump = (sourceId, key) => {
    if (!sourceId) return;
    if (!bySource.has(sourceId)) bySource.set(sourceId, { accepted: 0, rejected: 0 });
    bySource.get(sourceId)[key] += 1;
  };
  /**
   * 处置遥测：**按来路记全部**，不只记复盘。
   * 拒绝率只有对照才有意义 —— 「复盘 38%」单看是个没有刻度的数字，要知道单轮是
   * 12% 还是 35% 才判得出该不该收紧提示词。记的是三个枚举，没有一个字是内容。
   */
  const track = (capture, decision) => {
    trackSkillEvent(user.id, 'capture_decided', {
      source: capture.source || 'auto_extract',
      kind: capture.kind || 'memory',
      decision,
    });
  };
  // 一次请求里收下不止一条＝批量收下（G11）：卡上单点「收下」、单条 decide 都是一条；「全收下」「收下所选（n）」是批量。
  // 批里这一条你改过再收的，算逐条看过（改字就是看过了）。
  const isBatch = batch || decisions.filter((d) => d?.decision === 'approve').length > 1;
  const viaOf = (d) => (isBatch && !(d?.edits && typeof d.edits === 'object' && Object.keys(d.edits).length) ? 'batch' : 'single');
  for (const d of decisions) {
    const capture = store.getCapture(user.id, String(d?.id || ''));
    if (!capture) { failed.push({ id: d?.id || null, error: 'not_found' }); continue; }
    // provisional 也能在这里被处置（信任面 V2 §4.4）：它已经在库里，用户做的是
    // 「转正」或「驳回」——驳回要把已经落库的那条也撤掉，否则 AI 还在用一条用户
    // 刚说不要的记忆。
    const isProvisional = capture.status === 'provisional';
    if (capture.status !== 'pending' && !isProvisional) {
      failed.push({ id: capture.id, error: 'already_decided' });
      continue;
    }
    if (d?.decision !== 'approve') {
      if (isProvisional) {
        // 驳回一条已入库的未确认记忆 = 撤销它（反向硬删两轨），与「已自动收下」
        // 的撤销走同一条通路。
        try { await undoCaptureMaterialised(user, capture); } catch (e) {
          console.error('[inbox] provisional reject undo error:', e);
        }
      }
      store.updateCapture(user.id, capture.id, { status: 'rejected', decided_at: new Date().toISOString(), ...(batchId && !isProvisional ? { decided_batch: batchId } : {}) });
      rejected.push(capture.id);
      bump(capture.source_id, 'rejected');
      track(capture, 'rejected');
      continue;
    }
    if (isProvisional) {
      // 转正：记忆已经在库里，只要把它的权威从「未确认」升到「我确认的」，
      // 并把 capture 标 confirmed。不重新物化——那会写出第二条一模一样的记忆。
      try {
        if (capture.episode_id) {
          MemoryFileService.setEpisodeFlag(user.id, capture.episode_id, {
            status: 'active', authority: 'user_confirmed',
            confirmed_via: viaOf(d), confirmed_at: new Date().toISOString(),
            // 分级存储（§4.3）：用户点了「转正」，冷藏的回到活跃层（核心层由夜间重算按显著度判）
            ...(capture.tier === 'cold' ? { tier: 'active' } : {}),
            cold_at: null, // 近况层的「到期转冷」一并撤掉（碎片可能已按 cold_at 读作冷藏，而候选上记的还是 active）
          }, { actor: 'user' });
        }
        store.updateCapture(user.id, capture.id, { status: 'confirmed', decided_at: new Date().toISOString() });
        confirmed.push(capture.id);
        bump(capture.source_id, 'accepted');
        track(capture, 'accepted');
        if (capture.source_id && capture.episode_id) importedEpisodeIds.push(capture.episode_id);
      } catch (e) {
        console.error('[inbox] provisional promote error:', e);
        failed.push({ id: capture.id, error: 'materialise_failed', detail: e.message });
      }
      continue;
    }
    if (!capture.kind || capture.kind === 'memory') {
      const gate = billing.checkEntitlement(user.id, 'memory');
      if (gate && !warnMode) { failed.push({ id: capture.id, error: 'quota_exceeded', quota: gate }); continue; }
    }
    try {
      const patch = await approveCaptureWithEdits(user, capture, d?.edits, { via: viaOf(d) });
      store.updateCapture(user.id, capture.id, batchId ? { ...patch, decided_batch: batchId } : patch);
      confirmed.push(capture.id);
      bump(capture.source_id, 'accepted');
      track(capture, 'accepted');
      // 搬家清单里进了记忆的那几类（回复偏好不进记忆，不必为它重跑画像）
      if (capture.payload?.category && capture.kind === 'memory') moveAccepted += 1;
      if (capture.source_id && patch.episode_id) importedEpisodeIds.push(patch.episode_id);
    } catch (e) {
      console.error('[inbox] capture batch materialise error:', e);
      failed.push({ id: capture.id, error: 'materialise_failed', detail: e.message });
    }
  }
  for (const [sourceId, delta] of bySource) {
    const meta = SourceStore.getSource(user.id, sourceId);
    if (!meta) continue;
    const stillPending = store.listCaptures(user.id, { sourceId, status: 'pending', limit: 1 }).length > 0;
    SourceStore.updateSource(user.id, sourceId, {
      stats: {
        accepted: (meta.stats?.accepted || 0) + delta.accepted,
        rejected: (meta.stats?.rejected || 0) + delta.rejected,
      },
      ...(meta.status === 'review' && !stillPending ? { status: 'done' } : {}),
    });
  }
  if (moveAccepted > 0) profileRefreshOwed.add(user.id);
  if (!more && profileRefreshOwed.delete(user.id)) scheduleProfileRefresh(user.id);
  scheduleEntitySuggest(user.id, importedEpisodeIds);
  return { confirmed, rejected, failed };
}

/**
 * 批量撤销：按显式 ids、「来源 + decided_at 时间窗」或 `turn_id` 筛选已收下
 * （saved/confirmed）的 captures 逐条还原（自动收下/大导入误收的后悔药）。
 *
 * `turnId` 这条选择器是给**会话级复盘**用的：一次复盘直落的若干条共用一个 turn_id，用户在收件箱看到的是「已自动
 * 收下 N 条（可撤销）」一整组，撤就该整组撤。时间窗那条选择器在这里用不上 ——
 * 自动收下的候选 `decided_at` 是 null（没人做过决定），按时间窗一条都筛不到。
 *
 * **按来源 / turn 撤只撤自动收下的（saved），不碰你亲手点过「收下」的（confirmed）。**
 * 两个选择器唯一的界面入口是「已自动收下 N 条（可撤销）」，N 只数 saved、只数近
 * 7 天（见 buildInboxSnapshot）；曾经这里收的是 saved || confirmed、不限时间，于是
 * 同一来源里你逐条确认过的、以及 7 天前的，会被一键连带删掉——按钮上写的是 N，
 * 实际删的比 N 多。现在不传时间窗时按摘要同一个窗口取，撤的就是看见的那 N 条。
 * 要整批撤一次导入（含已确认的）得显式传 `includeConfirmed`；显式 ids 是你自己挑的，不受这条限制。
 * 夜间整理批次（organize_*）按 run_id 撤时例外：那一批本来就是你逐项收下的，撤的正是这些。
 */
export async function undoCapturesBatch(user, { ids, sourceId, turnId, since, until, includeConfirmed = false, limit = 200 } = {}) {
  const cap = Math.min(Number(limit) || 200, 500);
  // 夜间整理批次（organize_*，AMR O2）例外：那一批是你逐项点过「收下」的提议，「撤销整批」本来就是要撤
  // 这些已确认的——按 turn_id（＝run_id）撤时连 confirmed 一起撤，否则整批撤什么也撤不掉。
  const batchUndoable = (c) => c.status === 'saved'
    || ((includeConfirmed === true || isOrganizeKind(c.kind)) && c.status === 'confirmed');
  let targets = [];
  if (Array.isArray(ids) && ids.length) {
    targets = ids.slice(0, cap)
      .map((id) => store.getCapture(user.id, String(id)))
      .filter(Boolean);
  } else if (turnId) {
    targets = store.listCapturesOfTurn(user.id, String(turnId))
      .filter(batchUndoable)
      .slice(0, cap);
  } else if (sourceId || since || until) {
    const from = since || (sourceId && !until ? autoSavedWindowStart() : null);
    targets = store.listCaptures(user.id, { limit: 100000 })
      .filter((c) => batchUndoable(c)
        && (!sourceId || c.source_id === sourceId)
        && (!from || String(c.decided_at || '') >= String(from))
        && (!until || String(c.decided_at || '') <= String(until)))
      .slice(0, cap);
  } else {
    return { error: 'no_selector' };
  }
  const undone = [];
  const failed = [];
  for (const capture of targets) {
    // 「忘掉」回执（B5）过了撤销窗口就不能再撤：否则回执标了 undone、记忆却没回来，夜里也不会再删
    if ((capture.status !== 'saved' && capture.status !== 'confirmed') || (capture.kind === FORGET_KIND && !forgetUndoable(capture))) {
      failed.push({ id: capture.id, error: 'not_undoable' });
      continue;
    }
    try {
      await undoCaptureMaterialised(user, capture);
      store.updateCapture(user.id, capture.id, { status: 'undone', decided_at: new Date().toISOString() });
      undone.push(capture.id);
    } catch (e) {
      console.error('[inbox] capture undo-batch error:', e);
      failed.push({ id: capture.id, error: 'undo_failed', detail: e.message });
    }
  }
  return { undone, failed };
}

// ── 「等你确认」里的撤销：退回原处──────────────────

/** 收下的时候往候选里添的那几格（撤销的底、新建出来的编号）：退回去以后不该还带着。 */
const ADDED_ON_ACCEPT = Object.freeze({
  entity_fact: ['prev'], entity_suggest: ['entity_id', 'entity_created'], preference_suggest: ['prev'], reply_preference_suggest: ['pref_id'], procedure_suggest: ['rule_id'],
  basics_suggest: ['prev', 'prev_source'], period_suggest: ['period_id', 'period_created', 'prev_form'], event_correction_suggest: ['prev'], decision_suggest: ['decision_id'],
  organize_merge: ['prev'], organize_archive: ['prev'],
});
/** 收下之前的那份正文：你改过的几格换回原文，收下时添的去掉。 */
function asProposed(c) {
  const { before_edit: was = {}, ...payload } = c.payload || {};
  const added = ADDED_ON_ACCEPT[c.kind] || [];
  return Object.fromEntries(Object.entries({ ...payload, ...was }).filter(([k, v]) => !added.includes(k) && !(v === null && Object.hasOwn(was, k))));
}
/** 候选行上说「落成了哪一条」「几时、哪一批定的」的那几格。 */
const DECIDED_KEYS = ['status', 'payload', 'episode_id', 'memory_item_id', 'task_id', 'record_id', 'decided_at', 'decided_batch'];

/** 收下这条纠正时退场的旧说法，恢复成在用的。只认确实被它取代的；原来就没确认过的，回到没确认。 */
export function reviveReplaced(userId, capture) {
  const ids = new Set(capture.intent === 'correction' ? (capture.supersede_targets || []).map((t) => t?.id).filter(Boolean) : []);
  if (!ids.size || !capture.episode_id) return;
  const unconfirmed = new Set(store.listCaptures(userId, { status: 'provisional', limit: 100000, maxAgeDays: 36500 }).map((c) => c.episode_id));
  for (const ep of MemoryFileService.listEpisodes(userId, { limit: 100000, includeSuperseded: true, includeExcluded: true })) {
    if (!ids.has(ep.id) || ep.superseded_by !== capture.episode_id) continue;
    MemoryFileService.setEpisodeFlag(userId, ep.id, { status: unconfirmed.has(ep.id) ? 'provisional' : 'active', superseded_by: null, expired_at: null }, { actor: 'user', op: 'restore' });
  }
}

/**
 * 把处理过的候选放回待确认，可以再答一遍：收下的先撤掉落下的东西，没要的直接放回。原话、来路、风险提示都还在，
 * 你改过的字也退回改之前的，期限照原来那条算——和没答过一样。
 * 老接口的撤销（undoCapturesBatch、/v1/me/captures/:id/undo）照旧是撤了就不再记着，这里不改它们。比它们多做的四件：
 *   · 先把候选和落下的那条断开、改回待确认，再去撤——情节一删，还连着它的候选正文会被清掉，就退不回来了；
 *   · 它取代过的旧说法一起恢复，不然新旧两条都不在了；
 *   · 出处的原话放回原文检索（删情节会把它藏起来）；
 *   · 收下待办时撞上同名、原样交回来的那一条是你自己的，不删。
 * 过了期限的不放回（放回去也是马上过期），照旧算撤了，`restored` 里没有它。
 *
 * 哪几条能放回、按什么先后，调用方定（ops/waiting.mjs 的 canPutBack、undoEach）。
 */
export async function putCapturesBack(user, ids) {
  const undone = [];
  const restored = [];
  const failed = [];
  const bySource = new Map(); // source_id → { accepted, rejected, back }
  for (const id of ids) {
    const row = store.getCapture(user.id, id);
    if (!['confirmed', 'rejected'].includes(row?.status) || row.scrubbed_at) continue; // 现取现看：别的设备可能也在撤这一批
    const before = structuredClone(row); // 旧树的 store 交的是活引用，下面一改它就跟着变
    const now = new Date().toISOString();
    const late = expiresAt(before) <= now;
    const accepted = before.status === 'confirmed';
    // task_id 等撤完再去掉：新树的 store 删待办时靠它找是哪条候选；「撤销过」那一笔也是撤的时候才记上的
    const back = {
      status: 'pending', payload: asProposed(before), episode_id: null, memory_item_id: null,
      ...(before.kind === 'record_suggest' ? { record_id: null } : {}), decided_at: null, decided_batch: null,
    };
    if (!late) store.updateCapture(user.id, before.id, back);
    if (accepted) {
      const task = before.task_id ? store.getTask(user.id, before.task_id) : null;
      const mine = Boolean(task) && String(task.created_at || '') < String(before.decided_at || '');
      try {
        await undoCaptureMaterialised(user, mine ? { ...before, task_id: null } : before);
        reviveReplaced(user.id, before);
        if (!late && before.episode_id) unhideRawSources(user.id, before.episode_id, { onlyReason: 'deleted' });
      } catch (e) {
        console.error('[inbox] put back error:', e);
        if (!late) store.updateCapture(user.id, before.id, Object.fromEntries(DECIDED_KEYS.map((k) => [k, before[k] ?? null])));
        failed.push({ id: before.id, error: 'undo_failed', detail: e.message });
        continue;
      }
    }
    if (late) store.updateCapture(user.id, before.id, accepted ? { status: 'undone', decided_at: now } : { decided_batch: null });
    else if (accepted) store.updateCapture(user.id, before.id, { task_id: null, taken_back: null });
    undone.push(before.id);
    if (!late) restored.push(before.id);
    if (!before.source_id) continue;
    const n = bySource.get(before.source_id) || { accepted: 0, rejected: 0, back: 0 };
    // 收下、不要的条数是按批裁决时记上的，只退那些
    if (before.decided_batch) n[accepted ? 'accepted' : 'rejected'] += 1;
    if (!late) n.back += 1;
    bySource.set(before.source_id, n);
  }
  // 同一批里新建的卡也撤掉了：放回去的别再指着它。再收下时按名字重新找，没有就再建
  const cardGone = (id) => !store.getEntity(user.id, id);
  for (const id of restored) {
    const p = store.getCapture(user.id, id).payload;
    if (p.entity_id && cardGone(p.entity_id)) store.updateCapture(user.id, id, { payload: { ...p, entity_id: null } });
    else if (Array.isArray(p.entity_ids) && p.entity_ids.some(cardGone)) store.updateCapture(user.id, id, { payload: { ...p, entity_ids: p.entity_ids.filter((x) => !cardGone(x)) } });
  }
  for (const [sourceId, n] of bySource) {
    const meta = SourceStore.getSource(user.id, sourceId);
    if (!meta) continue;
    SourceStore.updateSource(user.id, sourceId, {
      stats: { accepted: Math.max(0, (meta.stats?.accepted || 0) - n.accepted), rejected: Math.max(0, (meta.stats?.rejected || 0) - n.rejected) },
      ...(n.back && meta.status === 'done' ? { status: 'review' } : {}),
    });
  }
  return { undone, restored, failed };
}

/**
 * 统一收件箱快照：pendingCaptures（来源候选/聊天发现）+ 画像冲突聚合为
 * InboxItem，计数在服务端全量算（不受路由 200 条硬顶影响）。
 * origin: import（有 source_id）| chat（对话捕获）| consolidation（画像变更）。
 */
// 候选过期时钟（与 store 层一致）：聊天候选 14 天读时机会式过期，
// 导入候选豁免后由 janitor 90 天兜底（store.mjs _expireStaleCaptures / expireImportCaptures）。
const CHAT_EXPIRE_DAYS = 14;
const IMPORT_EXPIRE_DAYS = 90;
const AUTO_SAVED_WINDOW_DAYS = 7;

/** 「已自动收下 N 条」摘要与按来源撤销共用的窗口起点（两边口径必须一致）。 */
function autoSavedWindowStart() {
  return new Date(Date.now() - AUTO_SAVED_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

function expiresAt(capture) {
  const created = new Date(capture.created_at || Date.now()).getTime();
  const days = capture.source_id ? IMPORT_EXPIRE_DAYS : CHAT_EXPIRE_DAYS;
  return new Date(created + days * 24 * 60 * 60 * 1000).toISOString();
}

export function buildInboxSnapshot(user, { itemsLimit = 200 } = {}) {
  // 过期候选转冷藏（分级存储 §4.3，拍板第 7 条）：用户打开收件箱时顺手清一遍；开关关着时什么都不做。
  try { convertExpiredCaptures(user.id, { store }); } catch (e) { console.warn('[inbox] expired→cold failed:', e?.message || e); }
  const pending = store.listCaptures(user.id, { status: 'pending', limit: 100000 });
  // 未确认（信任面 V2 §4.4，归集 R1 第二路）：已经在库里、已经能被检索、注入时
  // 带「未经确认」标注，但用户还没点过头。它们与 pending 是**两回事**——
  // pending 是「还没进来」，provisional 是「进来了但没过审」，所以分组而不是混在一起。
  // 分级存储（§4.3）：对话里按路由表落成 provisional 的 normal / 低分件带 `inbox:false`——它们不是「等你点头」，
  // 是「已分层保留、用则确认」，收件箱不显示；记忆页的「未确认 / 冷藏」筛选是它们的把手。
  // 旧的 .gmp 导入 provisional 候选没有这个字段，照旧显示。
  const provisional = store.listCaptures(user.id, { status: 'provisional', limit: 100000, maxAgeDays: 36500 })
    .filter((c) => c.inbox !== false);
  const conflicts = getPendingConflicts(user.id);

  // 纠正候选「将取代哪条」（NOWLEDGE R3-a，信任面方案 §4.3 写了、客户端从没画过）：收下的那一刻
  // 旧条才退场，用户却看不见要退场的是哪条——等于盲批。只在真有纠正候选时才整库读一次。
  const withTargets = pending.filter((c) => c.intent === 'correction' && Array.isArray(c.supersede_targets) && c.supersede_targets.length);
  const liveById = withTargets.length
    ? new Map(MemoryFileService.listEpisodes(user.id, { limit: 100000, includeSuperseded: true, includeExcluded: true }).map((ep) => [ep.id, ep]))
    : null;
  const supersedesOf = (c) => {
    if (!liveById || c.intent !== 'correction') return null;
    const rows = (c.supersede_targets || []).map((t) => {
      const ep = t?.id ? liveById.get(t.id) : null;
      // 已经不在了、或者已经被别的取代过：收下时也不会再动它，就不摆出来吓人
      if (!ep || (ep.status && !['active', 'provisional'].includes(ep.status))) return null;
      const ev = Array.isArray(ep.evidence) ? ep.evidence.find((e) => e?.excerpt) : null;
      return {
        id: ep.id,
        excerpt: String(ep.content_raw || t.content || '').slice(0, 160),
        created_at: ep.created_at || t.created_at || null,
        ...(ev ? { evidence_excerpt: String(ev.excerpt).slice(0, 120) } : {}),
      };
    }).filter(Boolean);
    return rows.length ? rows : null;
  };

  const captureItems = [...pending, ...provisional].map((c) => ({
    id: c.id,
    // provisional 自成一组：它在界面上要有自己的说法（「AI 已经在用，你还没确认」），
    // 混进 import/chat 会让用户以为它们还没生效。
    // 复盘自成一组：它没有 source_id，
    // 不分出来就会混进 chat，用户看到的是「刚才那句话抽的」——而它其实来自昨晚
    // 那段对话。分清来源是这个面板存在的理由之一。
    origin: c.status === 'provisional' ? 'provisional'
      : c.source_id ? 'import'
        : c.source === 'review' ? 'review'
          // 别的 AI 写回 / 提来的（MCP、A2A，或带着接收门结论的）：不再混进「与智伴的聊天」（AGENT_INFRA §6.5）。
          // 老客户端不认这个值时落回聊天那一组，与今天一样。
          : (c.source === 'mcp' || c.source === 'a2a' || c.gate) ? 'agent'
            // Gedo 分身世界带回来的洞察（回程口 propose）：自成一组，老客户端不认时落回聊天那一组
            : c.source === 'world' ? 'world'
            // 夜间整理批次（O2）：不是谁说了什么，是整理器的提议，自成一组；同一批共用 run_id
            : c.source === 'organizer' ? 'organize'
            // 办完的目标（MEMORY_LIFE_REDESIGN_2026-11 §3.5.1）：任务模块在目标标完成时提的人生事件，自成一组；
            // 老客户端不认这个值时落回聊天那一组
            : c.source === 'goal' ? 'goal'
              : 'chat',
    // 来自哪个 AI（接收门记下的来源；令牌名或授权时登记的客户端名）与门给的风险提示（固定文案的键，不是模型写的理由）
    ...(c.gate?.source ? { agent: { type: c.gate.source.type || null, label: c.gate.source.label || null, host: c.gate.source.host || null } } : {}),
    ...(c.gate?.risk ? { gate_risk: c.gate.risk } : {}),
    kind: c.kind || 'memory',
    source_id: c.source_id || null,
    confidence: typeof c.confidence === 'number' ? c.confidence : null,
    confidence_band: bandOf(c),
    // 重要度（信任面 V1 §6.4）：core/high 决定它会不会绕过队列直落，用户在确认
    // 时看得见这一档，才知道自己在给什么开绿灯。
    importance: c.importance || 'normal',
    created_at: c.created_at,
    expires_at: expiresAt(c),
    candidate: captureToCandidate(c, langOf(user.id)),
    ...(supersedesOf(c) ? { supersedes: supersedesOf(c) } : {}),
  }));
  const conflictItems = conflicts.map((c) => ({
    id: `conflict_${c.id}`,
    origin: 'consolidation',
    kind: 'profile_change',
    source_id: null,
    confidence: null,
    created_at: c.detected_at || null,
    conflict: {
      id: c.id,
      field: c.field,
      old_value: c.old_value,
      new_value: c.new_value,
      old_evidence: c.old_evidence || null,
      new_evidence: c.new_evidence || null,
    },
  }));

  const items = [...captureItems, ...conflictItems]
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));

  const bySourceCount = new Map();
  for (const it of captureItems) {
    if (it.source_id) bySourceCount.set(it.source_id, (bySourceCount.get(it.source_id) || 0) + 1);
  }
  const by_source = [...bySourceCount.entries()].map(([sourceId, count]) => ({
    source_id: sourceId,
    name: SourceStore.getSource(user.id, sourceId)?.title || null, // Source 元数据字段是 title
    count,
  }));

  const counts = {
    total: items.length,
    import: captureItems.filter(i => i.origin === 'import').length,
    chat: captureItems.filter(i => i.origin === 'chat').length,
    review: captureItems.filter(i => i.origin === 'review').length,
    agent: captureItems.filter(i => i.origin === 'agent').length,
    provisional: captureItems.filter(i => i.origin === 'provisional').length,
    organize: captureItems.filter(i => i.origin === 'organize').length,
    consolidation: conflictItems.length,
    // 有导入在跑时前端把 badge 轮询提到 2.5s（边导边涨），否则静默
    active_sources: SourceStore.listSources(user.id)
      .filter((m) => ['queued', 'fetching', 'parsing', 'extracting'].includes(m.status)).length,
    by_source,
  };

  // 「已自动收下 N 条（可撤销）」摘要：近 7 天导入管线自动收下（saved）的
  // captures 按来源分组，供收件箱摘要行 + 一键撤销（undo-batch by source_id）。
  const windowStart = autoSavedWindowStart();
  const savedAll = store.listCaptures(user.id, { status: 'saved', limit: 100000 });
  const savedRecent = savedAll.filter((c) => c.source_id && String(c.decided_at || '') >= windowStart);
  const autoBySource = new Map();
  for (const c of savedRecent) {
    const entry = autoBySource.get(c.source_id) || { count: 0, latest_decided_at: '' };
    entry.count += 1;
    if (String(c.decided_at || '') > entry.latest_decided_at) entry.latest_decided_at = c.decided_at;
    autoBySource.set(c.source_id, entry);
  }
  const auto_saved = [...autoBySource.entries()].map(([sourceId, v]) => ({
    source_id: sourceId,
    name: SourceStore.getSource(user.id, sourceId)?.title || null,
    count: v.count,
    latest_decided_at: v.latest_decided_at || null,
  }));

  // 复盘那一组单列（§3.4）：它没有 source_id，按 `turn_id` 成组 —— 一次复盘一组，
  // 撤就整组撤（undo-batch 的 turn_id 选择器）。
  // **筛的是 created_at 不是 decided_at**：自动收下的候选从来没有人做过决定，
  // decided_at 恒为 null，上面那条时间窗对它一条都筛不到。
  const autoByTurn = new Map();
  for (const c of savedAll) {
    if (c.source !== 'review' || !c.turn_id) continue;
    if (String(c.created_at || '') < windowStart) continue;
    const entry = autoByTurn.get(c.turn_id)
      || { count: 0, latest_at: '', conversation_id: c.conversation_id || null };
    entry.count += 1;
    if (String(c.created_at || '') > entry.latest_at) entry.latest_at = c.created_at;
    autoByTurn.set(c.turn_id, entry);
  }
  const auto_saved_review = [...autoByTurn.entries()]
    .map(([turnId, v]) => ({
      turn_id: turnId, conversation_id: v.conversation_id, count: v.count, latest_at: v.latest_at || null,
    }))
    .sort((a, b) => String(b.latest_at || '').localeCompare(String(a.latest_at || '')));

  // 去重 B4：夜里自动合并的一字不差的副本（organize_merge、payload.auto、status saved）——按那一晚（turn_id＝run_id）成组，
  // 收件箱里一行「夜里把 N 组完全相同的副本合成了一条 · 撤销」，撤走现成的整批撤（undo-batch 的 turn_id 选择器）
  const autoMergeByRun = new Map();
  for (const c of savedAll) {
    if (c.kind !== 'organize_merge' || !c.payload?.auto || !c.turn_id) continue;
    if (String(c.created_at || '') < windowStart) continue;
    const entry = autoMergeByRun.get(c.turn_id) || { count: 0, copies: 0, latest_at: '' };
    entry.count += 1;
    entry.copies += Array.isArray(c.payload.drops) ? c.payload.drops.length : 1;
    if (String(c.created_at || '') > entry.latest_at) entry.latest_at = c.created_at;
    autoMergeByRun.set(c.turn_id, entry);
  }
  const auto_merged = [...autoMergeByRun.entries()]
    .map(([turnId, v]) => ({ turn_id: turnId, count: v.count, copies: v.copies, latest_at: v.latest_at || null }))
    .sort((a, b) => String(b.latest_at || '').localeCompare(String(a.latest_at || '')));

  return { counts, items: items.slice(0, itemsLimit), auto_saved, auto_saved_review, auto_merged };
}

/**
 * 收件箱批量裁决：id 可为 capture id 或 conflict_<id>。
 * conflict approve = 采用新值写画像（可用 edits.resolved_value 覆盖），
 * reject = 保留原值；capture 走 processCaptureDecisions（含配额门）。
 */
export async function decideInboxBatch(user, decisions, opts = {}) {
  const conflictDecisions = decisions.filter((d) => String(d?.id || '').startsWith('conflict_'));
  const captureDecisions = decisions.filter((d) => !String(d?.id || '').startsWith('conflict_'));

  const conflicts = { applied: [], kept: [], failed: [] };
  if (conflictDecisions.length) {
    const all = MemoryFileService.getConflicts(user.id);
    for (const d of conflictDecisions) {
      const conflictId = String(d.id).slice('conflict_'.length);
      const conflict = all.find((c) => c.id === conflictId);
      if (!conflict) { conflicts.failed.push({ id: d.id, error: 'not_found' }); continue; }
      try {
        if (d.decision === 'approve') {
          const resolvedValue = d.edits?.resolved_value ?? conflict.new_value;
          MemoryFileService.resolveConflict(user.id, conflictId, {
            resolution: 'accept_new',
            resolved_value: resolvedValue,
            reasoning: 'User inbox decision',
          });
          MemoryFileService.applyConflictResolution(user.id, conflict.field, resolvedValue, { hidden: hiddenPeople(store.listCardsAndKept(user.id)) });
          conflicts.applied.push(d.id);
        } else {
          MemoryFileService.resolveConflict(user.id, conflictId, {
            resolution: 'keep_old',
            reasoning: 'User inbox decision',
          });
          conflicts.kept.push(d.id);
        }
      } catch (e) {
        console.error('[inbox] conflict decide error:', e);
        conflicts.failed.push({ id: d.id, error: 'resolve_failed', detail: e.message });
      }
    }
  }

  const captureResult = captureDecisions.length
    ? await processCaptureDecisions(user, captureDecisions, opts)
    : { confirmed: [], rejected: [], failed: [] };

  return { ...captureResult, conflicts };
}
