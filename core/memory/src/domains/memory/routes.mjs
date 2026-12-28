// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * memory 域路由（架构升级方案 v2 B2）：搬迁时 38 条，由 scripts/extract-domain-routes.mjs 从
 * server.mjs 注册表块逐字搬出，只改依赖来源（ctx / 本包模块 import）。搬迁纪律见 ../README.md。
 *
 * ⟨09-06⟩ 学习层 K0在文件末尾追加 14 条 knowledge 路由。
 * 清单以 test/domains-memory.test.mjs 的断言为准——那里写死路由表，加一条就先红一次，
 * 逼作者确认路径与 auth 都是有意的；openapi.yaml 的零漂移闸同时要求回填 spec。
 */
import { MAX_GMP_BYTES, GMP_PACK_MAX_BYTES, readBodyBuffer, readBodyToTempFile } from '../../http/body.mjs';

/**
 * `x-gmp-exclude` 里最多几个 id（D2-2）。与 importer 的 GMP_PREVIEW_MAX 同一个数：
 * 用户只可能在列出来的那张清单上取消，取消得比清单还长说明请求不是界面发的。
 * 这里独立写一份而不是从 importer 导出 —— 那会为了一个整数把整条 gmp 链路
 * （JSZip、schemas、pcp-mapping）拽进路由表的模块图，而路由表是启动路径。
 */
const GMP_EXCLUDE_MAX = 200;
import { clientIp } from '../../http/request.mjs';
import { memoryWriteAllow } from '../../http/rate-limit.mjs';
import { abortIdempotent, beginIdempotent, normalizeRequestId, settleIdempotent } from '../../lib/idempotency.mjs';
import { ENABLE_LLM } from '../../http/config.mjs';
import { normalizeLang, outputLanguageDirective } from '../../lib/language.mjs';
import { getLLMRouter } from '../../llm/router.mjs';
import { getPendingConflicts, resolveAllConflicts } from '../../memory/conflict-resolver.mjs';
import { consolidate, consolidateFull, consolidateRuleBased } from '../../memory/consolidation.service.mjs';
import { buildMemoryContext, trackedGoalsOf } from '../../memory/context-builder.mjs';
import { hiddenPeople, hiddenPeriod, keepHiddenPeople, withoutHiddenPeople } from '../../memory/hidden-people.mjs';
import { dimensionsFor } from '../../memory/dimension-classifier.mjs';
import { embedEpisode, embedQuery } from '../../memory/embedding.mjs';
import { generateAutobiography, getAutobiography } from '../../memory/engines/autobiography-engine.mjs';
import { computeDimensionAssessment, getDimensionAssessment, confirmDimensionLevelFor } from '../../memory/engines/dimension-engine.mjs';
import { langOf } from '../../memory/engines/i18n.mjs';
import { computeIdentity, identityForPage } from '../../memory/engines/identity-engine.mjs';
import { generateNarrative, getNarrative, renderNarrativeContext } from '../../memory/engines/narrative-engine.mjs';
import { computeState, renderStateContext } from '../../memory/engines/state-engine.mjs';
import { parseEventTimeFromText } from '../../memory/event-time.mjs';
import { countEpisodes } from '../../memory/episode-page.mjs';
import { EPISODE_TYPES } from '../../memory/types.mjs';
import { buildInboxSnapshot, decideInboxBatch } from '../../memory/inbox.service.mjs';
import { answerAsk, openChatAsk, notedChatAsk, talkSummary, openGuesses, cardLifeGap } from '../../memory/asks.service.mjs';
import { liveRollups } from '../../memory/rollups.mjs';
import { classifyIntent } from '../../memory/intent-classifier.mjs';
import { migrateMemoryItems } from '../../memory/migration.mjs';
import * as SourceStore from '../../memory/source-store.mjs';
import { marksIn, quotedItems } from '../../memory/source-marks.mjs';
import { rememberedBySource } from '../../memory/source-remembered.mjs';
import { answerTodos, settleTodos, todosToAsk } from '../../memory/source-todos.mjs';
import { accountTimezone, toWallClock } from '../../lib/timezone.mjs';
import * as CodingUpload from '../../services/coding-sessions-upload.service.mjs';
import { getEntitlementsForTier } from '../../lib/entitlements.mjs';
import { aiSharingDeclined } from '../../lib/ai-consent.mjs';
import { mayProcessWithAI } from '../../memory/source-privacy.mjs';
import { enqueueSourceEmbed } from '../../memory/embed-backlog.mjs';
import { embedRawForSource } from '../../memory/raw-layer.mjs';
import { cancelJobsBySource, enqueueJob, getQueuePosition } from '../../lib/job-queue.mjs';
import * as Metrics from '../../lib/metrics.mjs';
import http from 'node:http';
import { URL } from 'node:url';
import { captureMemory } from '../../memory/capture.mjs';
import { getCloudHook } from '../../lib/cloud-hooks.mjs';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';

/**
 * 正在导入记忆包的用户（进程内）。同一个人同时只允许一个 —— 两个标签页各点一次
 * 「导入」就是两份 200 MB 同时解包，而那两个请求彼此毫不知情。
 *
 * 进程内就够：导入是同步落库的请求，多实例下同一个人的两个请求落在两台机器上
 * 是小概率，而真正的分布式锁要等 store 全面 PG 化后用行锁做（不值得现在提前造）。
 */
const gmpImportsInFlight = new Set();

/**
 * 时期删了 / 改了（住处、上学、工作……）：Gedo 世界里交出去过的那几段要重新对一遍（cloud only，挂点 worlds.retraceReconcile）。
 * 不发就要等世界下一次读取才跟上——删了一段住处，世界里那段还在（World 11-29「删除即收拾」）。不等它、不让它抛；开源构建取不到就什么都不做。
 */
function worldPeriodsChanged(userId) {
  try {
    Promise.resolve(getCloudHook('worlds.retraceReconcile')?.(userId)).catch((e) => console.error('[worlds] retrace reconcile hook failed:', e?.message || e));
  } catch (e) {
    console.error('[worlds] retrace reconcile hook failed:', e?.message || e);
  }
}

/** 今天在你那边是几号。 */
const todayOf = (settings) => toWallClock(accountTimezone(settings)).slice(0, 10);
/** 资料里写着、还要问你加不加的待办（source-todos.mjs）。没有要问的就没有这一格。 */
function todosPart(settings, meta) {
  const todos = todosToAsk(meta, { lang: normalizeLang(settings?.language), today: todayOf(settings) });
  return todos ? { todos } : {};
}

/** @param {import('../../http/route-context.mjs').RouteContext} ctx */
export function createRoutes(ctx) {
  const { store, billing, sendJson, corsHeaders, readJsonBody, MemoryFileService } = ctx;
  /** `?for=ai`：要交给模型的那一份，几张名单里没有标了「不让 AI 提起」的人；照着它写回来的，那几位原样留着。不带这个参数和以前一样。 */
  const hiddenFor = (u, user) => hiddenPeople(u?.searchParams.get('for') === 'ai' ? store.listCardsAndKept(user.id) : []);
  return [
  {
    /**
     * 记忆状态（信任面 V3 §6.6）：把后台那些**只在服务端可见**的东西摆到用户面前。
     *
     * 为什么值得单开一页：记忆是个后台一直在动的系统——夜里整理、补向量、
     * 拦掉遗忘过的内容、把画像挤掉一部分注入。这些全都发生在用户看不见的地方，
     * 于是「它怎么忘了我说过的事」永远只能猜。这一页就是让人能自己查。
     */
    method: 'GET', path: '/v1/memory/diagnostics',
    handler: async (req, res, { user }) => {
      const eps = MemoryFileService.listEpisodes(user.id, {
        limit: 100000, includeExcluded: true, includeSuperseded: true,
      });
      const count = countEpisodes(eps);
      const inbox = buildInboxSnapshot(user, { itemsLimit: 0 });
      const sources = SourceStore.listSources(user.id);
      const { forgottenStats } = await import('../../memory/forgotten.mjs');
      const { countEpisodesWithoutVector } = await import('../../memory/vector-janitor.mjs');
      return sendJson(res, 200, {
        counts: {
          total: count.current,
          pending: inbox.counts?.total ?? 0,
          provisional: count.provisional,
          external: count.external,
          superseded: count.superseded,
          ai_excluded: count.ai_excluded,
          sources: sources.length,
          sources_processing: sources.filter((m) => ['queued', 'fetching', 'parsing', 'extracting'].includes(m.status)).length,
          // 界面写的是「还有 n 条没有向量」：n 是这个人自己的记忆有几条（此前数的是几份资料，12-25 改）。
          // **不能用 embedBacklogSize()**：那是进程级队列长度，把别人的待办算进来，用户会看到一个跟自己无关的数字
          // 在那儿跳——而这一页存在的全部理由就是「这些数字说的是我」。
          embed_backlog: await countEpisodesWithoutVector(user.id),
        },
        // 「它替你挡了多少次」——这个数字是遗忘功能是否真在工作的唯一证据。
        forgotten: forgottenStats(user.id),
        // 最近一次整理的结果：成功也要报，否则用户只在出问题时才见到这一页。
        last_consolidation: MemoryFileService.getConsolidationLogs(user.id, { limit: 1 })[0] ?? null,
        // 失败的来源：卡在半路的导入此前只在服务端日志里
        failed_sources: sources.filter((m) => m.status === 'failed')
          .slice(0, 10)
          .map((m) => ({ id: m.id, title: m.title, error: m.error })),
      }, corsHeaders());
    },
  },
  {
    /**
     * 补齐向量（信任面 V3 §6.6 的第二个动作）。
     *
     * 写入时嵌入失败是**静默置 null 的非致命路径**，攒下来的后果是「明明记过却
     * 搜不到」。夜里的 vector-janitor 会补，但用户此刻就想让它对上——这里给一次
     * 手动触发，跑的是同一个对账器、同一份预算，不是另一条路径。
     */
    method: 'POST', path: '/v1/memory/reindex',
    handler: async (req, res, { user }) => {
      const { reconcileUserVectors } = await import('../../memory/vector-janitor.mjs');
      const report = await reconcileUserVectors(user.id);
      return sendJson(res, 200, report, corsHeaders());
    },
  },
  {
    // ── 统一收件箱（IA v2 批次0）────────────────────────────────────────────
    // 三个确认队列聚合为一处：来源导入候选 + 聊天新发现（同为 captures）+ 画像
    // 变更（profile conflicts，id 前缀 conflict_）。计数为服务端全量口径。
    method: 'GET', path: '/v1/memory/inbox',
    handler: (req, res, { u, user }) => {
      const itemsLimit = Math.min(Number(u.searchParams.get('limit')) || 200, 1000);
      return sendJson(res, 200, buildInboxSnapshot(user, { itemsLimit }), corsHeaders());
    },
  },
  {
    // id 可为 capture id 或 conflict_<id>；capture 走 processCaptureDecisions
    // （含配额门），conflict approve=采用新值写画像、reject=保留原值。
    method: 'POST', path: '/v1/memory/inbox/decide-batch',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req) || {};
      const decisions = Array.isArray(body.decisions) ? body.decisions.slice(0, 200) : [];
      if (!decisions.length) return sendJson(res, 400, { error: 'no_decisions' }, corsHeaders());
      return sendJson(res, 200, await decideInboxBatch(user, decisions), corsHeaders());
    },
  },
  // ── Memory 域·四层记忆核心（P1-1.1 第四批；sources/import 子系统与 inbox
  //    留后批）──────────────────────────────────────────────────────────────
  {
    method: 'GET', path: '/v1/memory/search',
    handler: (req, res, { u, user }) =>
      sendJson(res, 200, { items: store.searchMemory(user.id, u.searchParams.get('q') || '') }, corsHeaders()),
  },
  {
    // L1 Core Identity + L2 Semantic Memory
    method: 'GET', path: '/v1/memory/profile',
    handler: (req, res, { u, user }) => sendJson(res, 200, withoutHiddenPeople(MemoryFileService.getProfile(user.id), hiddenFor(u, user)), corsHeaders()),
  },
  {
    method: 'PUT', path: '/v1/memory/profile',
    handler: async (req, res, { u, user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const hidden = hiddenFor(u, user);
      try {
        const saved = MemoryFileService.updateProfile(user.id, keepHiddenPeople(body, MemoryFileService.getProfile(user.id), hidden), { actor: 'user' });
        return sendJson(res, 200, withoutHiddenPeople(saved, hidden), corsHeaders());
      } catch (e) {
        return sendJson(res, 400, { error: e.message }, corsHeaders());
      }
    },
  },
  {
    // 对不上的（MEMORY_LIFE_REDESIGN_2026-11 §4.2 第 2 条）：同一件事两个年份，列出来等你挑
    method: 'GET', path: '/v1/memory/life-conflicts',
    handler: (req, res, { user }) => sendJson(res, 200, MemoryFileService.detectLifeConflicts(user.id), corsHeaders()),
  },
  {
    method: 'POST', path: '/v1/memory/life-conflicts/resolve',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      try {
        const r = MemoryFileService.resolveLifeConflict(user.id, body);
        return sendJson(res, r ? 200 : 404, r || { error: 'not_found' }, corsHeaders());
      } catch (e) {
        return sendJson(res, 400, { error: e.message }, corsHeaders());
      }
    },
  },
  {
    // 补时间（M2 回填，只补元数据、可撤）：apply=false 只看会补几条
    method: 'POST', path: '/v1/memory/backfill/event-times',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      return sendJson(res, 200, MemoryFileService.backfillEventTimes(user.id, { apply: body.apply === true }), corsHeaders());
    },
  },
  {
    // 补细种类（世界开发方案 G9，11-25）：存量的人生节点用关键词补细种类，判不出的不补；apply=false 只看会补几条。撤回走 backfill/undo
    method: 'POST', path: '/v1/memory/backfill/event-kinds',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      return sendJson(res, 200, MemoryFileService.backfillLifeEventKinds(user.id, { apply: body.apply === true }), corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/memory/backfill/undo',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const r = typeof body.run_id === 'string' ? MemoryFileService.undoBackfill(user.id, body.run_id) : null;
      return sendJson(res, r ? 200 : 404, r || { error: 'not_found' }, corsHeaders());
    },
  },
  {
    // 八维每周快照（§3.8）：按周排的分数与档
    method: 'GET', path: '/v1/memory/dimensions/history',
    handler: (req, res, { user }) => sendJson(res, 200, MemoryFileService.listDimensionSnapshots(user.id), corsHeaders()),
  },
  {
    // 月度 / 年度概述（经历页聚合第二期）：夜里写下、现在还作数的那些（用过的碎片删了、改了的当场不出）。不调模型
    method: 'GET', path: '/v1/memory/rollups',
    handler: (req, res, { user }) => sendJson(res, 200, liveRollups(user.id), corsHeaders()),
  },
  {
    // 时期（MEMORY_LIFE_REDESIGN_2026-11 §3.3）：确认的 + 从碎片现算的草稿
    method: 'GET', path: '/v1/memory/periods',
    handler: (req, res, { u, user }) => {
      const { periods, ...rest } = MemoryFileService.listPeriods(user.id);
      const hidden = hiddenPeriod(hiddenFor(u, user));
      return sendJson(res, 200, { periods: periods.filter((p) => !hidden(p)), ...rest }, corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/memory/periods',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      try {
        return sendJson(res, 200, MemoryFileService.savePeriod(user.id, body), corsHeaders());
      } catch (e) {
        return sendJson(res, 400, { error: e.message }, corsHeaders());
      }
    },
  },
  ...['PATCH', 'DELETE'].map((method) => ({
    method, path: '/v1/memory/periods/:id',
    handler: async (req, res, { params, user }) => {
      if (method === 'DELETE') {
        const ok = MemoryFileService.deletePeriod(user.id, params.id);
        if (ok) worldPeriodsChanged(user.id);
        return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not_found' }, corsHeaders());
      }
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      try {
        const saved = MemoryFileService.savePeriod(user.id, body, { id: params.id });
        if (saved) worldPeriodsChanged(user.id);
        return sendJson(res, saved ? 200 : 404, saved || { error: 'not_found' }, corsHeaders());
      } catch (e) {
        return sendJson(res, 400, { error: e.message }, corsHeaders());
      }
    },
  })),
  {
    // 决定（MEMORY_LIFE_REDESIGN_2026-11 §3.7，11-26）：你定下的事。夜里收拢的候选在待确认里，收下才进这里；你也可以直接加
    method: 'GET', path: '/v1/memory/decisions',
    handler: (req, res, { user }) => sendJson(res, 200, MemoryFileService.listDecisions(user.id), corsHeaders()),
  },
  {
    method: 'POST', path: '/v1/memory/decisions',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      // 你直接加的来源一律记 user（客户端给的 source 不收）
      const { source: _source, ...fields } = body;
      try {
        return sendJson(res, 200, MemoryFileService.saveDecision(user.id, { ...fields, source: 'user' }), corsHeaders());
      } catch (e) {
        return sendJson(res, 400, { error: e.message }, corsHeaders());
      }
    },
  },
  ...['PATCH', 'DELETE'].map((method) => ({
    method, path: '/v1/memory/decisions/:id',
    handler: async (req, res, { params, user }) => {
      if (method === 'DELETE') {
        const ok = MemoryFileService.deleteDecision(user.id, params.id);
        return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not_found' }, corsHeaders());
      }
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const { source: _source, ...fields } = body;
      try {
        const saved = MemoryFileService.saveDecision(user.id, fields, { id: params.id });
        return sendJson(res, saved ? 200 : 404, saved || { error: 'not_found' }, corsHeaders());
      } catch (e) {
        return sendJson(res, 400, { error: e.message }, corsHeaders());
      }
    },
  })),
  {
    // 回复下面那张小卡（MEMORY_UNDERSTANDING_LOOP_2026-11 §5.5 第 2 条）：这段对话里问过、还在等你答的那一题，没有回 { ask: null }；
    // 「聊聊」（§5.4 F）那段对话多带 talk，收尾以后客户端据此摆「这次聊到的」
    // 客户端在一条以问句收尾的回复写完以后、打开一段对话时读一次；答题走下面那条（where 'chat' + conv）
    method: 'GET', path: '/v1/memory/asks/pending',
    handler: (req, res, { u, user }) => {
      const conv = u.searchParams.get('conv');
      if (!conv || !conv.trim()) return sendJson(res, 400, { error: 'bad_conv' }, corsHeaders());
      const lang = u.searchParams.get('lang');
      // 「聊聊」那段对话多带 talk（第几题、收没收尾、问过的每一题现在记成什么），别的对话不带这个键；
      // 上一句打字答下了那一题（30 分钟内）多带 noted（哪一项、记成什么），回复下面那一行「记下了」用
      const talk = talkSummary(user.id, { conv, lang });
      const noted = notedChatAsk(user.id, { conv, lang });
      return sendJson(res, 200, { ask: openChatAsk(user.id, { conv, lang }), ...(talk ? { talk } : {}), ...(noted ? { noted } : {}) }, corsHeaders());
    },
  },
  {
    // 引导补齐（MEMORY_UNDERSTANDING_LOOP_2026-11 §5.4、§5.8，P0）：你在空界面 / 熟悉度卡上答了一题——认、填、不对、跳过。
    // 写进基础事实 / 时期 / 画像，记一笔问答账；回包带同一入口的下一题。题号见 memory/ask-bank.mjs 的 ASK_BANK
    method: 'POST', path: '/v1/memory/asks/:id',
    handler: async (req, res, { params, user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      try {
        return sendJson(res, 200, answerAsk(user.id, params.id, { action: body.action, value: body.value, option: body.option, where: body.where, conv: body.conv, lang: body.lang }), corsHeaders());
      } catch (e) {
        // 认得的错（题号不认识、值不合规矩、暂停记忆、没有可认的预填）原样回码；别的不把异常正文带出去
        const code = String(e?.code || e?.message || '');
        if (code === 'unknown_question') return sendJson(res, 404, { error: code }, corsHeaders());
        if (code === 'memory_paused' || code === 'nothing_to_confirm') return sendJson(res, 409, { error: code }, corsHeaders());
        if (/^bad_[a-z_]+$/.test(code)) return sendJson(res, 400, { error: code }, corsHeaders());
        console.error('[memory] answer ask failed:', e?.message || e);
        return sendJson(res, 500, { error: 'internal' }, corsHeaders());
      }
    },
  },
  {
    // 推测（MEMORY_UNDERSTANDING_LOOP_2026-11 §4.4）：画像里「推测」那一栏、熟悉度卡上「N 项推测」。只给你自己看；认 / 不对走上面的答题路由。
    // ?source=：只留依据里有这份资料的（导入结果页「读了「X」，有 N 处想跟你确认」，§5.4 末尾）
    method: 'GET', path: '/v1/memory/guesses',
    handler: (req, res, { u, user }) => sendJson(res, 200, openGuesses(user.id, { lang: u.searchParams.get('lang'), sourceId: u.searchParams.get('source') || null }), corsHeaders()),
  },
  {
    // L3 working memory
    method: 'GET', path: '/v1/memory/working',
    handler: (req, res, { user }) => sendJson(res, 200, MemoryFileService.getWorkingMemory(user.id), corsHeaders()),
  },
  {
    method: 'PUT', path: '/v1/memory/working',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      try {
        return sendJson(res, 200, MemoryFileService.updateWorkingMemory(user.id, body, { actor: 'user' }), corsHeaders());
      } catch (e) {
        return sendJson(res, 400, { error: e.message }, corsHeaders());
      }
    },
  },
  {
    // L4 episodic memory
    method: 'POST', path: '/v1/memory/episodes',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      // 'note' 是别名，当 important_info 收：手表「记一句」（GedoWatch APIClient）与 App 通知上口述回复的「记一句」
      // （mobile/lib/notifications.ts）一直发这个旧名，情节不认就回 400，App 的队列把 4xx 当最终失败出队，那句话就丢了。
      // 已装的版本改不了，服务端认。只认这一个；别的不认的类型照旧 400。/v1/memory/capture 没有发 note 的调用方，不加。
      const type = body.type === 'note' ? 'important_info' : String(body.type || '');
      const contentRaw = String(body.content_raw || '').trim();
      if (!type || !contentRaw) return sendJson(res, 400, { error: 'invalid_input: type and content_raw required' }, corsHeaders());
      const memGate = billing.checkEntitlement(user.id, 'memory');
      if (memGate) return sendJson(res, 402, memGate, corsHeaders());
      // 幂等键（APPLE_WATCH_EXECUTION_2026-09 §2.3）：手表「记一句」脱机入队、
      // 联网重放时只落一条记忆。不带该字段的调用方行为一字不变。
      const reqId = normalizeRequestId(body.client_request_id);
      if (reqId) {
        const prior = beginIdempotent(user.id, reqId);
        if (prior.state === 'replay') return sendJson(res, prior.status, prior.body, corsHeaders());
        if (prior.state === 'in_flight') return sendJson(res, 409, { error: 'request_in_flight' }, corsHeaders());
      }
      // 按人限速，与 POST /v1/memory/capture 共用一个桶。放在幂等之后：同一条的重放不占名额；被挡的把幂等键放掉，客户端过会儿能重发
      if (!memoryWriteAllow(user.id)) {
        if (reqId) abortIdempotent(user.id, reqId);
        return sendJson(res, 429, { error: 'rate_limited' }, { ...corsHeaders(), 'retry-after': '60' });
      }
      try {
        const tags = Array.isArray(body.tags) ? body.tags : [];
        const episode = MemoryFileService.addEpisode(user.id, {
          type,
          contentRaw,
          tags,
          source: body.source || 'text',
          writeOrigin: 'manual',      // mobile「记一笔」：用户亲笔（信任面 V1 §3.1）
          contentStruct: body.content_struct || { summary: contentRaw.slice(0, 80) },
          reminderDate: body.reminder_date || null,
          confidence: body.confidence,
          // 维度：用户选了就用（createEpisode 会钳制到标准 8 维）；没选走关键词兜底。
          ...dimensionsFor(body.dimensions, contentRaw, tags),
          // 事件发生时间（时间轴补录）：用户显式传入优先；否则从文本保守解析显式年份/日期
          // （best-effort，无显式过往时间则留 null 回退 created_at）。
          eventTime: body.event_time ?? parseEventTimeFromText(contentRaw),
        });
        embedEpisode(user.id, episode).catch(() => {}); // P1: embed-on-write (fire-and-forget)
        if (reqId) settleIdempotent(user.id, reqId, 200, episode);
        return sendJson(res, 200, episode, corsHeaders());
      } catch (e) {
        if (reqId) abortIdempotent(user.id, reqId);
        return sendJson(res, 400, { error: e.message }, corsHeaders());
      }
    },
  },
  {
    method: 'GET', path: '/v1/memory/episodes',
    handler: (req, res, { u, user }) => {
      const q = u.searchParams.get('q') || '';
      const type = u.searchParams.get('type') || undefined;
      const dimension = u.searchParams.get('dimension') || undefined;
      const sourceId = u.searchParams.get('source_id') || undefined;
      const origin = u.searchParams.get('origin') || undefined;
      const limit = parseInt(u.searchParams.get('limit') || '50');
      let episodes;
      if (q) {
        episodes = MemoryFileService.searchEpisodes(user.id, q, { limit });
        if (dimension) episodes = episodes.filter(ep => Array.isArray(ep.dimensions) && ep.dimensions.includes(dimension));
        if (sourceId) episodes = episodes.filter(ep => ep.source_id === sourceId);
      } else {
        episodes = MemoryFileService.listEpisodes(user.id, { type, limit, dimension, sourceId, origin });
      }
      return sendJson(res, 200, { episodes, total: episodes.length }, corsHeaders());
    },
  },
  {
    // 记忆固化（level: session|nightly|weekly|quarterly）
    method: 'POST', path: '/v1/memory/consolidate',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      const force = body?.force || false;
      const useLLM = body?.use_llm !== false;
      const level = body?.level || 'nightly';
      const isDeepRefresh = level === 'quarterly' || level === 'full';
      const consolidateGate = billing.checkEntitlement(
        user.id,
        isDeepRefresh ? 'profile_refresh' : 'smart',
        { feature: isDeepRefresh ? 'profile.deep_refresh' : 'memory.light_consolidate' }
      );
      if (consolidateGate) return sendJson(res, 402, consolidateGate, corsHeaders());
      const costSince = new Date().toISOString();   // 新额度规则按这之后的真实花费扣（quota-v2.mjs）；没开的人不看它
      try {
        const result = (useLLM && ENABLE_LLM)
          ? await consolidate(user.id, { force, level })
          : consolidateRuleBased(user.id);
        billing.recordUsage(user.id, isDeepRefresh ? 'profile.deep_refresh' : 'memory.light_consolidate', { costSince });
        return sendJson(res, 200, result, corsHeaders());
      } catch (e) {
        console.error('[API] Consolidation error:', e);
        return sendJson(res, 500, { error: 'consolidation_failed', detail: e.message }, corsHeaders());
      }
    },
  },
  {
    // 一键梳理记忆：大模型全量整理历史 + 智能分流（高置信自动入库，冲突/低置信进待确认）。
    method: 'POST', path: '/v1/memory/reorganize',
    handler: async (req, res, { user }) => {
      try {
        const result = await consolidateFull(user.id);
        // 生命之花八维评估同步刷新（await 刻意：前端梳理返回后立即 load()，
        // 要拿到新分与解读；LLM 失败不阻断梳理结果本身）
        await computeDimensionAssessment(user.id, { useLLM: true, trigger: 'reorganize' })
          .catch((e) => console.error('[API] reorganize dimension assess error:', e?.message));
        const pending = getPendingConflicts(user.id);
        return sendJson(res, 200, { ...result, pendingConflicts: pending.length }, corsHeaders());
      } catch (e) {
        console.error('[API] reorganize error:', e);
        return sendJson(res, 500, { error: 'reorganize_failed', detail: e.message }, corsHeaders());
      }
    },
  },
  {
    method: 'GET', path: '/v1/memory/stats',
    handler: (req, res, { user }) =>
      sendJson(res, 200, MemoryFileService.getMemoryStats(user.id, langOf(user.id)), corsHeaders()),
  },
  {
    // ── 关于我首屏聚合（IA v2 批次0）──────────────────────────────────────
    // 一次请求替代画像页的整批并发：profile/working/stats/conflicts/state/
    // narrative/identity/dimensions + 收件箱计数 + 活跃导入来源。
    //
    // 为什么值得单独一个端点：这些子调用各自只花几毫秒，贵的是**每个请求都要
    // 付一遍的鉴权**（requireUser → 整库读）。16 个并发请求就是 16 次，而且那
    // 一步是同步阻塞的，单线程下它们排队而不是并行 —— 画像页因此是全站扇出
    // 最大、也最慢的一屏。
    //
    // 纪律：这里每一项都必须与它替代的那条独立路由**走同一个函数**。
    // 曾经 narrative 这里读的是 MemoryFileService 的原始档（缺就是 null），而
    // /v1/memory/narrative 走的是引擎版（缺则按规则生成），前端换过来就会发现
    // 成长叙事卡莫名空了。改这里之前先确认对面那条路由调的是哪个。
    method: 'GET', path: '/v1/memory/overview',
    handler: async (req, res, { u, user }) => {
      // 与 /v1/memory/narrative 同参：引擎侧 normalizeWindow 收敛非法值到 30
      const w = parseInt(u.searchParams.get('window') || '30', 10);
      const profile = withoutHiddenPeople(MemoryFileService.getProfile(user.id), hiddenFor(u, user));
      const working = MemoryFileService.getWorkingMemory(user.id);
      const stats = MemoryFileService.getMemoryStats(user.id, langOf(user.id));
      const state = computeState(user.id);
      const narrative = await getNarrative(user.id, w);   // 引擎版，与那条路由一致
      const identity = await identityForPage(user.id);
      const dimensions = await getDimensionAssessment(user.id);
      // 只回条数：两个消费方（web/mobile 画像页）都只用 .length 画徽标，
      // 整份冲突列表属于收件箱的活，别让这个「可轮询」端点扛。
      const conflictsCount = getPendingConflicts(user.id).length;
      const inbox = buildInboxSnapshot(user, { itemsLimit: 0 }).counts;
      const sourcesActive = SourceStore.listSources(user.id)
        .filter((m) => ['queued', 'fetching', 'parsing', 'extracting'].includes(m.status))
        .map((m) => SourceStore.toPublicSource(m));
      // 熟悉度卡到「懂你」以后的下一步（读懂一个人 §6 第 4 条）：一生里最该补的那一段；按卡上画的那个百分比算。
      // 没有就不落键（和 /v1/me/episodes 的 event_time_inferred 一样），旧客户端与金样看到的回包不变
      const lifeGap = cardLifeGap(user.id, { percent: stats?.core_slots?.percent });
      return sendJson(res, 200, {
        profile, working, stats, state, narrative, identity, dimensions,
        conflicts_count: conflictsCount,
        inbox, sources_active: sourcesActive,
        ...(lifeGap ? { life_gap: lifeGap } : {}),
      }, corsHeaders());
    },
  },
  {
    // Current computed state (State Engine, P2)
    method: 'GET', path: '/v1/memory/state/current',
    handler: (req, res, { user }) => sendJson(res, 200, computeState(user.id), corsHeaders()),
  },
  {
    // Dynamic identity model (Identity Engine, P3)
    method: 'GET', path: '/v1/memory/identity',
    handler: async (req, res, { user }) => sendJson(res, 200, await identityForPage(user.id), corsHeaders()),
  },
  {
    method: 'GET', path: '/v1/memory/identity/versions',
    handler: (req, res, { user }) =>
      sendJson(res, 200, { versions: MemoryFileService.getIdentityVersions(user.id, { limit: 50 }) }, corsHeaders()),
  },
  {
    method: 'POST', path: '/v1/memory/identity/recompute',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      const version = await computeIdentity(user.id, { useLLM: body?.use_llm === true, trigger: 'manual' });
      return sendJson(res, 200, version, corsHeaders());
    },
  },
  {
    // Growth narrative / trajectory (Narrative Engine, P4)
    method: 'GET', path: '/v1/memory/narrative',
    handler: async (req, res, { u, user }) => {
      const w = parseInt(u.searchParams.get('window') || '30', 10);
      return sendJson(res, 200, await getNarrative(user.id, w), corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/memory/narrative/refresh',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      const report = await generateNarrative(user.id, parseInt(body?.window || '30', 10), { useLLM: body?.use_llm === true, trigger: 'manual' });
      return sendJson(res, 200, report, corsHeaders());
    },
  },
  {
    // ── 认知树 → 个人知识树/思维树──
    // GET 读缓存（无则规则派生并落盘）；POST 重梳（?llm=1 叠加 LLM 提炼，离线自动
    // 回退规则）；PATCH /nodes/:id 写「自己的思考」笔记（随缓存持久化，重梳保留）
    method: 'GET', path: '/v1/memory/cognition-tree',
    handler: async (req, res, { user }) => {
      const { getKnowledgeTree, treeForClient } = await import('../../memory/engines/cognition-tree.service.mjs');
      return sendJson(res, 200, treeForClient(await getKnowledgeTree(user.id)), corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/memory/cognition-tree',
    handler: async (req, res, { u, user }) => {
      const { buildKnowledgeTree, treeForClient } = await import('../../memory/engines/cognition-tree.service.mjs');
      const tree = await buildKnowledgeTree(user.id, { useLLM: u.searchParams.get('llm') === '1' });
      return sendJson(res, 200, treeForClient(tree), corsHeaders());
    },
  },
  {
    method: 'PATCH', path: '/v1/memory/cognition-tree/nodes/:nodeId',
    handler: async (req, res, { params, user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const { setNodeNote } = await import('../../memory/engines/cognition-tree.service.mjs');
      const node = await setNodeNote(user.id, params.nodeId, typeof body.note === 'string' ? body.note : '');
      return sendJson(res, node ? 200 : 404, node || { error: 'not_found' }, corsHeaders());
    },
  },
  {
    // ── 自传（全生命周期叙事，PHASE_2026-08 §2.3）──────────────────────
    // GET 读缓存（从未生成 → 空壳，前端引导「生成」）；POST 生成（LLM 可用则强模型
    // 润色，否则规则化按时间罗列）
    method: 'GET', path: '/v1/memory/autobiography',
    handler: (req, res, { user }) => sendJson(res, 200,
      getAutobiography(user.id) || { chapters: [], generated_at: null, source: null, episode_count: 0, empty: true },
      corsHeaders()),
  },
  {
    method: 'POST', path: '/v1/memory/autobiography',
    handler: async (req, res, { user }) => {
      // 用户主动生成：LLM 可用时默认走强模型润色（router 不可用则自动回退规则）。
      const doc = await generateAutobiography(user.id, { useLLM: true });
      return sendJson(res, 200, doc, corsHeaders());
    },
  },
  {
    // 生命之花八维 AI 评估（Dimension Engine）：读=永远有值（缺则规则生成，不触发 LLM）
    method: 'GET', path: '/v1/memory/dimensions',
    handler: async (req, res, { user }) => sendJson(res, 200, await getDimensionAssessment(user.id), corsHeaders()),
  },
  {
    method: 'POST', path: '/v1/memory/dimensions/recompute',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      const assessment = await computeDimensionAssessment(user.id, { useLLM: body?.use_llm === true, trigger: 'manual' });
      return sendJson(res, 200, assessment, corsHeaders());
    },
  },
  {
    // 你确认（或撤回）这一维现在的档（11-25）：body { confirmed?: boolean }，缺省确认。回整份评估，和 GET 同形。
    // 档变了以后原来的确认不算数（重评时处理）；这一维还评不出档 → 409，不认识的维 → 400。
    method: 'POST', path: '/v1/memory/dimensions/:dimension/confirm',
    handler: async (req, res, { params, user }) => {
      const body = await readJsonBody(req);
      try {
        const assessment = await confirmDimensionLevelFor(user.id, params.dimension, { confirmed: body?.confirmed !== false });
        return sendJson(res, 200, assessment, corsHeaders());
      } catch (e) {
        if (e?.code === 'not_scored') return sendJson(res, 409, { error: 'not_scored' }, corsHeaders());
        if (e?.code === 'invalid') return sendJson(res, 400, { error: 'unknown_dimension' }, corsHeaders());
        throw e;
      }
    },
  },
  {
    // Memory context preview with intent classification
    method: 'GET', path: '/v1/memory/context',
    handler: async (req, res, { u, user }) => {
      const q = u.searchParams.get('q') || '';
      const queryEmbedding = q ? await embedQuery(q) : null;
      const stateText = renderStateContext(computeState(user.id));
      const narrativeText = renderNarrativeContext(MemoryFileService.getNarrative(user.id, 30));
      const ctx = await buildMemoryContext(user.id, { query: q || null, maxEpisodes: 5, queryEmbedding, stateText, narrativeText });
      return sendJson(res, 200, ctx, corsHeaders());
    },
  },
  {
    // Intent classification preview
    method: 'GET', path: '/v1/memory/intent',
    handler: (req, res, { u, user }) => {
      // 在追的事只认目标表（G5），与对话里的意图分类同一份
      const result = classifyIntent(u.searchParams.get('q') || '', { activeGoals: trackedGoalsOf(user.id) });
      return sendJson(res, 200, result, corsHeaders());
    },
  },
  {
    // 「带走」直给（⟨09-30 I1⟩）：按目标渲染一份适配文本，护照页一键复制去粘给别家 AI。
    // 与 .gmp 包里 adapters/ 下的文件同一份渲染，只是不用再下包、解压。
    method: 'GET', path: '/v1/memory/export/adapter',
    handler: async (req, res, { u, user }) => {
      const { renderAdapterFor, ADAPTER_TARGETS } = await import('../../gmp/exporter.mjs');
      const target = String(u?.searchParams.get('target') || '').trim();
      const out = renderAdapterFor(user.id, target);
      if (!out) return sendJson(res, 400, { error: 'invalid_target', targets: ADAPTER_TARGETS }, corsHeaders());
      return sendJson(res, 200, out, { ...corsHeaders(), 'cache-control': 'no-store' });
    },
  },
  {
    // 逐条 Markdown = OKF v0.2 目录（NOWLEDGE R6-a）：给别的工具读的那一份；能回导的是 .gmp。
    // 缺省不含「不让 AI 提起」的（?include_excluded=1 才带上，带上的会标 gedo_ai_excluded）。
    method: 'GET', path: '/v1/memory/export.okf.zip',
    handler: async (req, res, { u, user }) => {
      try {
        const { buildOkfBundle } = await import('../../gmp/okf-export.mjs');
        const includeExcluded = u?.searchParams.get('include_excluded') === '1';
        const { accountTimezone } = await import('../../lib/timezone.mjs');
        const { buffer, filename, stats } = await buildOkfBundle(user.id, { includeExcluded, tz: accountTimezone(store.getSettings?.(user.id)) });
        store.addSecurityEvent({
          user_id: user.id, email: user.email, type: 'data_exported',
          ip: clientIp(req), user_agent: req.headers['user-agent'],
          detail: { format: 'okf', bytes: buffer.length, stats },
        });
        res.writeHead(200, {
          ...corsHeaders(req),
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="${filename}"`,
          'content-length': String(buffer.length),
          'x-okf-stats': JSON.stringify(stats),
        });
        res.end(buffer);
        return;
      } catch (e) {
        console.error('[okf] export failed', e);
        return sendJson(res, 500, { error: 'okf_export_failed', detail: e.message }, corsHeaders());
      }
    },
  },
  {
    // P1-A: GEDO Memory Pack (.gmp) 导出 —— open, importable。规范允许签名，但本实现**不签名**（manifest
    // encryption:'none'、无 signature 字段，导入也不验签）；对外不得说「带签名」。
    method: 'GET', path: '/v1/memory/export.gmp',
    handler: async (req, res, { u, user }) => {
      try {
        const { buildPack } = await import('../../gmp/exporter.mjs');
        // 对话原文 sidecar（§4.1）：**缺省带上** —— 导出是「把我的东西全带走」那一刻，
        // 默认少给一半是最糟的默认值。`?conversations=0` 给想要小包的人。
        const conversations = (u?.searchParams.get('conversations') ?? '1') !== '0';
        // display_name 是包里给人看的称呼：此前塞的是邮箱——每个包都带着一个能直接联系到本人的标识，
        // 而规范自己说它「不可信、自报」。有昵称给昵称，没有就不写。
        // 文件名的日期按账号时区、人名保留各国文字（12-08 回归 F1，与上面 OKF 导出同一个做法）。
        const { accountTimezone } = await import('../../lib/timezone.mjs');
        const { buffer, filename, asciiFilename, manifest, warnings, integrity } = await buildPack(user.id, {
          displayName: user.display_name || undefined, conversations, tz: accountTimezone(store.getSettings?.(user.id)),
        });
        // 安全事件（Q12）：数据可携带权被行使过一次。只记条数统计，不记内容。
        // PDPA 下「这个人什么时候导出过自己的数据」要能答得上来。
        store.addSecurityEvent({
          user_id: user.id, email: user.email, type: 'data_exported',
          ip: clientIp(req), user_agent: req.headers['user-agent'],
          detail: { format: 'gmp', bytes: buffer.length, stats: manifest.stats, warnings: warnings.length },
        });
        res.writeHead(200, {
          ...corsHeaders(req),
          'content-type': 'application/octet-stream',
          // `filename="…"` 只能放 ASCII，中文 / 日文名走 RFC 5987 的 `filename*`（认它的浏览器与 web 客户端优先用它）。
          'content-disposition': `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'content-length': String(buffer.length),
          'x-gmp-stats': JSON.stringify(manifest.stats),
          // 成功卡上的「包里还有 / 没放进去的」：人物、记录的条数与 omitted（不让 AI 碰的、不合格式的、超上限的）。
          // 只是数字，与 manifest.extra.integrity 同一份。
          'x-gmp-integrity': JSON.stringify({ counts: integrity?.counts || {}, omitted: integrity?.omitted || {} }),
          ...(warnings.length ? { 'x-gmp-warnings': String(warnings.length) } : {}),
        });
        res.end(buffer);
        return;
      } catch (e) {
        console.error('[gmp] export failed', e);
        return sendJson(res, 500, { error: 'gmp_export_failed', detail: e.message, code: e.code }, corsHeaders());
      }
    },
  },
  {
    // .gmp 导入（raw octet-stream ≤200MB，落临时文件；?dryRun=true 只校验不落库）
    method: 'POST', path: '/v1/memory/import',
    handler: async (req, res, { u, user }) => {
      // 单用户同时只允许一个导入（方案 §9 风险表）。没有这道闸时，同一个人在两个
      // 标签页各点一次「导入」，就是两份 200 MB 同时解包 —— 而这两个请求彼此毫不知情。
      if (gmpImportsInFlight.has(user.id)) {
        return sendJson(res, 409, { error: 'import_in_progress' }, corsHeaders());
      }
      let upload = null;
      try {
        upload = await readBodyToTempFile(req, { limit: GMP_PACK_MAX_BYTES });
      } catch (e) {
        if (e.code === 'PAYLOAD_TOO_LARGE') {
          return sendJson(res, 413, { error: 'payload_too_large', limit_bytes: GMP_PACK_MAX_BYTES }, corsHeaders());
        }
        return sendJson(res, 400, { error: 'bad_request', detail: e.message }, corsHeaders());
      }
      if (!upload.bytes) {
        upload.cleanup();
        return sendJson(res, 400, { error: 'empty_body' }, corsHeaders());
      }
      gmpImportsInFlight.add(user.id);
      try {
        const dryRun = u.searchParams.get('dryRun') === 'true';
        // 逐条勾选（D2-2）：取消掉的 episode id 顺 header 回来 —— body 是包本身
        // （octet-stream），没有第二个位置放 JSON。黑名单语义，所以不传 = 全导，
        // 与改动前一字不差。超上限**报错而不是截断**：默默丢掉用户取消的一半，
        // 等于把他明确不想要的东西照导进去。
        const excludeRaw = String(req.headers['x-gmp-exclude'] || '').trim();
        const excludeIds = excludeRaw ? excludeRaw.split(',').map((x) => x.trim()).filter(Boolean) : [];
        if (excludeIds.length > GMP_EXCLUDE_MAX) {
          upload.cleanup();
          gmpImportsInFlight.delete(user.id);
          return sendJson(res, 400, { error: 'too_many_excluded', limit: GMP_EXCLUDE_MAX }, corsHeaders());
        }
        const { importPack } = await import('../../gmp/importer.mjs');
        // 读一次盘换一份内存（而不是「攒 chunk 数组 + concat」的两份）。真正的
        // 流式解压要换一个 zip 库（JSZip 只吃整块），那是单独一件事 —— 这里先把
        // 峰值砍掉一半并把并发限成 1，量级就从 GB 回到了几百 MB。
        const bytes = await fsp.readFile(upload.path);
        return sendJson(res, 200, await importPack(user.id, bytes, { dryRun, excludeIds }), corsHeaders());
      } catch (e) {
        console.error('[gmp] import failed', e);
        // 不是记忆包的 zip（缺 manifest.json）、声明的 schema 认不出、空包——都是「你传的东西不对」，回 400 不是 500。
        const status = ['GMP_NOT_ZIP', 'GMP_BAD_JSON', 'GMP_SCHEMA_INVALID', 'GMP_MISSING_ENTRY', 'GMP_BAD_SCHEMA', 'GMP_EMPTY', 'GMP_BAD_INPUT'].includes(e.code) ? 400
                     : e.code === 'GMP_ENCRYPTED' || e.code === 'GMP_VERSION_TOO_NEW' ? 415
                     : e.code === 'GMP_ZIP_GUARD' ? 422
                     : 500;
        return sendJson(res, status, {
          error: 'gmp_import_failed',
          code: e.code || 'unknown',
          detail: e.message,
          ...(e.details ? { details: e.details } : {}),
        }, corsHeaders());
      } finally {
        gmpImportsInFlight.delete(user.id);
        upload.cleanup();
      }
    },
  },
  {
    // Conflict management
    method: 'GET', path: '/v1/memory/conflicts',
    handler: (req, res, { user }) => sendJson(res, 200, { conflicts: getPendingConflicts(user.id) }, corsHeaders()),
  },
  {
    method: 'POST', path: '/v1/memory/conflicts/resolve',
    handler: async (req, res, { user }) => {
      try {
        return sendJson(res, 200, await resolveAllConflicts(user.id), corsHeaders());
      } catch (e) {
        console.error('[API] Conflict resolution error:', e);
        return sendJson(res, 500, { error: 'conflict_resolution_failed', detail: e.message }, corsHeaders());
      }
    },
  },
  {
    method: 'POST', path: '/v1/memory/conflicts/resolve-single',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      try {
        const conflicts = MemoryFileService.getConflicts(user.id);
        const conflict = conflicts.find(c => c.id === body.conflict_id);
        if (!conflict) return sendJson(res, 404, { error: 'conflict_not_found' }, corsHeaders());
        MemoryFileService.resolveConflict(user.id, body.conflict_id, {
          resolution: body.resolution,
          resolved_value: body.resolved_value,
          reasoning: body.reasoning || 'User manual resolution',
        });
        // 用户确认采用新值（或合并）时，真正写入画像；保留原值则不动。
        let applied = false;
        if (body.resolution === 'accept_new' || body.resolution === 'merge') {
          try {
            MemoryFileService.applyConflictResolution(user.id, conflict.field, body.resolved_value ?? conflict.new_value, { hidden: hiddenPeople(store.listCardsAndKept(user.id)) });
            applied = true;
          } catch (e) {
            console.error('[API] applyConflictResolution failed:', e.message);
          }
        }
        return sendJson(res, 200, { success: true, applied }, corsHeaders());
      } catch (e) {
        return sendJson(res, 500, { error: 'resolution_failed', detail: e.message }, corsHeaders());
      }
    },
  },
  {
    // Goal management (L2 Working Memory)
    method: 'POST', path: '/v1/memory/goals',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      try {
        const wm = MemoryFileService.updateWorkingMemory(user.id, { add_goal: body }, { actor: 'user' });
        return sendJson(res, 200, { goals: wm.active_goals }, corsHeaders());
      } catch (e) {
        return sendJson(res, 500, { error: 'goal_creation_failed', detail: e.message }, corsHeaders());
      }
    },
  },
  {
    method: 'PUT', path: '/v1/memory/goals',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      try {
        const wm = MemoryFileService.updateWorkingMemory(user.id, { update_goal: body }, { actor: 'user' });
        return sendJson(res, 200, { goals: wm.active_goals }, corsHeaders());
      } catch (e) {
        return sendJson(res, 500, { error: 'goal_update_failed', detail: e.message }, corsHeaders());
      }
    },
  },
  {
    method: 'GET', path: '/v1/memory/consolidation-logs',
    handler: (req, res, { u, user }) => {
      const limit = parseInt(u.searchParams.get('limit') || '20');
      return sendJson(res, 200, { logs: MemoryFileService.getConsolidationLogs(user.id, { limit }) }, corsHeaders());
    },
  },
  {
    // Migrate legacy memoryItems to new system
    method: 'POST', path: '/v1/memory/migrate',
    handler: (req, res, { user }) => {
      try {
        return sendJson(res, 200, migrateMemoryItems(user.id), corsHeaders());
      } catch (e) {
        return sendJson(res, 500, { error: 'migration_failed', detail: e.message }, corsHeaders());
      }
    },
  },
  {
    method: 'POST', path: '/v1/memory/analyze',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const content = String(body.content || '').trim();
      if (!content) return sendJson(res, 400, { error: 'content required' }, corsHeaders());

      let analysis = null;

      if (ENABLE_LLM) {
        try {
          const llm = getLLMRouter();
          const lang = normalizeLang(store.getSettings(user.id)?.language);
          const zh = lang === 'zh';
          // Enum values (category/suggestedType/sentiment) stay identical across
          // languages — the client keys off them. Only free text (summary/entities/
          // tags) follows the account language so an English account never sees a
          // Chinese summary in the memories overview.
          //
          // 非 zh 分支走 outputLanguageDirective 而不是写死 "in English"：原来是
          // `zh ? 中文 : 英文` 的二分，日语账号会掉进英文分支，记忆页的 AI 摘要
          // 就成了英文（ja 屏上「AIサマリー」配一段英文）。
          //
          // summary 直接对用户说（10-06 走查 I5）：记忆页把它当「AI 摘要」横幅摆在时间轴上方，此前写成
          // 「The user lives in Singapore…」——在用户自己的页面上用第三人称说他，和下面第一人称的记忆卡也对不上。
          const llmPrompt = zh
            ? `分析以下内容，提取结构化信息：

  "${content}"

  返回JSON:
  {
    "summary": "一句话摘要，直接对用户说（用「你」），不要写成「用户…」",
    "category": "personal_trait|life_goal|task|emotion|experience|preference|skill",
    "suggestedType": "important_info|personal_trait|key_event|date_reminder|task_item",
    "keyEntities": ["实体"],
    "sentiment": "positive|neutral|negative",
    "confidence": 0.8,
    "suggestedTags": ["标签"],
    "needsClarification": false,
    "clarificationQuestion": "",
    "taskExtracted": null
  }`
            : `Analyze the following content and extract structured information.

  "${content}"

  ${outputLanguageDirective(lang)} This applies to summary, keyEntities, suggestedTags and clarificationQuestion. Keep the enum values (category / suggestedType / sentiment) exactly as listed, in English.

  Return JSON:
  {
    "summary": "one-sentence summary addressed to the user directly (\"You …\"; in Japanese leave the subject out), never \"The user …\"",
    "category": "personal_trait|life_goal|task|emotion|experience|preference|skill",
    "suggestedType": "important_info|personal_trait|key_event|date_reminder|task_item",
    "keyEntities": ["entity"],
    "sentiment": "positive|neutral|negative",
    "confidence": 0.8,
    "suggestedTags": ["tag"],
    "needsClarification": false,
    "clarificationQuestion": "",
    "taskExtracted": null
  }`;
          const result = await llm.chatToText([{ role: 'user', content: llmPrompt }], { temperature: 0.3 });
          try {
            analysis = JSON.parse(result.content.replace(/```json?\n?/g, '').replace(/```/g, ''));
          } catch { /* use fallback */ }
        } catch (e) {
          console.error('[API] Memory analyze LLM error:', e);
        }
      }

      if (!analysis) {
        const lower = content.toLowerCase();
        let category = 'experience';
        let suggestedType = 'important_info';
        const suggestedTags = [];

        if (lower.includes('擅长') || lower.includes('能力') || lower.includes('技能')) {
          category = 'skill'; suggestedType = 'personal_trait'; suggestedTags.push('self_awareness');
        } else if (lower.includes('目标') || lower.includes('想要') || lower.includes('计划')) {
          category = 'life_goal'; suggestedType = 'important_info'; suggestedTags.push('goal_related');
        } else if (lower.includes('完成') || lower.includes('待办') || lower.includes('需要')) {
          category = 'task'; suggestedType = 'task_item'; suggestedTags.push('goal_related');
        } else if (lower.includes('开心') || lower.includes('难过') || lower.includes('焦虑') || lower.includes('压力')) {
          category = 'emotion'; suggestedType = 'key_event'; suggestedTags.push('growth_journey');
        } else if (lower.includes('喜欢') || lower.includes('偏好') || lower.includes('习惯')) {
          category = 'preference'; suggestedType = 'personal_trait'; suggestedTags.push('self_awareness');
        }

        analysis = {
          summary: content.slice(0, 80),
          category,
          suggestedType,
          keyEntities: [],
          sentiment: 'neutral',
          confidence: 0.6,
          suggestedTags,
          needsClarification: false,
          clarificationQuestion: '',
          taskExtracted: category === 'task' ? { title: content.slice(0, 50), urgency: 'medium' } : null,
        };
      }

      return sendJson(res, 200, analysis, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1128-1146
    method: 'GET', path: '/v1/memory/archive/search',
    handler: async (req, res, { u, params, user }) => {
      const u2 = new URL(req.url, `http://${req.headers.host}`);
      const q = (u2.searchParams.get('q') || '').trim();
      if (!q) return sendJson(res, 400, { error: 'q_required' }, corsHeaders());
      const collectionId = (u2.searchParams.get('collection_id') || '').trim() || null;
      if (collectionId) {
        const { getCollection } = await import('../../memory/collection-store.mjs');
        if (!getCollection(user.id, collectionId)) {
          return sendJson(res, 404, { error: 'collection_not_found' }, corsHeaders());
        }
      }
      const limit = Math.max(1, Math.min(20, parseInt(u2.searchParams.get('limit') || '8', 10) || 8));
      const { archiveSearch } = await import('../../memory/archive-search.mjs');
      const items = await archiveSearch(user.id, { q, collectionId, limit });
      // truncated：命中 O3 线扫预算护栏，结果只覆盖最近扫到的那部分（UI 可提示）
      return sendJson(res, 200, { items, truncated: items.truncated === true }, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1241-1275
    method: 'POST', path: '/v1/memory/capture',
    handler: async (req, res, { u, params, user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());

      const type = String(body.type || '');
      const content_raw = String(body.content_raw || '').trim();
      const tags = Array.isArray(body.tags) ? body.tags.map(String) : [];
      const source = String(body.source || 'text');
      if (!type || !content_raw) return sendJson(res, 400, { error: 'invalid_input' }, corsHeaders());
      // 只收情节认得的类型（12-08 回归 F15）。以前什么类型都回 200：旧层条目落了，情节那半抛 Invalid episode type
      // 被吞掉——记忆列表（读情节）里看不到、只搜得到。web「记一笔」以前给的五种性质里有四种就这样丢了。
      if (!EPISODE_TYPES.includes(type)) return sendJson(res, 400, { error: 'invalid_type' }, corsHeaders());
      // 记忆条数闸，与 POST /v1/memory/episodes 同一道（F8）。12-22 起三档都不设条数上限，这道闸眼下不会拦人；挡脚本靠下面的按人限速
      const memGate = billing.checkEntitlement(user.id, 'memory');
      if (memGate) return sendJson(res, 402, memGate, corsHeaders());
      if (!memoryWriteAllow(user.id)) return sendJson(res, 429, { error: 'rate_limited' }, { ...corsHeaders(), 'retry-after': '60' });

      const content_struct = { summary: content_raw.slice(0, 80) };
      // v2 B5：双写走 captureMemory 单入口（互链 id）。原路径不做写后嵌入，交夜间 janitor 补嵌，保持不变。
      // strict：情节写不进去就是没记下——captureMemory 撤掉刚落的旧层条目再抛，这里回 500，不回 200 让人以为记下了。
      let captured;
      try {
        captured = captureMemory({
          store, userId: user.id, type, contentRaw: content_raw, tags, source,
          writeOrigin: 'manual',       // 手动记一笔：用户亲笔（信任面 V1 §3.1）
          contentStruct: content_struct,
          reminderDate: body.reminder_date || null,
          ...dimensionsFor(body.dimensions, content_raw, tags),
          eventTime: body.event_time ?? parseEventTimeFromText(content_raw),
          embed: false,
          strict: true,
        });
      } catch (e) {
        console.error('[API] capture failed:', e?.message || e);
        return sendJson(res, 500, { error: 'capture_failed' }, corsHeaders());
      }

      return sendJson(res, 200, captured.item, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1281-1295，原正则 /^\/v1\/memory\/([^/]+)$/
    method: 'PATCH', path: '/v1/memory/:id',
    handler: async (req, res, { u, params, user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());

      const patch = {};
      if (typeof body.content_raw === 'string') patch.content_raw = body.content_raw.trim();
      if (Array.isArray(body.tags)) patch.tags = body.tags.map(String);
      if (typeof body.type === 'string') patch.type = body.type;

      // 客户端不渲染机器标签（slot: 等），编辑后存回来的数组里没有它们 —— 由 store 从原行补回。
      const item = store.updateMemoryItem(user.id, params.id, patch, { preserveMachineTags: true });
      if (!item) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      return sendJson(res, 200, item, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1307-1338
    method: 'POST', path: '/v1/memory/import/external',
    handler: async (req, res, { user }) => {
      // ⟨09-30 I0-9，Q16⟩ 关闭。这是**绕过确认制直接落库**的旧管线（不查配额、不洗凭据、
      // 不开炸弹防护、任务在进程内跑、重启即丢）。09-07 起计数，要回答「还有谁在调」：
      // 两端客户端全仓零调用点，线上旧任务表 0 行；商店里的 App 版本都走来源接口。
      // 路由留着回 410 而不是删掉：万一真有漏网的老客户端，它拿到的是一句明确的
      // 「换地方了」，而不是一个 404 让人以为是网络问题。计数器照留。
      Metrics.incr('legacy_import_external_calls');
      console.warn('[legacy] POST /v1/memory/import/external (410)',
        'user=', user.id, 'ua=', String(req.headers['user-agent'] || '-').slice(0, 120));
      return sendJson(res, 410, { error: 'gone', use: '/v1/memory/sources' }, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1342-1348，原正则 /^\/v1\/memory\/import\/jobs\/([^/]+)$/
    method: 'GET', path: '/v1/memory/import/jobs/:jobId',
    handler: async (req, res, { u, params, user }) => {
      const job = store.getImportJob(user.id, params.jobId);
      if (!job) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      return sendJson(res, 200, { id: job.id, status: job.status, source: job.source, progress: job.progress, report: job.report, error: job.error }, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1354-1467
    method: 'POST', path: '/v1/memory/sources', auth: 'pat', scope: 'sources.write',
    handler: async (req, res, { u, params, user }) => {
      // 归集采集器可用带 sources.write 的 PAT 投递（M4「先立形状」；桌面/插件到
      // P5 才真正消费）。会话 token 一切照旧。
      // 配额闸门后移到 fields 组装之后（B2 唯一导入口）：
      //   入集 + extract 关（默认）= 纯档案——容量三件套，不占导入配额；
      //   入集 + extract 开        = 存档并提取——容量 + 导入配额双闸；
      //   不入集                   = 必须提取（纯档案必须入集，防容量闸旁路）——导入配额闸。
      let requestedCollectionId = null;
      let requestedExtract; // undefined=按位置取默认；true/false=用户显式选择
      // 抽取前预览（D2-1）：解析分块做完就停，等用户勾块。JSON 走 body.preview，
      // 文件走 ?preview=1（octet-stream 没有 body 可放参数）。
      let wantPreview = u.searchParams.get('preview') === '1';
      // 令牌打进来的（浏览器扩展、第三方脚本）＝采集器。渠道要盖 collector：对外分身
      // 的围栏按渠道判（source-store INGESTED_CHANNELS），记成 manual 围栏就不认它。
      const viaCollector = req.gedoAuth?.via === 'pat';
      const contentType = String(req.headers['content-type'] || '');
      let fields = null;
      let rawBuffer = null;
      // JSON 分支的入参要活到函数末尾（去重的 on_duplicate 在那儿用），
      // 所以提到块外声明——原来的块内 const 只在那个 if 里可见。
      let body = null;
      if (contentType.includes('application/json')) {
        body = await readJsonBody(req);
        if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_request' }, corsHeaders());
        requestedCollectionId = typeof body.collection_id === 'string' ? body.collection_id.trim() || null : null;
        if (typeof body.extract === 'boolean') requestedExtract = body.extract;
        if (body.preview === true) wantPreview = true;
        if (body.type === 'url') {
          const url = String(body.url || '').trim();
          if (!/^https?:\/\/\S+$/i.test(url)) return sendJson(res, 400, { error: 'bad_url' }, corsHeaders());
          fields = {
            type: 'url',
            // 'blog'：初见里贴的博客 / 主页——抓取时顺着它的订阅源读文章（source-pipeline stageFetchBlog）
            platform: body.platform === 'blog' ? 'blog' : null,
            title: String(body.title || '').trim() || url.replace(/^https?:\/\//i, '').slice(0, 120),
            origin: { url },
          };
        } else {
          const text = String(body.text || '').trim();
          if (!text) return sendJson(res, 400, { error: 'empty_body' }, corsHeaders());
          if (text.length > 200_000) return sendJson(res, 413, { error: 'text_too_long', limit_chars: 200_000 }, corsHeaders());
          // 正文来自某个网页时把出处记下（D1-a §3.3：浏览器扩展传正文、服务端不抓
          // URL —— 这样登录后才看得到的页面也采得了、不受 SSRF 名单限制、所见即所存，
          // 代价是清洗在客户端）。`origin.url` 是回链与日后去重的锚点。
          const fromUrl = /^https?:\/\/\S+$/i.test(String(body.url || '').trim())
            ? String(body.url).trim().slice(0, 2000)
            : null;
          // 「一分钟搬家」（I1）：把别家 AI 按我们的提示词吐出来的清单贴回来。标了格式，
          // 解析层按搬家清单认（零模型），认不出再退回提取并带警告。
          const isMove = body.format === 'memory_move';
          fields = {
            type: 'text',
            platform: body.platform || null, // 豆包/DeepSeek 等"指引+粘贴"路径会带平台标
            title: String(body.title || '').trim() || text.slice(0, 40),
            origin: { chars: text.length, ...(fromUrl ? { url: fromUrl } : {}) },
          };
          if (isMove) fields.origin.format = 'memory_move';
          rawBuffer = Buffer.from(text, 'utf8');
        }
      } else {
        // 文件/导出包（octet-stream）：?type=file|chat_export&platform=… + x-source-name(编码后文件名)
        let buf;
        try {
          buf = await readBodyBuffer(req, { limit: MAX_GMP_BYTES });
        } catch (e) {
          if (e.code === 'PAYLOAD_TOO_LARGE') return sendJson(res, 413, { error: 'payload_too_large', limit_bytes: MAX_GMP_BYTES }, corsHeaders());
          return sendJson(res, 400, { error: 'bad_request', detail: e.message }, corsHeaders());
        }
        if (!buf || !buf.length) return sendJson(res, 400, { error: 'empty_body' }, corsHeaders());
        requestedCollectionId = (u.searchParams.get('collection_id') || '').trim() || null;
        const extractParam = u.searchParams.get('extract');
        if (extractParam === '1') requestedExtract = true;
        else if (extractParam === '0') requestedExtract = false;
        let filename = String(req.headers['x-source-name'] || '');
        try { filename = decodeURIComponent(filename); } catch { /* 保留原样 */ }
        fields = {
          type: u.searchParams.get('type') === 'chat_export' ? 'chat_export' : 'file',
          platform: u.searchParams.get('platform') || null,
          title: filename.slice(0, 120) || null,
          origin: {
            filename: filename.slice(0, 200) || null,
            // App 传 .json 时不能把 application/json 写进 content-type（会走上面那支），真类型放在 x-source-mime
            mime: String(req.headers['x-source-mime'] || contentType).split(';')[0].trim() || null,
            size_bytes: buf.length,
          },
        };
        rawBuffer = buf;
      }
      if (viaCollector) fields.origin = { ...fields.origin, channel: 'collector', device: 'token' };
      // ── 编程会话（AI_CODING_SESSIONS_IMPORT_SPEC_2026-10 B 期）────────────────
      // 只认一条路：浏览器把 Claude Code / Codex 的会话文件洗成纯对话、你看过再传（chat_export 文件上传）。
      // 只出记忆候选：要提取、不入资料集（§7 第 2 条：会话原文不进替你翻原文的那几条路）。
      if (CodingUpload.isCodingPlatform(fields.platform)) {
        if (fields.type !== 'chat_export' || contentType.includes('application/json')) {
          return sendJson(res, 400, { error: 'coding_upload_file_only' }, corsHeaders());
        }
        if (requestedCollectionId || requestedExtract === false) {
          return sendJson(res, 400, { error: 'coding_sessions_extract_only' }, corsHeaders());
        }
        let prep;
        try {
          prep = CodingUpload.prepareCodingUpload(rawBuffer, { already: CodingUpload.importedSessionIds(user.id) });
        } catch (e) {
          if (String(e?.code || '').startsWith('coding_')) {
            return sendJson(res, 400, { error: e.code, ...(e.limit ? { limit: e.limit } : {}) }, corsHeaders());
          }
          throw e;
        }
        rawBuffer = prep.buffer;
        fields.origin = {
          ...fields.origin,
          channel: viaCollector ? 'collector' : 'manual',
          size_bytes: rawBuffer.length,
          conv_count: prep.kept,
          session_ids: prep.sessionIds,
          ...(prep.skippedDuplicates ? { skipped_duplicates: prep.skippedDuplicates } : {}),
        };
        requestedExtract = true;
      } else if (rawBuffer && CodingUpload.sniffRawCodingSession(rawBuffer.subarray(0, 64 * 1024).toString('utf8'))) {
        // 原样的会话文件从别的口子进来（普通上传 / 粘贴）：拦下，指路那一格——不拦就是整份原件
        // （连工具输出、文件内容）当普通文件存下，再被拍平成正文送去提取。
        return sendJson(res, 400, { error: 'coding_session_file' }, corsHeaders());
      }
      // B2 分层规则：extract 缺省时——入集默认纯档案、不入集默认提取（老行为）
      const willExtract = requestedCollectionId ? requestedExtract === true : requestedExtract !== false;
      if (!requestedCollectionId && requestedExtract === false) {
        // 纯档案必须入集：未归集+不提取的来源会绕开容量三件套，禁止
        return sendJson(res, 400, { error: 'collection_required_for_archive_only' }, corsHeaders());
      }
      // 拒绝过第三方 AI 共享的人（lib/ai-consent.mjs）：提取就是把正文交给模型服务商，
      // 在入口说清楚，而不是收下之后在队列里一块一块失败。只存档（不提取）不受影响。
      // 搬家清单例外：它走零模型的直通道，一个字都不发给模型服务商。万一格式不对退回
      // 提取，管线里的同意检查会照实记「没送去提取」（stageExtract），不会偷偷发出去。
      if (willExtract && aiSharingDeclined(user.id) && fields.origin?.format !== 'memory_move') {
        return sendJson(res, 403, { error: 'ai_consent_required' }, corsHeaders());
      }
      if (requestedCollectionId) {
        // 档案上传：归属校验 + 容量三件套（集数在建集时闸；这里闸文件数与字节）
        const { getCollection, archiveUsage } = await import('../../memory/collection-store.mjs');
        if (!getCollection(user.id, requestedCollectionId)) {
          return sendJson(res, 404, { error: 'collection_not_found' }, corsHeaders());
        }
        const tier = billing.resolveUserTier(user.id);
        const ent = getEntitlementsForTier(tier);
        const au = archiveUsage(user.id);
        const warn = process.env.ENTITLEMENT_MODE === 'warn';
        const upgradeTier = tier === 'free' ? 'pro' : 'ultra';
        if (!warn && au.files + 1 > ent.archiveFilesLimit) {
          return sendJson(res, 402, { error: 'quota_exceeded', resource: 'archive_files', upgrade_tier: upgradeTier, current_tier: tier }, corsHeaders());
        }
        const incomingBytes = rawBuffer ? rawBuffer.length : 0;
        if (!warn && au.bytes + incomingBytes > ent.archiveBytesLimit) {
          return sendJson(res, 402, { error: 'quota_exceeded', resource: 'archive_bytes', upgrade_tier: upgradeTier, current_tier: tier }, corsHeaders());
        }
        fields.collection_id = requestedCollectionId;
      }
      if (willExtract) {
        // 提取漏斗：来源数/月闸（ENTITLEMENT_MODE=warn 只记不拦）——开提取才占。
        // 走预览时**闸照查、计量推迟**（见下面 recordUsage 那处）：查闸是为了别让
        // 一个已经超额的用户白等一次 OCR + 分块；而计量要等他真的点了继续 ——
        // 预览完就走人的那次不该算他一次导入。
        const gate = billing.checkEntitlement(user.id, 'import_sources');
        if (gate && process.env.ENTITLEMENT_MODE !== 'warn') {
          return sendJson(res, 402, gate, corsHeaders());
        }
      }
      fields.purposes = { extract: willExtract };
      // 预览只对「要提取」的来源有意义：纯档案来源本来就不进提取漏斗。
      if (willExtract && wantPreview) fields.preview = { state: 'requested' };

      // ── 同一份东西传两次（信任面 V3 §7 K-2）─────────────────────────────
      // 此前是静默两份：档案里躺着两个一模一样的文件，提取跑两遍、配额扣两次、
      // 检索命中两条。这里在**入库前**认出来，把选择交回用户：跳过 / 仍然保存 /
      // 保存为新版本。判据是原文字节的 sha256（URL 来源另按 url 认），
      // 不猜「内容差不多」——那是提取层的事，不是文件层的事。
      // 文件分支是 octet-stream，没有 JSON body——用户在三选一对话框里点的那个词
      // 只能顺 query 回来。漏掉这一路的后果不是「少个参数」，是**文件重传永远
      // 过不去**：409 之后无论点哪个按钮都还是 409。
      const dupChoice = body?.on_duplicate ?? u.searchParams.get('on_duplicate');
      const onDuplicate = ['skip', 'keep', 'version'].includes(dupChoice) ? dupChoice : null;
      const incomingHash = rawBuffer && rawBuffer.length
        ? createHash('sha256').update(rawBuffer).digest('hex').slice(0, 32)
        : null;
      // URL 相同算重复**只对 type:'url' 成立**。那一路的正文是服务端按 URL 抓回来的，
      // 所以「同一个 URL」就是「同一份东西」。而 type:'text' 的 url 只是**出处标注**
      // ——浏览器扩展从一篇长文里划三段存三次，是三份不同的东西。不分开的话扩展的
      // 第二次划词采集永远撞 409，而用户完全看不出为什么（D1-a）。
      const urlIsIdentity = fields.type === 'url';
      if (!onDuplicate && (incomingHash || (urlIsIdentity && fields.origin?.url))) {
        const dup = SourceStore.listSources(user.id).find((m) =>
          (incomingHash && m.raw_hash === incomingHash)
          || (urlIsIdentity && fields.origin?.url && m.origin?.url && m.origin.url === fields.origin.url));
        if (dup) {
          return sendJson(res, 409, {
            error: 'duplicate_source',
            existing: SourceStore.toPublicSource(dup),
            // 客户端带 on_duplicate 再提交一次即可；三个词就是界面上那三个按钮。
            options: ['skip', 'keep', 'version'],
          }, corsHeaders());
        }
      }
      if (incomingHash) fields.raw_hash = incomingHash;
      if (onDuplicate === 'version') {
        const dupOf = body?.duplicate_of ?? u.searchParams.get('duplicate_of');
        if (typeof dupOf === 'string' && dupOf) fields.duplicate_of = dupOf;
      }

      const source = SourceStore.createSource(user.id, fields, rawBuffer);
      const weight = getEntitlementsForTier(billing.resolveUserTier(user.id)).importQueueWeight || 0;
      const job = enqueueJob({ type: 'source_ingest', user_id: user.id, source_id: source.id, priority: weight });
      const meta = SourceStore.updateSource(user.id, source.id, { job_id: job.id });
      if (willExtract && !fields.preview) {
        billing.recordUsage(user.id, 'memory.import_source', { force: true }); // 0 积分事件，仅计数导入配额（纯档案不占）
      }
      return sendJson(res, 200, {
        source: SourceStore.toPublicSource(meta),
        queue_position: getQueuePosition(job.id),
      }, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1469-1480
    method: 'GET', path: '/v1/memory/sources',
    handler: async (req, res, { u, params, user }) => {
      const metas = SourceStore.listSources(user.id);
      // 每份多一格「记住的最要紧一句」（12-25，图 88 每行写的就是它）；一条都没记住的没有这一格
      const remembered = metas.length
        ? rememberedBySource(MemoryFileService.listEpisodes(user.id, { limit: 100_000, includeExcluded: true, includeSuperseded: true }))
        : new Map();
      const sources = metas.map((m) => ({
        ...SourceStore.toPublicSource(m),
        queue_position: m.status === 'queued' && m.job_id ? getQueuePosition(m.job_id) : null,
        ...(remembered.has(m.id) ? { remembered: remembered.get(m.id) } : {}),
      }));
      const ent = getEntitlementsForTier(billing.resolveUserTier(user.id));
      const usage = billing.getMonthlyUsage(user.id);
      const limit = ent.importSourcesMonthly >= Number.MAX_SAFE_INTEGER ? null : ent.importSourcesMonthly;
      return sendJson(res, 200, { sources, quota: { used: usage.importSources, limit } }, corsHeaders());
    },
  },
  ...['GET', 'DELETE', 'PATCH'].map((method) => ({
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1484-1516，原正则 /^\/v1\/memory\/sources\/([^/]+)$/
    method, path: '/v1/memory/sources/:id',
    handler: async (req, res, { u, params, user }) => {
      const sourceId = params.id;
      const meta = SourceStore.getSource(user.id, sourceId);
      if (!meta) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      // PATCH：个人知识管理加工态 + 提炼笔记（PHASE_2026-08 §4）
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
        // 隐私档改判（信任面 V3 §7 K-1）：规则给的是初值，**用户说了算**。
        // 走 updateSource 而不是 setSourcePkm——两者改的是不同的东西，混在一个
        // 写入口里，将来加白名单时很容易把隐私字段一起放开给不该改的调用方。
        if ('privacy_level' in body || 'ai_processing_allowed' in body) {
          const privacyPatch = {};
          // 记下「这一档是用户亲手定的」：逐条放行只对规则给的初值生效（source-privacy.isContactOnlyPrivate）
          if ('privacy_level' in body) { privacyPatch.privacy_level = body.privacy_level; privacyPatch.privacy_set_by = 'user'; }
          if ('ai_processing_allowed' in body) {
            privacyPatch.ai_processing_allowed = body.ai_processing_allowed;
          }
          const m2 = SourceStore.updateSource(user.id, sourceId, privacyPatch);
          if (!m2) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
          // 刚放开的：关着的时候没算向量，现在就补，不等夜里（后台跑，算过的跳过）
          if (mayProcessWithAI(m2) && !mayProcessWithAI(meta)) {
            enqueueSourceEmbed(user.id, sourceId);
            embedRawForSource(user.id, sourceId).catch((e) => console.warn('[sources] raw embed failed:', e?.message || e));
          }
          if (!('pkm_state' in body) && !('pkm_note' in body)) {
            return sendJson(res, 200, SourceStore.toPublicSource(m2), corsHeaders());
          }
        }
        // 改名、换主题（MEMORY_UI_FIELD_SPEC_2026-11 §7.1 / §7.3）：只认这两个键，别的照旧不放行。
        // 主题必须是这个人自己的；null ＝ 移出主题。
        if ('title' in body || 'collection_id' in body) {
          const metaPatch = {};
          if ('title' in body) {
            const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
            if (!title) return sendJson(res, 400, { error: 'bad_title' }, corsHeaders());
            metaPatch.title = title;
          }
          if ('collection_id' in body) {
            if (body.collection_id === null) metaPatch.collection_id = null;
            else {
              const { getCollection } = await import('../../memory/collection-store.mjs');
              const col = typeof body.collection_id === 'string' ? getCollection(user.id, body.collection_id) : null;
              if (!col) return sendJson(res, 400, { error: 'bad_collection' }, corsHeaders());
              metaPatch.collection_id = col.id;
            }
          }
          const m3 = SourceStore.updateSource(user.id, sourceId, metaPatch);
          if (!m3) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
          if (!('pkm_state' in body) && !('pkm_note' in body)) {
            return sendJson(res, 200, SourceStore.toPublicSource(m3), corsHeaders());
          }
        }
        const patch = {};
        if ('pkm_state' in body) patch.state = body.pkm_state;
        if ('pkm_note' in body) patch.note = body.pkm_note;
        const updated = SourceStore.setSourcePkm(user.id, sourceId, patch);
        return sendJson(res, updated ? 200 : 404, updated ? SourceStore.toPublicSource(updated) : { error: 'not_found' }, corsHeaders());
      }
      if (method === 'GET') {
        const pending = store.listCaptures(user.id, { sourceId, status: 'pending', limit: 1000 }).length;
        const total = store.listCaptures(user.id, { sourceId, limit: 1000 }).length;
        return sendJson(res, 200, {
          source: {
            ...SourceStore.toPublicSource(meta),
            queue_position: meta.status === 'queued' && meta.job_id ? getQueuePosition(meta.job_id) : null,
          },
          candidates: { pending, total },
          ...todosPart(store.getSettings(user.id), meta),
        }, corsHeaders());
      }
      // DELETE：取消任务 + 清未决候选 + 删目录。已确认碎片保留（归用户记忆管理）。
      cancelJobsBySource(user.id, sourceId);
      store.deleteCapturesBySource(user.id, sourceId);
      SourceStore.deleteSource(user.id, sourceId);
      return sendJson(res, 200, { ok: true }, corsHeaders());
    },
  })),
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1522-1548，原正则 /^\/v1\/memory\/sources\/([^/]+)\/content$/
    method: 'GET', path: '/v1/memory/sources/:id/content',
    handler: async (req, res, { u, params, user }) => {
      const meta = SourceStore.getSource(user.id, params.id);
      if (!meta) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      const textOffset = Math.max(0, Number(u.searchParams.get('text_offset')) || 0);
      const textLimit = Math.min(50_000, Math.max(0, Number(u.searchParams.get('text_limit') ?? 20_000)) || 20_000);
      const chunksOffset = Math.max(0, Number(u.searchParams.get('chunks_offset')) || 0);
      const chunksLimitRaw = u.searchParams.get('chunks_limit');
      const chunksLimit = chunksLimitRaw === '0' ? 0 : Math.min(100, Math.max(1, Number(chunksLimitRaw) || 30));
      const fullText = SourceStore.readText(user.id, meta.id) || '';
      const chunks = chunksLimit === 0 ? [] : SourceStore.readChunks(user.id, meta.id);
      const chunksTotal = chunksLimit === 0 ? (meta.stats?.chunk_count || 0) : chunks.length;
      // 挑出来的那几句在原文的哪里（12-25，图 08 / 100）：带 marks=1 才算、才给；只给落在这一页里的
      const marks = u.searchParams.get('marks') === '1'
        ? marksIn(fullText, quotedItems(user.id, meta.id, { store, memory: MemoryFileService }), {
          chunks: () => (chunks.length ? chunks : SourceStore.readChunks(user.id, meta.id)), from: textOffset, to: textOffset + textLimit,
        })
        : null;
      return sendJson(res, 200, {
        text: { content: fullText.slice(textOffset, textOffset + textLimit), offset: textOffset, total: fullText.length },
        chunks: {
          items: chunks.slice(chunksOffset, chunksOffset + chunksLimit).map((c) => ({
            i: c.i,
            text: c.text,
            meta: c.meta || {},
            has_embedding: Array.isArray(c.embedding) && c.embedding.length > 0, // 转化"嵌入"环节是否成功（RAG 原始层）
          })),
          offset: chunksOffset,
          total: chunksTotal,
        },
        ...(marks ? { marks } : {}),
      }, corsHeaders());
    },
  },
  {
    // 资料里写着的待办：加上、不要（12-25，图 08 / 100）。加上的当场建成待办；两样都记下来，下次打开不再问。
    method: 'POST', path: '/v1/memory/sources/:id/todos',
    handler: async (req, res, { params, user }) => {
      const body = await readJsonBody(req);
      const meta = SourceStore.getSource(user.id, params.id);   // 收完请求体再读：连点两下，第二下要看得见第一下答了什么
      if (!meta) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      const [add, decline] = [body?.add, body?.decline].map((ids) => (Array.isArray(ids) ? ids : []));
      if (!add.length && !decline.length) return sendJson(res, 400, { error: 'bad_request' }, corsHeaders());
      const settings = store.getSettings(user.id);
      const answer = await answerTodos(user.id, meta, { add, decline }, { store, today: todayOf(settings) });
      if (!answer) return sendJson(res, 503, { error: 'tasks_unavailable' }, corsHeaders());
      const saved = SourceStore.updateSource(user.id, meta.id, {
        todos: settleTodos(SourceStore.getSource(user.id, meta.id)?.todos, answer),
      });
      return sendJson(res, 200, { added: answer.added, ...todosPart(settings, saved) }, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1554-1571，原正则 /^\/v1\/memory\/sources\/([^/]+)\/raw$/
    method: 'GET', path: '/v1/memory/sources/:id/raw',
    handler: async (req, res, { u, params, user }) => {
      const meta = SourceStore.getSource(user.id, params.id);
      if (!meta) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      const buf = SourceStore.readRaw(user.id, meta.id);
      if (!buf || !buf.length) return sendJson(res, 404, { error: 'no_raw' }, corsHeaders());
      const fallbackName = `${String(meta.title || meta.id).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60)}${meta.type === 'text' ? '.txt' : ''}`;
      const filename = meta.origin?.filename || fallbackName;
      const mime = meta.origin?.mime || (meta.type === 'text' ? 'text/plain; charset=utf-8' : 'application/octet-stream');
      res.writeHead(200, {
        ...corsHeaders(req),
        'content-type': mime,
        'content-length': buf.length,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      });
      return res.end(buf);
    },
  },
  {
    /**
     * 采集器可读的集合清单（D1-a）。
     *
     * 为什么不是直接放行 `/v1/me/collections`：那个端点回的是配额、字节数、成员统计
     * ——一份「我的账号用了多少」的报表。采集器要回答的问题只有一个：「存到哪个集合」。
     * 所以这里是**另一份投影**，只有 id 与名字，连 stats 都不给。
     *
     * 给 `sources.write` 读权是刻意的且仅此一处：选不了看不见的东西。红线（§3.4）管的
     * 是**写**——采集器拿不到 `memory.write`，没有任何绕过确认制的路径。
     */
    method: 'GET', path: '/v1/memory/collections', auth: 'pat', scope: 'sources.write',
    handler: async (req, res, { user }) => {
      const { listCollections } = await import('../../memory/collection-store.mjs');
      return sendJson(res, 200, {
        items: listCollections(user.id).map((c) => ({ id: c.id, name: c.name, system: !!c.system })),
      }, corsHeaders(req));
    },
  },
  {
    // ── 抽取前预览─────────────────────────
    // 块清单 + 首块候选样例。清单回的是**摘要不是正文**：整份资料的正文用户本来
    // 就有（是他传的），这里要答的是「哪几块值得提取」。
    method: 'GET', path: '/v1/memory/sources/:id/preview',
    handler: async (req, res, { params, user }) => {
      const meta = SourceStore.getSource(user.id, params.id);
      if (!meta) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      if (!meta.preview) return sendJson(res, 409, { error: 'no_preview', status: meta.status }, corsHeaders());
      const chunks = SourceStore.readChunks(user.id, params.id).map((c) => ({
        i: c.i,
        chars: String(c.text || '').length,
        heading: c.meta?.heading || null,
        conv_title: c.meta?.conv_title || null,
        part: c.meta?.part ?? null,
        // 150 字够认出「哦是那一节」。给全文等于把整份资料再传一遍。
        excerpt: String(c.text || '').trim().slice(0, 150),
      }));
      return sendJson(res, 200, {
        source: SourceStore.toPublicSource(meta),
        chunks,
        // state=requested 时分块还没做完，清单是空的——界面照此显示「还在解析」。
        ready: meta.preview.state !== 'requested',
      }, corsHeaders());
    },
  },
  {
    // 勾完继续：只提取选中的块。这是「导入配额真正被计上」的时刻（建来源时走预览
    // 的那一路刻意没计——预览完就走人的那次不该算他一次导入）。
    method: 'POST', path: '/v1/memory/sources/:id/preview/confirm',
    handler: async (req, res, { params, user }) => {
      const meta = SourceStore.getSource(user.id, params.id);
      if (!meta) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      if (meta.status !== 'preview') {
        return sendJson(res, 409, { error: 'not_in_preview', status: meta.status }, corsHeaders());
      }
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const total = SourceStore.readChunks(user.id, params.id).length;
      // 缺省 = 全部。显式给了空数组是「一块都不要」——那不是错误，用户可以只
      // 留档案不提记忆（管线会走到 extract_skipped_unselected 那条分支）。
      let chunks = null;
      if (Array.isArray(body.chunks)) {
        chunks = [...new Set(body.chunks.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < total))];
        if (chunks.length !== body.chunks.length) {
          // 越界的块号必须报错不能静默丢：静默丢 = 用户以为勾了 10 块、实际跑了 7 块。
          return sendJson(res, 400, { error: 'bad_chunks', chunk_count: total }, corsHeaders());
        }
      }
      const gate = billing.checkEntitlement(user.id, 'import_sources');
      if (gate && process.env.ENTITLEMENT_MODE !== 'warn') {
        return sendJson(res, 402, gate, corsHeaders());
      }
      const weight = getEntitlementsForTier(billing.resolveUserTier(user.id)).importQueueWeight || 0;
      const job = enqueueJob({ type: 'source_ingest', user_id: user.id, source_id: meta.id, priority: weight });
      const updated = SourceStore.updateSource(user.id, meta.id, {
        // preview 整体替换（updateSource 只对 progress/stats 做合并）：留着旧的
        // sample 只会让「已经继续了的来源」还挂着一份过期样例。
        preview: { ...meta.preview, state: 'confirmed', sample: [], ...(chunks ? { chunks } : {}) },
        status: 'queued',
        error: null,
        job_id: job.id,
      });
      billing.recordUsage(user.id, 'memory.import_source', { force: true });
      return sendJson(res, 200, {
        source: SourceStore.toPublicSource(updated),
        queue_position: getQueuePosition(job.id),
        chunks_selected: chunks ? chunks.length : total,
      }, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1579-1604，原正则 /^\/v1\/memory\/sources\/([^/]+)\/extract$/
    method: 'POST', path: '/v1/memory/sources/:id/extract',
    handler: async (req, res, { u, params, user }) => {
      const meta = SourceStore.getSource(user.id, params.id);
      if (!meta) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      // 三种情况可以（再）提取：
      //   · 档案转记忆：当初只存档、没开提取（B2 单行道）；
      //   · 当初因为隐私档或 AI 共享同意被跳过、现在放行了（I0-4）。此前改判之后没有
      //     任何一条路能重新提取——`/extract` 认为它「已经在提取」，`/retry` 只认失败态，
      //     删掉重传又会被判成同一档；
      //   · 读到一半他关掉的、现在放行了：从停下的地方接着读。传的时候已经算过一次导入，不再算。
      const skippedBefore = !!(meta.stats?.extract_skipped_privacy || meta.stats?.extract_skipped_consent);
      const reExtract = skippedBefore && meta.status === 'done';
      const halfRead = !!meta.stats?.extract_stopped_privacy && ['done', 'review'].includes(meta.status);
      if (meta.purposes?.extract !== false && !reExtract && !halfRead) {
        return sendJson(res, 409, { error: 'already_extracting' }, corsHeaders());
      }
      if (!mayProcessWithAI(meta)) {
        return sendJson(res, 409, { error: 'privacy_blocked' }, corsHeaders());
      }
      if (aiSharingDeclined(user.id)) {
        return sendJson(res, 403, { error: 'ai_consent_required' }, corsHeaders());
      }
      const gate = halfRead ? null : billing.checkEntitlement(user.id, 'import_sources');
      if (gate && process.env.ENTITLEMENT_MODE !== 'warn') {
        return sendJson(res, 402, gate, corsHeaders());
      }
      const weight = getEntitlementsForTier(billing.resolveUserTier(user.id)).importQueueWeight || 0;
      const job = enqueueJob({ type: 'source_ingest', user_id: user.id, source_id: meta.id, priority: weight });
      const updated = SourceStore.updateSource(user.id, meta.id, {
        purposes: { ...(meta.purposes || { archive: true }), extract: true },
        status: 'queued',
        error: null,
        job_id: job.id,
        ...(reExtract ? { extract_cursor: null, extract_totals: null } : {}),
        stats: { extract_skipped_privacy: 0, extract_skipped_consent: 0, ...(halfRead ? { extract_stopped_privacy: 0 } : {}) },
      });
      if (!halfRead) billing.recordUsage(user.id, 'memory.import_source', { force: true }); // 开提取才计导入配额
      return sendJson(res, 200, {
        source: SourceStore.toPublicSource(updated),
        queue_position: getQueuePosition(job.id),
      }, corsHeaders());
    },
  },
  {
    // ← 自 handleRequest if 链迁入（v2 B1）：原 L1609-1630，原正则 /^\/v1\/memory\/sources\/([^/]+)\/retry$/
    method: 'POST', path: '/v1/memory/sources/:id/retry',
    handler: async (req, res, { u, params, user }) => {
      const sourceId = params.id;
      const meta = SourceStore.getSource(user.id, sourceId);
      if (!meta) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      if (meta.status !== 'failed' && meta.status !== 'canceled') {
        return sendJson(res, 409, { error: 'not_retryable', status: meta.status }, corsHeaders());
      }
      const weight = getEntitlementsForTier(billing.resolveUserTier(user.id)).importQueueWeight || 0;
      const job = enqueueJob({ type: 'source_ingest', user_id: user.id, source_id: sourceId, priority: weight });
      const updated = SourceStore.updateSource(user.id, sourceId, {
        status: 'queued',
        error: null,
        job_id: job.id,
        progress: { chunks_done: 0, chunks_total: 0, candidates_created: 0, entities_suggested: 0 },
      });
      return sendJson(res, 200, {
        source: SourceStore.toPublicSource(updated),
        queue_position: getQueuePosition(job.id),
      }, corsHeaders());
    },
  },

  // ══════════════════════════════════════════════════════════════════════════
  //  学习层 K0 · 知识笔记与概念
  //
  //  档案层解决「查得到我给它的资料」，这一层是**提炼出来的知识本身**：有类型、
  //  有关系、有有效期、有掌握度。检索只回卡片不回正文（渐进披露），正文按需取。
  // ══════════════════════════════════════════════════════════════════════════
  {
    method: 'GET', path: '/v1/memory/knowledge/search',
    handler: async (req, res, { user }) => {
      const u2 = new URL(req.url, `http://${req.headers.host}`);
      const limit = Math.max(1, Math.min(50, parseInt(u2.searchParams.get('limit') || '10', 10) || 10));
      const K = await import('../../memory/knowledge-store.mjs');
      const out = K.searchKnowledge(user.id, u2.searchParams.get('q') || '', {
        limit,
        includeExpired: u2.searchParams.get('include_expired') === '1',
        timezone: store.getSettings(user.id)?.timezone,
      });
      return sendJson(res, 200, out, corsHeaders());
    },
  },
  {
    method: 'GET', path: '/v1/memory/knowledge/usage',
    handler: async (req, res, { user }) => {
      const K = await import('../../memory/knowledge-store.mjs');
      return sendJson(res, 200, K.knowledgeUsage(user.id), corsHeaders());
    },
  },
  {
    method: 'GET', path: '/v1/memory/knowledge/events',
    handler: async (req, res, { user }) => {
      const u2 = new URL(req.url, `http://${req.headers.host}`);
      const limit = Math.max(1, Math.min(500, parseInt(u2.searchParams.get('limit') || '100', 10) || 100));
      const K = await import('../../memory/knowledge-store.mjs');
      return sendJson(res, 200, {
        events: K.listEvents(user.id, { limit, entityId: u2.searchParams.get('entity_id') || null }),
      }, corsHeaders());
    },
  },
  {
    // ⟨09-07 D3⟩ AI 综述收编为 `summary` 知识笔记。
    //
    // 旧路径是 POST /v1/me/mindmaps/generate → 一份 .md 躺进 mindmaps/ 历史列表：
    // 贵、生成即过时、且和「提炼」这个概念各说各话。现在它就是笔记里的一条——
    // 能进图谱、能建关系、能被 knowledge/search 命中。计费口径不变（次数制
    // mindmap_summary，不耗智能点）。
    method: 'POST', path: '/v1/memory/knowledge/summarize',
    handler: async (req, res, { user }) => {
      const gate = billing.checkEntitlement(user.id, 'mindmap_summary');
      if (gate && process.env.ENTITLEMENT_MODE !== 'warn') {
        return sendJson(res, 402, gate, corsHeaders());
      }
      const K = await import('../../memory/knowledge-store.mjs');
      const { mindmapService } = await import('../../memory/mindmap.service.mjs');
      try {
        const out = await mindmapService.generateSummaryText(user.id, {
          language: store.getSettings(user.id)?.language,
          todayCount: K.countSummariesToday(user.id),
        });
        // 档案层没有任何文件时不调 LLM，也不计次——空综述不该花用户的额度
        if (!out) return sendJson(res, 200, { note: null, message: 'no_archive_sources' }, corsHeaders());
        const note = K.createNote(user.id, {
          title: out.title,
          body: out.content,
          type: 'summary',
        }, { actor: 'system' });
        billing.recordUsage(user.id, 'mindmap.summary', { force: true }); // 0 积分事件，仅计次
        return sendJson(res, 200, { note }, corsHeaders());
      } catch (e) {
        if (e?.code === 'daily_limit') {
          return sendJson(res, 429, { error: 'daily_limit', message: e.message }, corsHeaders());
        }
        throw e;
      }
    },
  },
  {
    // 旧 AI 综述（mindmaps/*.md）一次性升为 summary 笔记。幂等，不删 .md。
    method: 'POST', path: '/v1/memory/knowledge/migrate-mindmaps',
    handler: async (req, res, { user }) => {
      const K = await import('../../memory/knowledge-store.mjs');
      const { mindmapService } = await import('../../memory/mindmap.service.mjs');
      return sendJson(res, 200, K.migrateMindmaps(user.id, mindmapService), corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/memory/knowledge/migrate-pkm',
    handler: async (req, res, { user }) => {
      // 幂等：已迁过的来源靠 source meta 上的指针跳过，重复调用不会造第二条。
      const K = await import('../../memory/knowledge-store.mjs');
      return sendJson(res, 200, K.migratePkmNotes(user.id, SourceStore), corsHeaders());
    },
  },
  {
    method: 'GET', path: '/v1/memory/knowledge/notes',
    handler: async (req, res, { user }) => {
      const u2 = new URL(req.url, `http://${req.headers.host}`);
      const K = await import('../../memory/knowledge-store.mjs');
      return sendJson(res, 200, {
        notes: K.listNotes(user.id, {
          status: u2.searchParams.get('status') || 'active',
          type: u2.searchParams.get('type') || null,
          mastery: u2.searchParams.get('mastery') || null,
        }),
      }, corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/memory/knowledge/notes',
    // writtenBy：智伴在对话里替他存的才有，进程内调用给（操作目录）。真的 HTTP 请求给不出来，请求体里写了也不认；下面 PATCH 同
    handler: async (req, res, { user, writtenBy }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      if (!String(body.title || '').trim()) return sendJson(res, 400, { error: 'title_required' }, corsHeaders());
      const K = await import('../../memory/knowledge-store.mjs');
      // 有效期只给日期时按账号时区落到那天的起止
      const note = K.createNote(user.id, body, { timezone: store.getSettings(user.id)?.timezone, writtenBy });
      return sendJson(res, 201, note, corsHeaders());
    },
  },
  ...['GET', 'PATCH', 'DELETE'].map((method) => ({
    method, path: '/v1/memory/knowledge/notes/:id',
    handler: async (req, res, { params, user, writtenBy }) => {
      const K = await import('../../memory/knowledge-store.mjs');
      if (method === 'GET') {
        const note = K.getNote(user.id, params.id);
        return sendJson(res, note ? 200 : 404, note || { error: 'not_found' }, corsHeaders());
      }
      if (method === 'DELETE') {
        // 软删：置 archived，正文与事件都留着。30 天后夜里那一趟真删（memory/deleted-notes.mjs）
        const row = K.archiveNote(user.id, params.id);
        return sendJson(res, row ? 200 : 404, row || { error: 'not_found' }, corsHeaders());
      }
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      try {
        const row = K.updateNote(user.id, params.id, body, { timezone: store.getSettings(user.id)?.timezone, writtenBy });
        return sendJson(res, row ? 200 : 404, row || { error: 'not_found' }, corsHeaders());
      } catch (e) {
        // 掌握度降级是**拒绝**不是忽略：静默忽略会让调用方以为改成功了。
        return sendJson(res, 409, { error: 'mastery_regression', message: String(e?.message || e) }, corsHeaders());
      }
    },
  })),
  {
    // 把删掉的一份找回来：删是软删（正文与事件都在），`?status=archived` 列得出哪几份、`deleted_at` 是删的那一刻，满 30 天就真没了。
    // 本来就在的原样回，不算错——两台设备先后点了找回，后到的那次不该看见失败。
    method: 'POST', path: '/v1/memory/knowledge/notes/:id/restore',
    handler: async (req, res, { params, user }) => {
      const K = await import('../../memory/knowledge-store.mjs');
      const row = K.restoreNote(user.id, params.id);
      return sendJson(res, row ? 200 : 404, row || { error: 'not_found' }, corsHeaders());
    },
  },
  {
    method: 'GET', path: '/v1/memory/knowledge/concepts',
    handler: async (req, res, { user }) => {
      const K = await import('../../memory/knowledge-store.mjs');
      return sendJson(res, 200, { concepts: K.listConcepts(user.id) }, corsHeaders());
    },
  },
  {
    method: 'POST', path: '/v1/memory/knowledge/concepts',
    handler: async (req, res, { user }) => {
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      if (!String(body.title || '').trim()) return sendJson(res, 400, { error: 'title_required' }, corsHeaders());
      const K = await import('../../memory/knowledge-store.mjs');
      return sendJson(res, 201, K.createConcept(user.id, body), corsHeaders());
    },
  },
  ...['GET', 'PATCH', 'DELETE'].map((method) => ({
    method, path: '/v1/memory/knowledge/concepts/:id',
    handler: async (req, res, { params, user }) => {
      const K = await import('../../memory/knowledge-store.mjs');
      if (method === 'GET') {
        const c = K.getConcept(user.id, params.id);
        return sendJson(res, c ? 200 : 404, c || { error: 'not_found' }, corsHeaders());
      }
      if (method === 'DELETE') {
        const row = K.archiveConcept(user.id, params.id);
        return sendJson(res, row ? 200 : 404, row || { error: 'not_found' }, corsHeaders());
      }
      const body = await readJsonBody(req);
      if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
      const row = K.updateConcept(user.id, params.id, body);
      return sendJson(res, row ? 200 : 404, row || { error: 'not_found' }, corsHeaders());
    },
  })),
  ];
}
