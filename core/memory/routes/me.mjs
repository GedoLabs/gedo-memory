// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * me 域里归记忆的路由。每条路由块从旧树
 * 原样搬来（scripts 挑块；只把块里动态 import 的 '../../' 前缀换成 '../src/'），依赖从 RouteContext 与引擎同路径文件来。不搬的四条：
 *   /v1/me/inbox、/inbox/:id/decide、/inbox/decide-batch —— 访客收件箱（分身的 interactionInbox + PersonaAdopt），归 avatar；
 *   POST /v1/me/profile —— 改显示名 / 头像 / 出生年（store.updateUserProfile + sanitizeUser），归 account。
 * 与旧树不同的只有两处本地垫片：
 *   scheduleTwinPurge —— 删一条情节 / 标「不让 AI 提起」时旧树当场给专属模型排清洗（persona/twin-purge，avatar 的）；
 *                        现在改发 memory.ai_scope_narrowed { user_id, reason }（reason 照旧 'memory_deleted' | 'memory_excluded'），avatar 订阅后自己排。
 *   worldRetraceReconcile —— 旧文件第 64–74 行原样（经 lib/cloud-hooks 适配器取 host.config.cloudHooks）。
 */
import { URL } from 'node:url';
import { publish } from '../src/_host/events.mjs';
import { clientIp } from '../src/http/request.mjs';
import { getCloudHook } from '../src/lib/cloud-hooks.mjs';
import { getEntitlementsForTier } from '../src/lib/entitlements.mjs';
import { EPISODE_AUDIENCES } from '../src/lib/persona-policy.mjs';
import { deleteEpisodeWithHistory, captureMemory } from '../src/memory/capture.mjs';
import { langOf } from '../src/memory/engines/i18n.mjs';
import * as EntitySummary from '../src/memory/entity-summary.service.mjs';
// 11-16：这一行此前被误插进了文件头的注释里（11-15 搬图鉴卡用处那条路由时），GET /v1/me/entities/:id/usage 一调就 ReferenceError → 500；金样回放抓到
import { entityUsage, episodesOfCard, withMentions } from '../src/memory/entity-usage.mjs';
import { episodeHistory } from '../src/memory/episode-history.mjs';
import { countEpisodes, decodeEpisodeCursor, pageEpisodes } from '../src/memory/episode-page.mjs';
import { relativeTimesFor } from '../src/memory/asks.service.mjs';
import { FORGET_KIND, forgetUndoable } from '../src/memory/forget-request.mjs';
import { keptForOwner } from '../src/memory/kept-people.mjs';
import { forget } from '../src/memory/forgotten.mjs';
import { gedoChanges } from '../src/memory/gedo-changes.mjs';
import { bandOf, approveCaptureWithEdits, processCaptureDecisions, undoCaptureMaterialised, undoCapturesBatch } from '../src/memory/inbox.service.mjs';
import { isOrganizeKind } from '../src/memory/organize.service.mjs';
import { listProcedures, deleteProcedure } from '../src/memory/procedures.mjs';
import { restoreProfileField } from '../src/memory/profile-guard.mjs';
import * as SourceStore from '../src/memory/source-store.mjs';
import { restoreVersion } from '../src/memory/supersede.mjs';
import { EPISODE_TYPES, keepMachineTags } from '../src/memory/types.mjs';
import * as ConversationService from '../src/services/conversation.service.mjs';

/** 旧树这里给专属模型排一次清洗（persona/twin-purge，归 avatar）：改发事件，avatar 订阅后自己排。 */
function scheduleTwinPurge(userId, reason) {
  publish('memory.ai_scope_narrowed', { user_id: userId, reason });
}

// 旧 domains/me/routes.mjs:64–74（原样）
/**
 * Gedo 分身世界（cloud only）：来路交出去过的那几条重新对一遍范围（标了不让 AI 提起、改了节点或出生年之后）。
 * 不等它、不让它抛；开源构建取不到就什么都不做。
 */
function worldRetraceReconcile(userId) {
  try {
    Promise.resolve(getCloudHook('worlds.retraceReconcile')?.(userId)).catch((e) => console.error('[worlds] retrace reconcile hook failed:', e?.message || e));
  } catch (e) {
    console.error('[worlds] retrace reconcile hook failed:', e?.message || e);
  }
}

/** 路由块的顺序与旧文件相同。@param {import('./context.mjs').RouteContext} ctx */
export function createMeRoutes(ctx) {
  const { store, billing, sendJson, corsHeaders, readJsonBody, sendInternalError, MemoryFileService } = ctx;
  // 图鉴卡出门带着「提到它的记忆有几条」，和卡下面「相关记忆」列的是同一份（entity-usage.mjs）；本人看，不让 AI 提起的也算
  const episodesInView = (userId) => MemoryFileService.listEpisodes(userId, { limit: 100000, includeExcluded: true });
  const cardsForClient = (userId, cards) => withMentions(cards, episodesInView(userId));
  const cardForClient = (userId, card) => cardsForClient(userId, [card])[0];
  return [
  {
    // ── Proactive captures (对话主动捕获的记忆/待办候选) ────────────────────
    method: 'GET', path: '/v1/me/captures',
    handler: (req, res, { u, user }) => {
      const status = u.searchParams.get('status') || undefined;
      const kind = u.searchParams.get('kind') || undefined;
      const sourceId = u.searchParams.get('source_id') || undefined; // 来源中心：按来源过滤候选
      const limit = Math.min(Number(u.searchParams.get('limit')) || 50, sourceId ? 1000 : 200);
      // 整理批次（O2）只在记忆收件箱里出现：这条接口喂的是对话旁的画板与捕获卡，
      // 那里没有「两条并一条」的读法。点名要 kind 时照给。批次每批 ≤ 10 条，多取一截再滤足够。
      const items = store.listCaptures(user.id, { status, kind, sourceId, limit: kind ? limit : limit + 50 })
        .filter(c => kind || !isOrganizeKind(c.kind))
        .slice(0, limit)
        .map(c => ({ ...ConversationService.captureToCandidate(c, langOf(user.id)), confidence_band: bandOf(c) }));
      return sendJson(res, 200, { items }, corsHeaders());
    },
  },
  {
    // approve memory → persist to memoryItems + episodes；approve task → createTasks
    method: 'POST', path: '/v1/me/captures/:id/decide',
    handler: async (req, res, { params, user }) => {
      const body = await readJsonBody(req) || {};
      const capture = store.getCapture(user.id, params.id);
      if (!capture) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      if (capture.status !== 'pending') return sendJson(res, 409, { error: 'already_decided' }, corsHeaders());

      const decision = body.decision === 'approve' ? 'approve' : 'reject';
      if (decision === 'reject') {
        const updated = store.updateCapture(user.id, capture.id, { status: 'rejected', decided_at: new Date().toISOString() });
        return sendJson(res, 200, ConversationService.captureToCandidate(updated, langOf(user.id)), corsHeaders());
      }

      // memory 类过记忆条数配额（对齐 decide-batch 口径；warn 模式只记不拦）——
      // 此前单条路由漏了这道门，自动收下依赖它兜底。
      if (!capture.kind || capture.kind === 'memory') {
        const gate = billing.checkEntitlement(user.id, 'memory');
        if (gate && process.env.ENTITLEMENT_MODE !== 'warn') {
          return sendJson(res, 402, { error: 'quota_exceeded', quota: gate }, corsHeaders());
        }
      }

      // Approve — 套编辑 + materialise（与 decide-batch 共用 approveCaptureWithEdits）。
      let patch;
      try {
        patch = await approveCaptureWithEdits(user, capture, body.edits);
      } catch (e) {
        console.error('[API] capture approve materialise error:', e);
        return sendJson(res, 500, { error: 'materialise_failed', detail: e.message }, corsHeaders());
      }
      const updated = store.updateCapture(user.id, capture.id, patch);
      return sendJson(res, 200, ConversationService.captureToCandidate(updated, langOf(user.id)), corsHeaders());
    },
  },
  {
    // ── 来源中心：候选批量确认（Review 界面一次接受/拒绝多条）───────────────
    // memory 类逐条过记忆条数配额（ENTITLEMENT_MODE=warn 只记不拦，对齐 recordUsage
    // 语义）；部分失败语义：quota_exceeded / materialise_failed 落 failed[]，其余继续。
    method: 'POST', path: '/v1/me/captures/decide-batch',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req) || {};
      const decisions = Array.isArray(body.decisions) ? body.decisions.slice(0, 200) : [];
      if (!decisions.length) return sendJson(res, 400, { error: 'no_decisions' }, corsHeaders());
      return sendJson(res, 200, await processCaptureDecisions(user, decisions), corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/me/captures/:id/undo',
    handler: async (req, res, { params, user }) => {
      const capture = store.getCapture(user.id, params.id);
      if (!capture) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      if (capture.status !== 'saved' && capture.status !== 'confirmed') {
        return sendJson(res, 409, { error: 'not_undoable' }, corsHeaders());
      }
      // 对话里说的「忘掉」（B5）：过了撤销窗口（或夜间任务已经真删）就回不来了，与卡片收起「撤销」同一条线
      if (capture.kind === FORGET_KIND && !forgetUndoable(capture)) {
        return sendJson(res, 409, { error: 'not_undoable' }, corsHeaders());
      }
      try {
        await undoCaptureMaterialised(user, capture);
      } catch (e) {
        console.error('[API] capture undo error:', e);
      }
      const updated = store.updateCapture(user.id, capture.id, { status: 'undone', decided_at: new Date().toISOString() });
      return sendJson(res, 200, ConversationService.captureToCandidate(updated, langOf(user.id)), corsHeaders());
    },
  },
  {
    // ── 批量撤销（IA v2：自动收下/大导入误收的后悔药）──────────────────────
    // 按显式 ids（saved/confirmed）或「来源 / turn」（只撤自动收下的 saved，
    // 来源缺省按摘要的 7 天窗口；整批含已确认的要显式 include_confirmed）逐条还原；
    // 部分失败语义与 decide-batch 一致。
    method: 'POST', path: '/v1/me/captures/undo-batch',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req) || {};
      const result = await undoCapturesBatch(user, {
        ids: body.ids, sourceId: body.source_id, turnId: body.turn_id,
        since: body.since, until: body.until, limit: body.limit,
        includeConfirmed: body.include_confirmed === true,
      });
      if (result.error === 'no_selector') {
        return sendJson(res, 400, { error: 'no_selector', detail: 'pass ids[] or turn_id or source_id/since/until' }, corsHeaders());
      }
      return sendJson(res, 200, result, corsHeaders());
    },
  },
  // ── memory 域 38 条已出走到 src/domains/memory/routes.mjs（v2 B2）──
  {
    // ── User memory control center：owner 可见的逐条记忆列表 ────────────────
    method: 'GET', path: '/v1/me/episodes',
    handler: (req, res, { u, user }) => {
      const includeExcluded = u.searchParams.get('includeExcluded') !== 'false'; // default true for the owner
      const limit = Math.min(Number(u.searchParams.get('limit')) || 200, 1000);
      const dimension = u.searchParams.get('dimension') || undefined; // 生活领域筛选
      const sourceId = u.searchParams.get('source_id') || undefined;  // 来源库：按导入来源过滤
      const origin = u.searchParams.get('origin') || undefined;       // 固定项：chat|manual|import
      // 翻页（12-22，超过 1,000 条也要能翻到最早那一条）：第一页带 paged=1，之后带回包里的 next_cursor。
      // 两个都不带时下面照旧，回包一个键都不多（旧客户端、金样）。
      const rawCursor = u.searchParams.get('cursor');
      const paged = !!rawCursor || u.searchParams.get('paged') === '1';
      const cursor = rawCursor ? decodeEpisodeCursor(rawCursor) : null;
      if (rawCursor && !cursor) return sendJson(res, 400, { error: 'bad_cursor' }, corsHeaders());
      // 浏览面看得到被取代的条目（信任面 V2 §4.3「失效不删除」）：AI 检索排除它们，
      // 但用户自己翻记忆时应该能看到「你曾经说过住北京，后来纠正为上海」——
      // 那正是纠正这件事留下的痕迹。
      const listed = MemoryFileService.listEpisodes(user.id, {
        limit: paged ? 100000 : limit, includeExcluded, dimension, sourceId, origin, includeSuperseded: true,
      });
      // 没写年份的「大二那年」按你认过的出生年 / 说过的入学年算出的那一段（MEMORY_UNDERSTANDING_LOOP §9「P3 续」）：
      // 现算、不写回碎片，只在算得出时落键；「让 Gedo 推测」关了不出。时间轴在碎片自己没有年份时按它排。
      let inferred = {};
      try { inferred = relativeTimesFor(user.id, { lang: u.searchParams.get('lang') }); } catch { inferred = {}; }
      const withInferred = (list) => list.map((ep) => (inferred[ep.id] ? { ...ep, event_time_inferred: inferred[ep.id] } : ep));
      // 翻页那一路手上已经是整份：条数顺带数出来，不用再读一遍（口径同下面的 with_totals）
      if (paged) {
        const page = pageEpisodes(listed, { limit: Math.max(1, Math.trunc(limit)), cursor });
        const { all, current } = countEpisodes(listed);
        return sendJson(res, 200, { items: withInferred(page.items), next_cursor: page.next_cursor, totals: { all, current } }, corsHeaders());
      }
      const items = withInferred(listed);
      // 记忆首页只要「一共几条 + 最近几条」，不该为此拉整份清单（12-11 页面加载与切换性能，第 13 步）：
      // 带 with_totals=1 时多回一份条数——筛选口径和这份清单一样，只是不受 limit 截断；
      // all 是浏览面看得到的全部，current 不算已被取代的（首页「现在记着多少」用的那个数）。
      // 不带这个参数时回包和原来一样（旧客户端、金样都不受影响）。
      if (u.searchParams.get('with_totals') === '1') {
        const every = MemoryFileService.listEpisodes(user.id, {
          limit: 100000, includeExcluded, dimension, sourceId, origin, includeSuperseded: true,
        });
        const { all, current } = countEpisodes(every);
        return sendJson(res, 200, { items, totals: { all, current } }, corsHeaders());
      }
      return sendJson(res, 200, { items }, corsHeaders());
    },
  },
  {
    // 「这条记忆的经历」：沿改正链把前后几个版本串起来，
    // 连同变更流水一起给详情页。只记事实不记正文——版本正文本来就在浏览面看得到，
    // 删掉的版本只剩一条带指纹前缀的删除事件。
    method: 'GET', path: '/v1/me/episodes/:id/history',
    handler: (req, res, { params, user }) => {
      const history = episodeHistory(user.id, params.id);
      if (!history) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      return sendJson(res, 200, history, corsHeaders());
    },
  },
  {
    // 记忆页「未确认」筛选里的「转正」（记忆模块优化方案 2026-10 §4.3，拍板第 8 条）：按碎片找它的未确认候选，
    // 走与收件箱同一条 processCaptureDecisions（approve：不重新物化，只把权威升到「我确认的」，冷藏回活跃层）。
    // 没有候选的旧 provisional（早期导入）直接标「我确认的」。已经不是未确认的回 200 + already。
    // 「删掉」不另开口：走 DELETE /v1/me/episodes/:id（连带候选置 undone）。
    method: 'POST', path: '/v1/me/episodes/:id/confirm',
    handler: async (req, res, { params, user }) => {
      const ep = MemoryFileService.listEpisodes(user.id, { limit: 100000, includeExcluded: true, includeSuperseded: true })
        .find((e) => e.id === params.id);
      if (!ep) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      if (ep.status !== 'provisional') return sendJson(res, 200, { id: ep.id, status: ep.status || 'active', already: true }, corsHeaders());
      const cap = store.listCaptures(user.id, { status: 'provisional', limit: 100000, maxAgeDays: 36500 })
        .find((c) => c.episode_id === ep.id);
      if (cap) {
        const r = await processCaptureDecisions(user, [{ id: cap.id, decision: 'approve' }]);
        if (r?.failed?.length) return sendJson(res, 409, { error: r.failed[0].error || 'confirm_failed' }, corsHeaders());
      }
      // 没有候选、或候选记的层与碎片当前的层不一致（夜间重判过）：以碎片为准补一刀
      const after = MemoryFileService.listEpisodes(user.id, { limit: 100000, includeExcluded: true, includeSuperseded: true })
        .find((e) => e.id === ep.id);
      if (after && (after.status === 'provisional' || after.tier === 'cold')) {
        MemoryFileService.setEpisodeFlag(user.id, ep.id, {
          status: 'active', authority: 'user_confirmed', ...(after.tier === 'cold' ? { tier: 'active' } : {}),
          ...(after.cold_at ? { cold_at: null } : {}), // 近况层转冷的时刻一并撤掉：用户要它留在活跃层
          ...(after.status === 'provisional' ? { confirmed_via: 'single', confirmed_at: new Date().toISOString() } : {}), // G11：单条转正
        }, { actor: 'user' });
      }
      return sendJson(res, 200, { id: ep.id, status: 'active' }, corsHeaders());
    },
  },
  {
    // 把改掉的旧版恢复成当前版（NOWLEDGE R3-c）：:id 是那个旧版本；当前版退成被它取代，流水记一条 restore。
    // 当前版已经不在（删当前版＝整条链删）就没有可恢复的——409 no_current。
    method: 'POST', path: '/v1/me/episodes/:id/restore',
    handler: (req, res, { params, user }) => {
      const r = restoreVersion(user.id, { episodeId: params.id, actor: 'user' });
      if (!r.ok) return sendJson(res, r.error === 'not_found' ? 404 : 409, { error: r.error }, corsHeaders());
      return sendJson(res, 200, r, corsHeaders());
    },
  },
  {
    // 「Gedo 自己动过什么」（NOWLEDGE R4）：近 N 天非你发起的记忆变动 + 画像改写，能撤的带撤法。只读拼装。
    method: 'GET', path: '/v1/me/gedo-changes',
    handler: (req, res, { u, user }) => {
      const days = Math.min(Math.max(Number(u.searchParams.get('days')) || 30, 1), 365);
      return sendJson(res, 200, gedoChanges(user.id, { days }), corsHeaders());
    },
  },
  {
    // 画像的一处恢复成某次改写之前的样子（R4）：at＝那份快照的时间，field＝热层字段路径；恢复前先给此刻拍快照
    method: 'POST', path: '/v1/me/profile/restore-field',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req) || {};
      const ok = restoreProfileField(user.id, { at: String(body.at || ''), field: String(body.field || '') });
      if (!ok) return sendJson(res, 404, { error: 'not_restorable' }, corsHeaders());
      return sendJson(res, 200, { ok: true }, corsHeaders());
    },
  },
  {
    // 做法：你收下过的流程与格式，记忆页「做法」那一节
    method: 'GET', path: '/v1/me/procedures',
    handler: (req, res, { user }) => sendJson(res, 200, { items: listProcedures(user.id) }, corsHeaders()),
  },
  {
    method: 'DELETE', path: '/v1/me/procedures/:id',
    handler: (req, res, { params, user }) => {
      const ok = deleteProcedure(user.id, params.id);
      return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not_found' }, corsHeaders());
    },
  },
  {
    // ── Entities (图鉴：与用户有关的人/物/地/事实体卡) owner-side ──────────
    // Person cards subsume the legacy relationships collection (same ids);
    // /v1/me/relationships above stays as the compat alias for mobile/studio.
    method: 'GET', path: '/v1/me/entities',
    handler: (req, res, { u, user }) => {
      // Same lazy PCP seed as the relationships alias so first-open of the
      // codex shows the people the profile already knows about.
      try {
        const profile = MemoryFileService.getProfile(user.id) || {};
        const fromMap = (profile.semantic_memory?.relationship_map || []);
        const fromKey = (profile.core_identity?.key_relationships || []).map((k) =>
          typeof k === 'string' ? { name: k } : k);
        store.seedRelationshipsFromPcp(user.id, [...fromMap, ...fromKey]);
      } catch { /* non-fatal */ }
      const type = u.searchParams.get('type') || undefined;
      return sendJson(res, 200, { items: cardsForClient(user.id, store.listEntities(user.id, { type })) }, corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/me/entities',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      // source 只由服务端写（AVATAR_WORLD_PRD §16.4）：客户端建的卡一律是 'manual'（upsertEntity 的缺省），
      // 活跃账「图鉴卡新增」与地图纸条按它分「你建的 / 系统建的」，不能让请求体自报
      const { source: _clientSource, ...fields } = body;
      const created = store.upsertEntity(user.id, fields);
      EntitySummary.markDirty(user.id, created.id);
      return sendJson(res, 200, cardForClient(user.id, created), corsHeaders());
    },
  },
  {
    method: 'PUT', path: '/v1/me/entities/:id',
    handler: async (req, res, { params, user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const { source: _clientSource, ...fields } = body; // 同上：source 不收客户端的
      const updated = store.upsertEntity(user.id, { ...fields, id: params.id });
      EntitySummary.markDirty(user.id, params.id);
      // 卡标了「不让 AI 碰」：来路里这张卡、提到这个人的节点都要从世界里撤
      if (fields.ai_excluded === true) worldRetraceReconcile(user.id);
      return sendJson(res, 200, cardForClient(user.id, updated), corsHeaders());
    },
  },
  {
    method: 'DELETE', path: '/v1/me/entities/:id',
    handler: (req, res, { params, user }) => {
      const ok = store.deleteEntity(user.id, params.id);
      if (ok) {
        try { getCloudHook('worlds.redactSources')?.(user.id, [{ kind: 'entity', id: params.id }]); }
        catch (e) { console.error('[worlds] redaction hook failed:', e?.message || e); }
      }
      return sendJson(res, ok ? 200 : 404, { ok }, corsHeaders());
    },
  },
  {
    // ── 实体合并（IA v2 批次3：两张「妈妈」卡问题）───────────────────────
    // :id 卡并入 target 卡：facts 缺键补齐/aliases+维度并集/互动数相加，
    // episodes 回链改写，删源卡。
    method: 'POST', path: '/v1/me/entities/:id/merge',
    handler: async (req, res, { params, user }) => {
      const body = await readJsonBody(req) || {};
      const sourceId = params.id;
      const targetId = String(body.target_id || '');
      if (!targetId || targetId === sourceId) return sendJson(res, 400, { error: 'invalid_target' }, corsHeaders());
      if (!store.getEntity(user.id, sourceId) || !store.getEntity(user.id, targetId)) {
        return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      }
      // PG 后端下 records 回链改写走网络（
      // relinkEntity）——失败必须是 500 让用户重试，不能静默留死链。
      let merged;
      try {
        merged = await store.mergeEntities(user.id, sourceId, targetId);
      } catch (e) {
        console.error('[entities] merge failed:', e?.message || e);
        return sendJson(res, 500, { error: 'merge_failed' }, corsHeaders());
      }
      if (!merged) return sendJson(res, 500, { error: 'merge_failed' }, corsHeaders());
      const relinked = MemoryFileService.replaceEntityIdInEpisodes(user.id, sourceId, targetId);
      try { MemoryFileService.replaceEntityIdInPeriods(user.id, sourceId, targetId); } catch (e) { console.warn('[entities] period relink failed:', e?.message || e); } // G16：伴侣、同住时期点名的卡
      worldRetraceReconcile(user.id); // 「不给这些人」跟到并进去的那张上了：来路里提到这个人的要从世界里撤
      EntitySummary.markDirty(user.id, targetId); // 合并改变素材（store 已清 hash）
      return sendJson(res, 200, { entity: cardForClient(user.id, merged), relinked_episodes: relinked }, corsHeaders());
    },
  },
  {
    // 「对 AI 隐藏」的人删了卡、改成别的卡以后接着不给（memory/kept-people.mjs）：看名单，放开一位。卡还在的不在这张名单上。
    method: 'GET', path: '/v1/me/hidden-people',
    handler: (req, res, { user }) => sendJson(res, 200, { items: keptForOwner(store.listKeptPeople(user.id), store.listEntities(user.id)) }, corsHeaders()),
  },
  {
    method: 'DELETE', path: '/v1/me/hidden-people/:id',
    handler: (req, res, { params, user }) => {
      const ok = store.releaseKeptPerson(user.id, params.id);
      return sendJson(res, ok ? 200 : 404, ok ? { ok } : { error: 'not_found' }, corsHeaders());
    },
  },
  {
    // Invite links only make sense for people (digital-persona visitor flow).
    method: 'POST', path: '/v1/me/entities/:id/invite',
    handler: (req, res, { params, user }) => {
      const entity = store.getEntity(user.id, params.id);
      if (!entity) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      if (entity.entity_type !== 'person') return sendJson(res, 400, { error: 'person_only' }, corsHeaders());
      return sendJson(res, 200, store.generateInviteToken(user.id, entity.id), corsHeaders());
    },
  },
  {
    // 手动重新生成卡面 AI 总结（详情面板「重新生成」；同步等待返回更新后实体）。
    method: 'POST', path: '/v1/me/entities/:id/summary',
    handler: async (req, res, { params, user }) => {
      const entity = store.getEntity(user.id, params.id);
      if (!entity) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      if (entity.ai_excluded) return sendJson(res, 400, { error: 'ai_excluded' }, corsHeaders());
      const updated = await EntitySummary.generateFor(user.id, entity.id, { force: true });
      if (!updated) return sendJson(res, 503, { error: 'llm_unavailable' }, corsHeaders());
      if (updated.ai_summary_meta?.status === 'failed') {
        return sendJson(res, 502, { error: 'generate_failed', entity: cardForClient(user.id, updated) }, corsHeaders());
      }
      return sendJson(res, 200, cardForClient(user.id, updated), corsHeaders());
    },
  },
  {
    // 这张卡来自哪儿、最近用在了哪几次对话（图鉴列表展开后的两行；见 memory/entity-usage.mjs）。
    method: 'GET', path: '/v1/me/entities/:id/usage',
    handler: (req, res, { params, user }) => {
      const card = store.getEntity(user.id, params.id);
      if (!card) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      const usage = entityUsage({
        card,
        episodes: episodesInView(user.id),
        conversations: store.listConversations(user.id, { archived: 'all' }),
        messagesOf: (id) => store.getConversationMessages(id),
      });
      return sendJson(res, 200, usage, corsHeaders());
    },
  },
  {
    // Fragments referencing this card (codex detail panel).
    method: 'GET', path: '/v1/me/entities/:id/episodes',
    handler: (req, res, { u, params, user }) => {
      const limit = Math.min(Number(u.searchParams.get('limit')) || 50, 200);
      const items = episodesOfCard(store.getEntity(user.id, params.id) ?? { id: params.id }, episodesInView(user.id)).slice(0, limit);
      return sendJson(res, 200, { items }, corsHeaders());
    },
  },
  {
    /**
     * ── 遗忘表──────────────────────────────
     *
     * 「以后也别再记这个」此前是个**只进不出**的黑名单：按下去之后用户再也见不到
     * 自己按过什么，既确认不了它记住了，也没有反悔的路。只进不出的开关，用户第二次
     * 就不敢按了。
     *
     * 交出去的只有指纹——正文从来没存过（`forgotten.mjs` 的第一条纪律）。这笔交易
     * 的代价诚实写在界面文案里：认得出「哪天按的、挡了几次」，认不出「这条是哪件事」。
     */
    method: 'GET', path: '/v1/me/forgotten',
    handler: async (req, res, { user }) => {
      const { listForgotten, forgottenStats } = await import('../src/memory/forgotten.mjs');
      return sendJson(res, 200, {
        items: listForgotten(user.id),
        stats: forgottenStats(user.id),
      }, corsHeaders(req));
    },
  },
  {
    /**
     * 撤销一条遗忘（用户改主意了）。按**指纹**删——界面手里只有指纹，
     * `unforget()` 那个要拿正文现算，而正文早就删了，这正是设计本身。
     *
     * 撤销之后同内容的候选会重新出现，这不是回收站：被删的那条记忆没有回来，
     * 回来的只是「以后再遇到同类内容时照常提候选」。
     */
    method: 'DELETE', path: '/v1/me/forgotten/:fp',
    handler: async (req, res, { params, user }) => {
      const { unforgetByFingerprint } = await import('../src/memory/forgotten.mjs');
      const removed = unforgetByFingerprint(user.id, params.fp);
      return sendJson(res, removed ? 200 : 404, { ok: removed }, corsHeaders(req));
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L993-1018
    method: 'GET', path: '/v1/me/collections',
    handler: async (req, res, { u, params, user }) => {
      const { listCollections } = await import('../src/memory/collection-store.mjs');
      const cols = listCollections(user.id);
      // 成员统计：一次 listSources 扫描分桶（内测规模足够）
      const statsById = {};
      for (const s of SourceStore.listSources(user.id)) {
        if (!s.collection_id) continue;
        const b = statsById[s.collection_id] || (statsById[s.collection_id] = { sources: 0, bytes: 0 });
        b.sources += 1;
        b.bytes += Number(s.origin?.size_bytes) || Number(s.stats?.char_count) || 0;
      }
      const ent = getEntitlementsForTier(billing.resolveUserTier(user.id));
      const asLimit = (n) => (n >= Number.MAX_SAFE_INTEGER ? null : n);
      // 配额口径与 collection-store.archiveUsage 保持一致：系统主题（对话附件）
      // 不计入——它装的是用户在聊天里随手发的东西，不是「导入」这个动作的产物，
      // 用配额惩罚发图是错的（⟨09-07 D6⟩）。三处口径必须同改（这里、archiveUsage、下面 POST 建之前那道闸），别只改一处。
      const systemIds = new Set(cols.filter((c) => c.system).map((c) => c.id));
      const used = { collections: cols.length - systemIds.size, files: 0, bytes: 0 };
      for (const [cid, b] of Object.entries(statsById)) {
        if (systemIds.has(cid)) continue;
        used.files += b.sources; used.bytes += b.bytes;
      }
      // 交付物计知识库容量：留到你删的那一类的原件字节。
      try {
        const { deliverableBytes } = await import('../src/services/deliverables.service.mjs');
        used.bytes += deliverableBytes(user.id);
      } catch { /* 算不出来就按旧口径 */ }
      return sendJson(res, 200, {
        items: cols.map((c) => ({ ...c, stats: statsById[c.id] || { sources: 0, bytes: 0 } })),
        quota: {
          collections: { used: used.collections, limit: asLimit(ent.archiveCollectionsLimit) },
          files: { used: used.files, limit: asLimit(ent.archiveFilesLimit) },
          bytes: { used: used.bytes, limit: asLimit(ent.archiveBytesLimit) },
        },
      }, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1020-1045
    method: 'POST', path: '/v1/me/collections',
    handler: async (req, res, { u, params, user }) => {
      const body = await readJsonBody(req) || {};
      const { listCollections, createCollection } = await import('../src/memory/collection-store.mjs');
      const tier = billing.resolveUserTier(user.id);
      const ent = getEntitlementsForTier(tier);
      // 系统资料集（对话附件）不占额度——与上面 GET 的 quota 和 collection-store.archiveUsage 同一口径（⟨09-07 D6⟩）。
      // 以前这里连它一起数：Free 用户在对话里发过一次附件，界面写 0 / 2，第二个却建不了（12-08 回归 F7）。
      if (listCollections(user.id).filter((c) => !c.system).length >= ent.archiveCollectionsLimit
        && process.env.ENTITLEMENT_MODE !== 'warn') {
        return sendJson(res, 402, {
          error: 'quota_exceeded', resource: 'archive_collections',
          upgrade_tier: tier === 'free' ? 'pro' : 'ultra', current_tier: tier,
        }, corsHeaders());
      }
      try {
        const entry = createCollection(user.id, {
          name: body.name,
          notes: body.notes,
        });
        return sendJson(res, 200, entry, corsHeaders());
      } catch (e) {
        if (e?.code === 'bad_name') return sendJson(res, 400, { error: 'name_required' }, corsHeaders());
        return sendInternalError(res, e);
      }
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1090-1102，原正则 /^\/v1\/me\/collections\/([^/]+)$/
    method: 'PATCH', path: '/v1/me/collections/:id',
    handler: async (req, res, { u, params, user }) => {
      const body = await readJsonBody(req) || {};
      const { updateCollection } = await import('../src/memory/collection-store.mjs');
      const patch = {};
      if (body.name != null) patch.name = body.name;
      if (body.notes != null) patch.notes = body.notes;
      const entry = updateCollection(user.id, params.id, patch);
      if (!entry) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      return sendJson(res, 200, entry, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1103-1125，原正则 /^\/v1\/me\/collections\/([^/]+)$/
    method: 'DELETE', path: '/v1/me/collections/:id',
    handler: async (req, res, { u, params, user }) => {
      const u2 = new URL(req.url, `http://${req.headers.host}`);
      const purge = u2.searchParams.get('purge') === 'sources';
      const { deleteCollection, listCollectionSources, getCollection } = await import('../src/memory/collection-store.mjs');
      // 系统主题（对话附件）不可删：它是聊天附件的落点，删掉之后新附件无处可去，
      // 而且用户删的其实不是「一个主题」，是「以后别再存我发的东西」——那是设置项。
      if (getCollection(user.id, params.id)?.system) {
        return sendJson(res, 409, { error: 'system_collection' }, corsHeaders());
      }
      const members = listCollectionSources(user.id, params.id);
      if (purge) {
        // 级联删成员来源（档案来源 extract=false 无候选，无需清 captures）
        for (const m of members) SourceStore.deleteSource(user.id, m.id);
      } else {
        // 默认解绑：来源回到未入集状态，仍可在来源库看到
        for (const m of members) SourceStore.updateSource(user.id, m.id, { collection_id: null });
      }
      const ok = deleteCollection(user.id, params.id);
      if (!ok) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      // 联动删该集的历史导图（继承旧 KB 删除的联动语义）
      try {
        const { mindmapService } = await import('../src/memory/mindmap.service.mjs');
        mindmapService.deleteByCollectionId(user.id, params.id);
      } catch (e) { console.warn('[collections] linked overview cleanup failed:', e?.message); }
      return sendJson(res, 200, { ok: true, sources_removed: purge ? members.length : 0, sources_unlinked: purge ? 0 : members.length }, corsHeaders());
    },
  },
  // ── memory 域 12 条已出走到 src/domains/memory/routes.mjs（v2 B2）──
  ...['PATCH', 'DELETE'].map((method) => ({
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1149-1172，原正则 /^\/v1\/me\/episodes\/([^/]+)$/
    method, path: '/v1/me/episodes/:id',
    handler: async (req, res, { u, params, user }) => {
      const id = params.id;
      if (method === 'DELETE') {
        // 「以后也别再记这个」（信任面 V2 §2.3）：删之前先把内容读出来算指纹——
        // 删完就没得算了。默认不勾：删除仍然只是删除，遗忘是用户显式多做的一步。
        const forgetIt = u.searchParams.get('forget') === '1';
        // v2 B5：经 captureMemory 双写的 episode 带 legacy_item_id，删 episode 级联删旧层 item（H7）
        // 删除同时把被删的那条交回来——指纹要用它算，而删完就读不到了。
        // ⟨10-13⟩ 连同它的旧版本（取代链往前）一起删：只删这一条的话，改正前那句话还在盘上、还进导出包。
        const { removed, episode: gone, versions } = deleteEpisodeWithHistory({ store, userId: user.id, episodeId: id });
        // 分级存储（2026-10 §4.3）：连带它的候选置 undone——否则 saved / confirmed 候选留在表里被当成「活的」，
        // 永久挡住同一句话再被抽出（幽灵候选）；不勾「遗忘」就该允许再抽。
        if (removed) {
          try {
            store.markCapturesForEpisode(user.id, id, 'undone');
            for (const v of versions) store.markCapturesForEpisode(user.id, v.id, 'undone');
          } catch (e) { console.warn('[API] undo captures of deleted episode failed:', e?.message || e); }
        }
        let forgotten = false;
        if (removed && forgetIt && gone) {
          try {
            forgotten = forget(user.id, { type: gone.type, contentRaw: gone.content_raw });
            // 「以后也别再记这个」也管旧版本那几句（指纹只认一字不差的同一句，不会误挡别的说法）
            for (const v of versions) forget(user.id, { type: v.type, contentRaw: v.content_raw });
          } catch (e) {
            // 记不住「别再记」不该让删除本身失败：删是承诺，遗忘是加分项。
            console.error('[API] forget fingerprint error:', e);
          }
        }
        // ── 删除回执（B5-2，§7）────────────────────────────────────────
        // 此前删完只有那一行消失，**没有任何东西能证明这件事发生过**。
        // 只记事实不记内容：条数、删的是不是同时遗忘、从哪个界面来的 —— 被删的
        // 那句话一个字都不进流水，否则就是把删掉的东西换个地方留着。
        if (removed) {
          // 训练集里用过这条记忆的行、它回指的原话，跟着删
          scheduleTwinPurge(user.id, 'memory_deleted');
          store.addSecurityEvent({
            user_id: user.id, email: user.email, type: 'memory_deleted',
            ip: clientIp(req), user_agent: req.headers['user-agent'],
            detail: { episodes: 1 + versions.length, forgotten, scope: 'episode' },
          });
        }
        return sendJson(res, removed ? 200 : 404, { ok: removed, forgotten, ...(removed ? { versions_removed: versions.length } : {}) }, corsHeaders());
      }
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());

      // ── 改正文 = 生成新版本，不原地改（信任面 V2 §6.3）─────────────────────
      // 为什么不就地改：这条记忆可能已经被引用过、已经进过某一轮回答、它的向量
      // 还挂在旧正文上。就地改会让「AI 当时说的那句话凭的是什么」变成一个查不到
      // 答案的问题——而信任面整件事就是为了让那个问题有答案。
      // 新版本继承证据与归属，旧版本标 superseded（不删，详情页仍可展开历史）。
      if (typeof body.content_raw === 'string' && body.content_raw.trim()) {
        const cur = MemoryFileService.listEpisodes(user.id, { limit: 100000, includeExcluded: true, includeSuperseded: true })
          .find((e) => e.id === id);
        if (!cur) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
        const nextContent = body.content_raw.trim().slice(0, 4000);
        if (nextContent === cur.content_raw) {
          return sendJson(res, 200, cur, corsHeaders());   // 没改就别造版本
        }
        const { episode: fresh } = captureMemory({
          store, userId: user.id,
          type: typeof body.type === 'string' ? body.type : cur.type,
          contentRaw: nextContent,
          // 客户端不渲染机器标签（slot: 等），存回来的数组里自然没有它们 —— 从旧版本补回。
          tags: Array.isArray(body.tags) ? keepMachineTags(body.tags.map(String), cur.tags) : (cur.tags || []),
          source: cur.source,
          sourceId: cur.source_id || null,
          contentStruct: { summary: nextContent.slice(0, 80) },
          reminderDate: cur.reminder_date || null,
          confidence: cur.confidence,
          impactScore: cur.impact_score,
          entityIds: cur.entity_ids || [],
          dimensions: cur.dimensions || [],
          eventTime: cur.event_time || null,
          lifeEvent: cur.life_event || null,
          // 用户亲手改的：权威升到「我说的」——他现在为这句话负责。
          writeOrigin: 'manual',
          evidence: cur.evidence || [],
          supersedes: [cur.id],
        });
        if (!fresh) return sendJson(res, 500, { error: 'edit_failed' }, corsHeaders());
        MemoryFileService.setEpisodeFlag(user.id, cur.id, {
          status: 'superseded', superseded_by: fresh.id, expired_at: new Date().toISOString(),
        }, { actor: 'user' });
        // 可见性跟着新版本走：「AI 不可见」与分身可用范围（V5c）不能因为改了几个字就被重置——
        // 重置成「跟随维度」会把设成永不对外的一条按维度放出去
        const carry = {};
        if (cur.ai_excluded) carry.ai_excluded = true;
        if (cur.persona_audience) carry.persona_audience = cur.persona_audience;
        const saved = Object.keys(carry).length ? MemoryFileService.setEpisodeFlag(user.id, fresh.id, carry, { actor: 'user' }) : null;
        // 对外面的 AI 关上的，写「被取代」那一下新版本已经接着关了；上面拿着的 fresh 是关上之前的样子，回给客户端的补上
        return sendJson(res, 200, saved || (cur.outside_ai_excluded === true ? { ...fresh, outside_ai_excluded: true } : fresh), corsHeaders());
      }

      const patch = {};
      if ('ai_excluded' in body) patch.ai_excluded = !!body.ai_excluded;       // AI 可见/排除
      if ('outside_ai_excluded' in body) patch.outside_ai_excluded = !!body.outside_ai_excluded; // 只对外面的 AI 关上：智伴照样能用（closed-outside.mjs）
      // 降权/恢复：只收 0–1 之间的数。以前 Number() 硬转——'abc' 静默不改却回 200，null / '' 变成 0（悄悄降权），true 变成 1（12-08 回归 F9）
      if ('impact_score' in body) {
        const v = body.impact_score;
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return sendJson(res, 400, { error: 'bad_impact_score' }, corsHeaders());
        patch.impact_score = v;
      }
      if ('confirmed' in body) patch.confirmed = !!body.confirmed;             // 确认
      // 分身可用范围（V5c）：跟随维度 / 所有人 / 熟人 / 亲密 / 永不对外——健康、财务与关联了别人的只能这样逐条放
      if ('persona_audience' in body) {
        if (!EPISODE_AUDIENCES.includes(body.persona_audience)) return sendJson(res, 400, { error: 'bad_persona_audience' }, corsHeaders());
        patch.persona_audience = body.persona_audience;
      }
      if (Array.isArray(body.entity_ids)) patch.entity_ids = body.entity_ids;  // 图鉴卡改链
      if (Array.isArray(body.dimensions)) patch.dimensions = body.dimensions;  // 维度改归属
      // 标签、性质（类型）就地改（MEMORY_UI_FIELD_SPEC_2026-11 §3.2，11-23 定）：不造新版本——它们说的是
      // 这条记忆怎么归档，不是它说了什么；改正文才走上面那条「生成新版本」。机器标签（slot: 等）从当前版补回。
      if (Array.isArray(body.tags)) {
        const cur = MemoryFileService.listEpisodes(user.id, { limit: 100000, includeExcluded: true, includeSuperseded: true })
          .find((e) => e.id === id);
        if (!cur) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
        const wanted = body.tags.map((x) => String(x).trim().replace(/^#/, '')).filter(Boolean).slice(0, 20);
        patch.tags = keepMachineTags(wanted, cur.tags);
      }
      if ('type' in body) {
        if (!EPISODE_TYPES.includes(body.type)) return sendJson(res, 400, { error: 'bad_type' }, corsHeaders());
        patch.type = body.type;
      }
      // 性质（抽取 v2 的 nature，界面上那四个 chip）：只认四个；null 清掉、回到按 type 推
      if ('nature' in body) {
        if (body.nature !== null && !['event', 'state', 'plan', 'view'].includes(body.nature)) return sendJson(res, 400, { error: 'bad_nature' }, corsHeaders());
        patch.nature = body.nature;
      }
      // 计划闭合：过了日子的计划，做了 / 没做（null 撤回）
      if ('plan_outcome' in body) {
        if (body.plan_outcome !== null && !['done', 'missed'].includes(body.plan_outcome)) return sendJson(res, 400, { error: 'bad_plan_outcome' }, corsHeaders());
        patch.plan_outcome = body.plan_outcome;
      }
      if ('event_time' in body) patch.event_time = body.event_time;            // 事件发生时间（时间轴）
      if ('life_event' in body) patch.life_event = body.life_event;            // 人生节点标注（null=取消）
      const ep = MemoryFileService.setEpisodeFlag(user.id, id, patch, { actor: 'user' });
      // 标「不让 AI 提起」：它的原话出处也不再进专属模型
      if (ep && patch.ai_excluded === true) scheduleTwinPurge(user.id, 'memory_excluded');
      // 不让 AI 提起、改了时间或节点：来路里这一条可能落到范围外了
      if (ep && (patch.ai_excluded === true || 'event_time' in patch || 'life_event' in patch)) worldRetraceReconcile(user.id);
      // 改链 = 相关卡的总结素材变了（解链的卡由夜扫指纹失配兜住）
      if (ep && Array.isArray(patch.entity_ids)) {
        for (const eid of patch.entity_ids) EntitySummary.markDirty(user.id, eid);
      }
      return sendJson(res, ep ? 200 : 404, ep || { error: 'not_found' }, corsHeaders());
    },
  })),
  ];
}
