// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆引擎要宿主提供的端口。引擎只认这里的接口：
 *   嵌入装法       从 account / connect / tasks / records / chat 各自 manifest 的 providePorts 装载器（createPorts(host)）收齐，注入 host.ports
 *   gedo-memory   单机宿主（本地账号 + PAT + 配额配置）提供同一组
 *   测试 / 假宿主  ./fake-ports.mjs
 * 内核的有状态部分（store 切片、llm、队列、事件总线、钥匙、日志）不在这里，经 host.kernel 与 host.emit / host.on（core/kernel/contract/host.mjs）。
 *
 * 实现方照着每个方法的 args（参数）与 returns（返回值）写；它们就是签名，组合根与 assertPorts 按方法名校验。
 * 每个方法的 replaces 写着它代替旧树里哪一处直接调用：
 *   'store.<方法>'           旧 lib/store.mjs 的方法（scripts/cuts.mjs STORE_METHOD_OWNER 指向这里）
 *   '<旧文件>#<符号>'         引擎今天伸出去的 import（migration/plan.json outEdges）
 *   'cloud:<上面两种之一>'     记忆引擎自己不再调、只有闭源的收件地址经同一个口在调：
 *                            端口形状照旧（connect / avatar 照旧提供），test/ports.test.mjs 在那个目录在的时候查它真在那边被调
 * test/ports.test.mjs 守着两条：施工单里每个 port:* 都落在某个方法的 replaces 里；replaces 里写的每一处施工单里都真有。
 * 这个文件只 import 自己。
 */

const m = (args, returns, replaces) => Object.freeze({ args, returns, replaces: Object.freeze(replaces) });

/**
 * 11-03 按适配器复核定稿：每个方法的参数与返回值就是引擎今天调用时的形状（旧树原样），不是想象的干净接口——
 * 换装时上层模块照这个实现，引擎一行不改。同步 / 异步按旧树：标「同步」的不许回 Promise（引擎在普通 if 里直接用）。
 */
export const PORTS = Object.freeze({
  identity: Object.freeze({
    provider: 'account',
    methods: Object.freeze({
      user: m('(userId)', '用户行 { id, email, name?, created_at, … } | null（同步）', ['store.getUserById']),
      settings: m('(userId)', 'settings 行，缺省值已补齐（同步；旧 getSettings 的形状：language、privacy_settings、reply_preferences …）', ['store.getSettings']),
      settingsRow: m('(userId)', 'settings 原始行 | null（同步）', ['store.getSettingsRow']),
      patchSettings: m('(userId, patch)', 'void —— 只许记忆自己的键（reply_preferences、privacy_settings.pause_memory 等）', ['store.updateSettings']),
    }),
  }),
  consent: Object.freeze({
    provider: 'account',
    methods: Object.freeze({
      aiSharingDeclined: m('(userId)', 'boolean（同步）—— 旧口径：settings.ai_consent.status === "declined"', ['kernel:lib/ai-consent.mjs#aiSharingDeclined']),
    }),
  }),
  quota: Object.freeze({
    provider: 'account',
    methods: Object.freeze({
      entitlementsForTier: m('(tier)', '旧 TierEntitlements 表（extractChunksHourly、extractChunksMonthly、importQueueWeight、importSourcesMonthly、archiveFilesLimit、archiveBytesLimit、memoryItemsLimit …）；不限的写法照旧表：条数上限（memoryItemsLimit、activeGoalsLimit、recordsLimit）给 null，计数类上限给 Number.MAX_SAFE_INTEGER（引擎拿它们做减法，null 会算成 0；自托管照 OSS_ENTITLEMENTS）；未知 / 缺省档按 free（同步）', ['lib/entitlements.mjs#getEntitlementsForTier']),
      sinceLastReset: m('(events)', 'events —— 只留最后一次 admin.usage_reset 之后的（纯函数，口径在 account）', ['lib/usage-tally.mjs#sinceLastReset']),
      usageEvents: m('(userId, { limit })', '用量事件行[]（同步）', ['store.listUsageEvents']),
      check: m('(userId, kind, opts)', '{ error:"quota_exceeded", resource, upgrade_tier, current_tier } | null（同步）—— 旧 billing.checkEntitlement；kind ∈ memory · import_sources · mindmap_summary · smart · profile_refresh；kind memory 时 opts.count 是引擎自己数的条数', ['services/billing.service.mjs#createBillingService']),
      monthlyUsage: m('(userId)', '{ smart, visitor, images, profileRefresh, importSources, mindmapSummary, billingPeriod }（同步）—— 旧 billing.getMonthlyUsage', ['services/billing.service.mjs#createBillingService']),
    }),
  }),
  metering: Object.freeze({
    provider: 'account',
    methods: Object.freeze({
      recordUsage: m('(userId, feature, opts)', 'null | { event, warned, overLimit, firstFreeProfile, creditsDeducted } —— 旧 billing.recordUsage；opts 带 credits、force、llmCalls、model、inputTokens、outputTokens、estimatedCostUsd …', ['services/billing.service.mjs#createBillingService']),
      telemetry: m('(userId, event, props)', 'void —— 只记计数，不带正文（删号按人清）', ['skills/telemetry.mjs#trackSkillEvent']),
    }),
  }),
  principal: Object.freeze({
    provider: 'connect',
    methods: Object.freeze({
      resolve: m('(req, user)', '旧主体形状 { kind, pat_id, conn_id, client_id, rate_key, user_id, scopes, redact_pii, label, host } | null', ['services/memory-access.service.mjs#principalOfRequest']),
      connectionOf: m('(principal)', '{ source: { key, label, host, … }, key, prefs: { sessions, assistant }, share, redactPii }', ['services/memory-access.service.mjs#connectionOf']),
      allowRequest: m('(rateKey)', 'boolean（同步）—— rateKey＝principal.rate_key', ['mcp/rate-buckets.mjs#allowRequest']),
      allowSessionIngest: m('(rateKey)', 'boolean（同步）', ['mcp/rate-buckets.mjs#allowSessionIngest']),
      sessionRetryAfterSec: m('(rateKey)', 'number（同步）', ['mcp/rate-buckets.mjs#sessionRetryAfterSec']),
      share: m('(userId, key)', 'share 行 | null', ['store.getConnectionShare']),
      listPats: m('(userId)', 'object[]', ['store.listPats']),
      touchPat: m('(patId)', 'void', ['store.touchPat']),
      audit: m('(entry)', 'auditId', ['store.addPatAudit']),
      attachAuditRefs: m('(auditId, refs, userId)', 'boolean —— 行不在（或不是这个人的）回 false', ['store.attachPatAuditRefs']),
      listOAuthConnections: m('(userId)', 'object[]', ['store.listOAuthConnections']),
    }),
  }),
  syncConnections: Object.freeze({
    // 12-11 起整个端口只有收件地址在用；记忆引擎自己不调
    provider: 'connect（同步连接、收件地址 → 主人、来源策略）',
    methods: Object.freeze({
      list: m('(userId, opts)', 'object[]', ['cloud:store.listSyncConnections', 'cloud:services/sync-connections.service.mjs#SyncConnectionService']),
      get: m('(userId, id)', 'object | null', ['cloud:store.getSyncConnection']),
      create: m('(userId, fields)', 'object', ['cloud:store.createSyncConnection']),
      update: m('(userId, id, patch)', 'object | null', ['cloud:store.updateSyncConnection']),
      remove: m('(userId, id, purge)', '{ ok: true, purged_sources } —— 抛 code not_found / invalid_input（purge ∈ archive · keep_archive）；archive 时连接经记忆契约 sources.list / sources.delete 清来源', ['cloud:services/sync-connections.service.mjs#SyncConnectionService']),
      findInboundAddress: m('(localPart)', '同步连接整行，或 { user_id, connection_id }（适配器再 get 一次）| null', ['cloud:store.findSyncConnectionByInboundLocal']),
    }),
  }),
  users: Object.freeze({
    provider: 'account',
    methods: Object.freeze({
      listForJob: m('(jobName, { now?, users? })', '用户行 { id, … }[] —— 夜间任务遍历谁；给了 opts.users 就回其中的子集（同一批对象）', ['lib/activity.mjs#listUsersForJob']),
      listAll: m('()', '用户行[]（同步）', ['store.listAllUsers']),
      listNeedsCatchup: m('()', '标了 needs_catchup 的用户行[]（同步）', ['store.listNeedsCatchup']),
      backfillLastActive: m('()', 'number —— 补了几个人', ['lib/activity.mjs#backfillLastActive']),
      setNeedsCatchup: m('(userIds, value)', 'number', ['store.setNeedsCatchup']),
    }),
  }),
  context: Object.freeze({
    provider: 'tasks · records · skills · account（组合根合成一份）',
    methods: Object.freeze({
      goals: m('(userId, opts)', 'goal[] —— 只读投影', ['store.listGoals']),
      tasks: m('(userId, opts)', 'task[] —— 只读投影（taskForClient 之后的形状；认知树快照要含已取消的）', ['store.listAllTasks']),
      todayTasks: m('(userId, opts)', 'task[]', ['store.listTodayTasks']),
      task: m('(userId, taskId)', 'task | null', ['store.getTask']),
      findActiveTask: m('(userId, title, { fuzzy = true })', 'task | null —— 没做完、没取消的待办里同名的（规整后相同；fuzzy 时退而求近似重复）', ['moved:store.findActiveTaskByTitle']),
      findDuplicateGoal: m('(userId, title)', 'goal | null —— 没结束的目标里同名的（规整后相同，或近似重复 ≥ 0.85）', ['moved:store.findDuplicateGoal']),
      checkIns: m('(userId, opts)', 'checkIn[]', ['store.listCheckIns']),
      record: m('(userId, recordId)', 'record | null', ['store.getRecord']),
      records: m('(userId, opts)', 'record[]', ['store.listRecords']),
      recordTypes: m('(userId, { includeArchived })', 'recordType[]', ['store.listRecordTypes']),
      recordOutboundAction: m('(userId, entry)', 'void', ['cloud:store.recordOutboundAction']),
      insightStats: m('(userId, { periodType = \'weekly\' | \'monthly\' | \'yearly\', now?, window? })', '旧 store.getInsightStats 的形状 { period, period_start, period_end, totalTasks, completedTasks, completionRate, blockedTasks, newMemories, reflectionCount, goalsTouched, avgECS, dailyCompletion, activeGoals, prev }（可回 Promise）—— 对话工具 show_snapshot 的周 / 月', ['moved:tools/execute.mjs#insightStats']),
      activity: m('(userId)', '{ ledger_ver, categories, days: [], months: [] } —— 导出用的活跃账', ['lib/activity-ledger.mjs#exportUserActivity']),
      deliverableBytes: m('(userId)', 'number —— 留着的交付物原始字节总数（资料集配额用）', ['services/deliverables.service.mjs#deliverableBytes']),
    }),
  }),
  conversations: Object.freeze({
    provider: 'chat',
    methods: Object.freeze({
      list: m('(userId, opts)', '外部会话行[]（同步）', ['store.listExternalSessions', 'store.getExternalSession']),
      byId: m('(userId | null, conversationId)', '会话行 | null（同步；userId 为 null 时由提供方按会话 id 认主人）', ['store.getConversation']),
      listAll: m('(userId, { archived, kind, includeExternal })', '会话行[]（同步，旧 listConversations 的形状与筛法；导出用）', ['store.listConversations']),
      upsert: m('(userId, { sourceKey, sessionId, label, host, title, policy })', '会话行（同步）', ['store.upsertExternalSession']),
      append: m('(userId, conversationId, messages)', 'void —— messages 已由引擎按 id 去重、按旧形状规整（role、metadata.external、created_at）', ['store.appendExternalMessages']),
      messages: m('(userId | null, conversationId, opts)', 'message[]（同步）', ['store.getConversationMessages']),
      remove: m('(userId, conversationId)', 'boolean —— 连同复盘游标', ['store.deleteConversation', 'store.deleteReviewCursor']),
    }),
  }),
  // 11-28（MEMORY_UNDERSTANDING_LOOP_2026-11 §9 P3 收尾）：家里的公共数据查询口。可选——没给（单机的 gedo-memory、测试、组合里没装 commons）
  // 时适配器 src/commons/index.mjs 回 undefined，src/memory/background.mjs 退回记忆自己那张学制表
  commons: Object.freeze({
    provider: 'commons',
    optional: true,
    methods: Object.freeze({
      lookup: m('({ kind, region?, period?, key, lang? })', 'answer { value, grade, source, as_of, stale, … } | null（同步；查询不带人，多给的键那边抛 bad_query）', ['commons/index.mjs#lookup']),
    }),
  }),
});

/**
 * 插件点：上层模块往引擎里登记的回调（§3.3）。和端口的区别：端口是「引擎问宿主要数据」，插件是「上层要引擎在它自己的流程里多做一步」。
 * 来源同样是各模块 manifest 的 providePorts：{ memory: { plugins: { <点>: … } } }。没人登记＝这项能力不在，引擎退化、不抛。
 */
export const PLUGIN_POINTS = Object.freeze({
  records: Object.freeze({
    provider: 'records',
    cardinality: 'one',
    methods: Object.freeze({
      kinds: m('()', '旧 RECORD_KINDS 对象（按 kind 为键）—— 每次读都会调，回一个常量', ['records/types.mjs#RECORD_KINDS']),
      kindSchemas: m('()', '旧 describeKindSchemas() 对象 { [kind]: { dimension, shape, roles, done_field, statuses, remindable, title_hint, entity_type, dedupe_by_title, required, fields } }', ['records/types.mjs#describeKindSchemas']),
      normalize: m('(kind, input, defOverride?)', '{ ok: true, value } | { ok: false, error, details }', ['records/types.mjs#normalizeRecordInput']),
      getKind: m('(kind, userId?)', 'kind 定义 | null（给 userId 时认这个人的自定义表单）', ['records/types.mjs#getRecordKind']),
      kindLabel: m('(kind, lang)', 'string | null', ['records/record-labels.mjs#recordKindLabel']),
      fieldLabel: m('(field, lang)', 'string | null', ['records/record-labels.mjs#recordFieldLabel']),
      suggestContent: m('(lang, title)', 'string —— 记录建议候选卡上的那句话', ['records/suggest-copy.mjs#recordSuggestContent']),
      buildCards: m('(userId, opts)', '{ today, timezone, cards }', ['services/card.service.mjs#buildCards']),
      cardMentioned: m('(card, text, lang)', 'boolean', ['records/card-triggers.mjs#cardMentioned']),
      anyTriggerWordIn: m('(text)', 'boolean', ['records/card-triggers.mjs#anyTriggerWordIn']),
      renderCardContext: m('(cards, { maxTokens })', 'string', ['records/card-context.mjs#renderCardContext']),
      renderCardLine: m('(card, { useTypeLabel })', 'string', ['records/card-context.mjs#renderCardLine']),
      service: m('(userId)', '{ get(id), list(opts), update(id, patch), hideFromAi(id), unhideFromAi(id), createFromCandidate(input), delete(id), findDuplicate(kind, title), create(input) } —— createFromCandidate / create 坏输入抛 code invalid_input', ['services/record.service.mjs#RecordService', 'store.findDuplicateRecord', 'store.createRecord']),
    }),
  }),
  extractSlots: Object.freeze({
    provider: 'tasks（目标信号、待办信号）',
    cardinality: 'many',
    methods: Object.freeze({
      name: m('—', "string —— 模型输出 JSON 里的顶层字段名：'goal_signals' / 'task_signals'", []),
      buildBlock: m('(input)', 'string —— 拼进抽取 prompt 的 schema 块（仍是一次模型调用）；input 是调用方给的 goalSignals { goals, tasks } / taskSignals { tasks }', ['services/goal-signals.mjs#buildGoalSignalBlock', 'lib/task-signals.mjs#buildTaskSignalBlock']),
      normalize: m('(raw, ctx)', '按槽各自的形状原样交回登记方（goal_signals → { events, links }；task_signals → 数组）；ctx 是 { goalRefs, taskRefs } / { taskRefs, text }', ['services/goal-signals.mjs#normalizeGoalSignals', 'lib/task-signals.mjs#normalizeTaskSignals']),
    }),
  }),
  ingestHooks: Object.freeze({
    provider: 'runtime（回合后处理）· tasks（会话复盘）',
    cardinality: 'many',
    methods: Object.freeze({
      afterTurn: m('(turn)', 'Promise<candidate[] | void> —— 外部会话的一轮写进来以后；turn＝{ userId, user, turnId, conversationId, sourceKey, message: { text }, history, opts }（opts 是旧第 4 参：now、assistantText、assistantMessageId、userMessageId、adoptAssistant、captureGate、counterpart、memoryMode）', ['services/conversation.service.mjs#_postProcessTurn']),
      afterSession: m('({ userId, conversationId, trigger, now, budget, adoptAssistant })', 'Promise<{ ran: boolean, … }> —— 一段会话收尾；budget 是 { left, take(n) }', ['services/review-extract.service.mjs#reviewConversationWindow']),
      budget: m('(userId)', 'number —— 这个用户今天还能给钩子多少次模型调用', ['services/review-extract.service.mjs#reviewBudgetForUser']),
      nightly: m('(userId, { now, budget })', 'Promise<{ segments, windows, candidates, saved, pending?, dropped_dup?, deferred? }> —— 夜间任务里、巩固之前', ['services/review-extract.service.mjs#runReviewSweepForUser']),
    }),
  }),
  sourcePipeline: Object.freeze({
    provider: 'avatar（专属模型收你自己的原话）',
    cardinality: 'many',
    methods: Object.freeze({
      afterImport: m("(userId, { source: 'import', turns, maxPerConv })", 'number | Promise —— 每个分块同步调一次；turns 是你自己说的那几行（没按长度筛，下限与每段上限归登记方）；返回 Promise 不等，拒绝记日志', ['persona/twin.mjs#harvestImportedUserTurns']),
    }),
  }),
  // 12-11 起只有收件地址的路由读它；记忆引擎自己不读
  inboundMail: Object.freeze({
    provider: 'avatar（分身邮箱）',
    cardinality: 'many',
    methods: Object.freeze({
      config: m('(env?)', '旧 personaMailConfig 的形状 { domain, webhookSecret, fetchKey, sendKey, enabled, canSend, perHour, perDay, perSenderDay, maxChars, sendPerDay, sendPerMonth, globalDailyCap, ownDomains }', ['cloud:cloud/engines/persona-mail.mjs#personaMailConfig']),
      onEvent: m('(evt)', '{ handled: boolean } —— 退信 / 投诉事件', []),
      ingest: m('(data, { shared })', '{ retry, matched, results } —— 收件地址是分身邮箱时由它收', []),
    }),
  }),
  peopleLists: Object.freeze({
    provider: 'connect（各家 AI 与各个世界的共享范围）· 世界（来路的同意；经组合根的云端挂点）',
    cardinality: 'many',
    methods: Object.freeze({
      rewrite: m('(userId, change)', 'void —— 卡删了、并了，「不给这些人」的名单要跟着改（lib/share-scope.mjs）：名单各在各家的表里，把这个人的每一份过一次 change(那一份, 名单在哪一格)，回新的一份就换上，回 null 不用动。同步，与删卡、并卡同一批写：抛了，卡也不动', []),
    }),
  }),
});

/** 方案 §3.4 写的 8 个端口 → 定稿的去处（core/kernel/contract/host.mjs 定了有状态的内核经 host.kernel）。 */
export const PLAN_PORT_MAP = Object.freeze({
  identity: 'host.ports.identity（账号与设置）+ host.kernel.identity（语言、时区、档位）',
  consent: 'host.ports.consent',
  quota: 'host.ports.quota',
  metering: 'host.ports.metering',
  llm: 'host.kernel.llm（服务装法下由引擎自己的 bootstrap 带上内核）',
  principal: 'host.ports.principal（主体与限流桶）+ host.ports.syncConnections（同步连接）；capture 上限数的是引擎自己的候选，归引擎',
  users: 'host.ports.users',
  events: 'host.emit / host.on（contract/events.mjs）+ host.ports.context（读产品数据）+ host.ports.conversations（外部会话）',
});

export const PORT_NAMES = Object.freeze(Object.keys(PORTS));
export const PLUGIN_NAMES = Object.freeze(Object.keys(PLUGIN_POINTS));

/**
 * 校验 host.ports。缺省要求必需的端口齐全（标了 optional 的 commons 可以不给）、每个方法都是函数；插件点可选（records 只许一个，其余是数组）。
 * partial: true 时只校验给出的端口（测试与单独起动用）。
 */
export function assertPorts(ports, { partial = false } = {}) {
  if (!ports || typeof ports !== 'object') throw new Error('memory ports: host.ports must be an object');
  for (const [name, spec] of Object.entries(PORTS)) {
    const impl = ports[name];
    if (!impl) { if (partial || spec.optional) continue; throw new Error(`memory ports: missing port "${name}" (provider: ${spec.provider})`); }
    for (const method of Object.keys(spec.methods)) if (typeof impl[method] !== 'function') throw new Error(`memory ports: ${name}.${method} must be a function`);
  }
  for (const k of Object.keys(ports)) if (!PORTS[k] && k !== 'plugins') throw new Error(`memory ports: unknown port "${k}"`);
  const plugins = ports.plugins ?? {};
  for (const [name, spec] of Object.entries(PLUGIN_POINTS)) {
    const v = plugins[name];
    if (v === undefined) continue;
    const list = spec.cardinality === 'one' ? [v] : v;
    if (spec.cardinality === 'many' && !Array.isArray(v)) throw new Error(`memory plugins: ${name} must be an array`);
    for (const p of list) for (const method of Object.keys(spec.methods)) {
      if (method === 'name') { if (typeof p.name !== 'string' || !p.name) throw new Error(`memory plugins: ${name}[].name must be a non-empty string`); continue; }
      if (spec.cardinality === 'many' && p[method] === undefined) continue; // 多实例插件点的方法是可选的：登记方只实现它要的那几个
      if (typeof p[method] !== 'function') throw new Error(`memory plugins: ${name}.${method} must be a function`);
    }
  }
  for (const k of Object.keys(plugins)) if (!PLUGIN_POINTS[k]) throw new Error(`memory plugins: unknown plugin point "${k}"`);
  return ports;
}
