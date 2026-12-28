// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 新加的操作：旧树里没有这个具名导出、是上层模块按新契约点名要的（不是 audit 从旧树生成的那 158 个）。
 * 形状与 ./operations.mjs 的行相同，多 args / returns / note；legacy 为 null（换装 shim 没有旧名可对）。
 * 这个文件只是声明；实现在 ../ops/added.mjs（真引擎）与 ./fake.mjs。
 */
export const ADDED_OPERATIONS = Object.freeze({
  // ── 11-03 晚：chat / tasks / connect 点名要的（母会话汇总）──────────────────────────────
  'inbox.list': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat', 'tasks', 'connect']),
    args: '(userId, { status?, kind?, source?, sourceId?, limit?, maxAgeDays?, tier? })', returns: 'capture[] —— 新的在前', note: '旧 store.listCaptures（读的时候顺手做机会式过期）',
  }),
  'inbox.get': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['connect']),
    args: '(userId, captureId)', returns: 'capture | null', note: '旧 store.getCapture',
  }),
  'capture.get': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: '(userId, captureId)', returns: 'capture | null', note: '旧 store.getCapture（与 inbox.get 同一个，tasks 点的是这个名）',
  }),
  'inbox.findDuplicate': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: '(userId, { kind, payload })', returns: 'capture | null —— 同一件的候选（待确认 / 已收下 / 已确认总算重复）', note: '旧 store.findDuplicateCapture',
  }),
  'inbox.create': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: '(userId, row)', returns: 'capture —— 整行（inbox.propose 只回 { id }）', note: '旧 store.createCapture',
  }),
  'inbox.touch': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: '(userId, captureId)', returns: 'capture | null —— 见过次数 +1', note: '旧 store.touchCapture',
  }),
  'inbox.withdraw': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['connect', 'tasks']),
    args: "(userId, captureId, { reason = 'withdrawn_by_sender', at? })", returns: 'boolean —— 那一条记成被拒（rejected_reason 写明原因）', note: '旧 a2a/inbound.mjs 撤单时的 store.updateCapture',
  }),
  // 12-25 tasks 点名：目标收尾时当场答「记进一生」
  'inbox.decide': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: true, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: "(userId, [{ id, decision: 'approve' | 'reject', edits? }])",
    returns: '{ confirmed: id[], rejected: id[], failed: [{ id, error }] } —— error：not_found / already_decided / quota_exceeded / materialise_failed',
    note: '一条一条答，和 POST /v1/me/captures/decide 同一道门：配额、落库、记处置都在里面。不带批号，不会出现在「整批收下的」里；要撤，用 waiting.undo 的 ids',
  }),
  'entities.matchByName': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat', 'tasks']),
    args: '(userId, name, { type? })', returns: 'entity | null —— 名字 → 别名 → 包含', note: '旧 store.matchEntityByName',
  }),
  'entities.upsert': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat', 'avatar']),
    args: '(userId, patch)', returns: 'entity —— 没 id 就新建；只收白名单字段', note: '旧 store.upsertEntity',
  }),
  'entities.upsertFact': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: '(userId, entityId, { k, v })', returns: '{ entity, prev } | null —— v 空＝删这个键', note: '旧 store.upsertEntityFact',
  }),
  'entities.touch': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks', 'avatar']),
    args: '(userId, entityId, ts?)', returns: 'entity | null —— 最近互动时刻、次数 +1', note: '旧 store.touchEntity',
  }),
  'items.list': Object.freeze({
    legacy: null, partition: 'recall.A', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: '(userId)', returns: 'memoryItem[] —— 这个人的全部旧记忆条目，先建的在前', note: '旧 getInsightStats 里的 s.memoryItems',
  }),
  'ecs.history': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: '(userId, { days = 30 })', returns: 'ecs[]', note: '旧 store.getECSHistory',
  }),
  'dimensions.history': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat', 'tasks']),
    args: '(userId, { limit = 50 })', returns: 'assessment[] —— 八维评估历史', note: '旧 memory-file.service getDimensionAssessmentHistory',
  }),
  'episodes.count': Object.freeze({
    legacy: null, partition: 'recall.A', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, { type?, since?, includeExcluded?, dimension?, sourceId?, origin? })', returns: 'number', note: '旧 memory-file.service countEpisodes',
  }),
  'episodes.list': Object.freeze({
    legacy: null, partition: 'recall.A', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['records', 'chat', 'connect', 'tasks']),
    args: '(userId, { type?, since?, limit = 100, includeExcluded?, dimension?, sourceId?, origin?, includeSuperseded?, tiers?, statuses?, lifeOnly? })', returns: 'episode[] —— 新的在前。lifeOnly：只要带人生节点的和计划，记忆多的人快得多', note: '旧 memory-file.service listEpisodes',
  }),
  'episodes.sameDay': Object.freeze({
    legacy: null, partition: 'recall.A', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: '(userId, episodeId)', returns: '{ episode, record_id, versions, day, timezone, others: [{ episode, record_id }] } | null —— 这条经历、它和它改掉的那几版的编号（近的在前）、它算哪天（说不到哪天是 null）、同一天的别的经历（新的在前，不含旧版本）；record_id 是说同一件事的那条生活记录',
    note: '新的（12-25）：一条记忆那页的「同一天」。只给本人看的页面用：含「不让 AI 提起」的，不许进给模型的上下文',
  }),
  'pointed.read': Object.freeze({
    legacy: null, partition: 'recall.A', kind: 'function', async: true, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: "(userId, { type: 'source'|'note'|'memory', id }, { q?, max? })", returns: 'source | note | memory | null —— 形状见 ops/pointed.mjs。没有、不是本人的、忘掉的、不让 AI 提起的、平行人生和世界里的都是 null，分不出是哪一种',
    note: '新的（12-25）：对话里用户指着的一份资料、一条笔记、一条记忆。规矩只有 ops/pointed.mjs 一份，旧树也用它',
  }),
  'profile.get': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId)', returns: 'profile —— 原样画像（PCP：core_identity / semantic_memory …）', note: '旧 memory-file.service getProfile',
  }),
  'profile.update': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: "(userId, patch, { actor = 'system' })", returns: 'profile', note: '旧 memory-file.service updateProfile（改动记录照旧按 actor 记）',
  }),
  'reads.working': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId)', returns: 'working —— 工作记忆', note: '旧 memory-file.service getWorkingMemory',
  }),
  'identity.latest': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId)', returns: '{ model, … } | null —— 最新身份模型', note: '旧 memory-file.service getLatestIdentity',
  }),
  'assessment.latest': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId)', returns: 'version | null', note: '旧 memory-file.service getLatestAssessment（memories/<u>/assessment/）',
  }),
  'assessment.versions': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, { limit = 50 })', returns: 'version[] —— 新的在前', note: '旧 memory-file.service getAssessmentVersions',
  }),
  'assessment.draft': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId)', returns: 'draft | null', note: '旧 memory-file.service getAssessmentDraft',
  }),
  'assessment.saveDraft': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, draft)', returns: 'draft', note: '旧 memory-file.service saveAssessmentDraft',
  }),
  'assessment.appendVersion': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, version)', returns: 'version', note: '旧 memory-file.service appendAssessmentVersion',
  }),
  'assessment.clearDraft': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId)', returns: 'void', note: '旧 memory-file.service clearAssessmentDraft',
  }),
  'procedures.recordCareDismiss': Object.freeze({
    legacy: null, partition: 'act.G', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, careType)', returns: 'rule —— 同类关怀被拒一次记一笔，满 3 次停推（suppress_care 规则）', note: '旧 services/agent CareAgent.recordCareDismiss（规则落记忆的 proceduralRules）',
  }),
  'sessions.listExternal': Object.freeze({
    legacy: null, partition: 'lifecycle', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['connect']),
    args: '(userId, { sourceKey? })', returns: 'session[] —— 外部 AI 写进来的会话', note: '旧 store.listExternalSessions',
  }),
  'sources.purge': Object.freeze({
    legacy: null, partition: 'lifecycle', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['connect']),
    args: '(userId, sourceId)', returns: 'boolean —— 停这个来源的任务、清没决定的候选、删目录（已确认的碎片留着）；没有这个来源回 false', note: '旧 DELETE /v1/memory/sources/:id 的三步',
  }),
  'inbox.propose': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['connect', 'world']),
    args: '(userId, { kind, payload, source, source_id?, confidence?, importance?, evidence?, gate?, source_trust?, conversation_id?, turn_id? })',
    returns: '{ id } —— 新建的待确认候选；同内容的待确认候选已在时返回那一条（旧 createCapture 的去重）',
    note: '旧 store.createCapture（connect 接收门把外来提议落成候选；12-02 起 Gedo World 今天的家提议的待办也走它，kind task、来源 world，回执经 inbox.receipt 查）',
  }),
  'inbox.count': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['connect']),
    args: '(userId, { status?, kind?, source?, sinceMs?, tier? })', returns: 'number —— 只数不取',
    note: '旧 store.countCaptures',
  }),
  'inbox.findPendingTask': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['connect']),
    args: '(userId, title)', returns: 'captureId | null —— 待确认里同一件待办（去重键相同或近似重复）',
    note: '旧 intake.service duplicateOf 的后半（前半查在办待办，归 tasks）',
  }),
  'inbox.supersedeByRecord': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['records']),
    args: "(userId, { turnId, recordTitle, recordId, mode = 'reject' | 'link' })",
    returns: 'number —— 改了几条：reject 把同轮说同一件事的待确认碎片候选拒掉（record_saved）；link 不拒、回填 record_id',
    note: '旧 store.supersedeCapturesByRecord（旧 record.service 存记录后调）；记录是真相源，候选归记忆',
  }),
  // ── 11-03 晚：avatar 第 3 批（接待面）点名的──
  // ── avatar 第 4 批（熟人关系别名路由 /v1/me/relationships*；签名见 avatar 契约 NEEDS.memory）──
  'entities.list': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(userId, { type?, kept? })', returns: '规整过的卡[] —— 先建的在前',
    note: '旧 store.listEntities；kept:true 时后面带上没了卡、名字还留着的「对 AI 隐藏」的人（按名字认「不给谁」时用）',
  }),
  'entities.seedFromPcp': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(userId, [{ name, role?, trust?, last_interaction? }])', returns: "number —— 新种了几张 person 卡（名字已有的跳过，不分大小写；source 'pcp'）",
    note: '旧 store.seedRelationshipsFromPcp',
  }),
  'entities.delete': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(userId, id)', returns: 'boolean —— 不看类型；只要给了 id 就发 memory.entity_deleted（卡不在也发，与旧 deleteEntity 同口径）',
    note: '旧 store.deleteEntity',
  }),
  'entities.generateInviteToken': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(userId, id)', returns: '规整过的卡 | null —— 只认 person 卡，每次换一个新令牌', note: '旧 store.generateInviteToken',
  }),
  'entities.personCard': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(ownerId, cardId)', returns: '{ id, user_id, entity_type, name, aliases, persona_nickname, avatar_visible, facts, … } | null —— 主人的一张人物卡（只认 person；不是这个人的卡回 null）',
    note: '旧 store.getRelationship（persona-adopt / 接待面认人）',
  }),
  'entities.byInviteToken': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(token)', returns: '同上的卡 | null —— 专属邀请链接认人（跨用户查；分身再核卡是不是这位主人的、有没有被账号认领）',
    note: '旧 store.getRelationshipByInviteToken',
  }),
  'entities.matchPersonByName': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(ownerId, name)', returns: '{ id } | null —— 访客自报姓名配卡（只认人：名字 → 别名 → 双向包含）',
    note: '旧 store.matchRelationshipByName（＝ matchEntityByName(…, { type: person })）',
  }),
  'entities.appendFact': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(ownerId, cardId, { k, v })', returns: '{ id } | null —— 追加一条事实到那张卡（不按键替换；满 30 条后追加的丢掉，与旧树同）；不是这个人的 person 卡回 null',
    note: '旧 persona-adopt 采纳「关于 TA 的事」：upsertEntity({ id, facts: [...facts, { k, v }] })',
  }),
  // ── 12-25 avatar 点名（1.0 第 4 批）：访客说的收下以后能撤 ──
  'capture.takeBack': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(userId, itemId)  itemId＝capture.write 回的 item.id', returns: "'restored' | 'changed' | 'gone'",
    note: '把 capture.write 刚写的那一条收回来，旧层条目一起。你后来动过的留着，回 changed：改过字、标签、类型、时间，连过卡，说过不让 AI 提起，都算；夜里系统补的标注不算。那一条已经不在了回 gone',
  }),
  'entities.takeBackFact': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(ownerId, cardId, { k, v })  与当时交给 entities.appendFact 的一样', returns: "'restored' | 'changed' | 'gone'",
    note: '把 entities.appendFact 加的那一句拿掉。同一个键下的字不一样了回 changed；那一句、那张卡不在了回 gone',
  }),
  'entities.get': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks', 'avatar']),
    args: '(userId, ref)  ref＝人物卡 id', returns: '{ id, name, entity_type } | null —— 不是这个人的卡、或没有这张卡都回 null；只给这三个字段',
    note: '旧 store.getEntity 的窄口（tasks 交代认人，组合根经 host.config.getCard 递过去）；含不让 AI 用的卡',
  }),
  'entities.mentionedPeople': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['connect']),
    args: '(userId, text)', returns: 'entityId[] —— 名字或别名（≥ 2 字）在这段话里出现的人物卡，含不让 AI 用的；最多 20 个',
    note: '旧 intake.service peopleMentioned；与 entities.detectMentions 不同：不跳过 ai_excluded、不封顶 3 个',
  }),
  // ── 11-24 给 Gedo 世界的五个只读口──
  // 由 life 组装投影包时调。都不改数据；范围（share）不给＝世界的默认档；carry 抽屉由组装的一方判，不在这里。
  // 出口规矩（人只给关系词、地点到城、不出原文、别的账号的 id 不出、「不让 AI 碰」的卡不出）写在 ops/world-reads.mjs。
  'reads.events': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world']),
    args: '(userId, { share?, lifeOnly = false, limit = 50（上限 200）, cursor?, since? })',
    returns: "{ schema: 'gedo/v1#events', count, source_grades, items: [{ id, type, recorded_at, event_time: { value, precision, approximate, end?: { value, precision }, inferred?: true, guessed?: true } | null, life_event: { kind, subkind?, unsure?: 'is_event' | 'kind', level, status, transition?, place?: { city, country, entity_id? } } | null, entity_ids, dimensions, status, source_grade, summary, withheld?, sensitive_classes?, subject?: { role: 'present' | 'hearsay' | 'unsure', relation?, entity_id? }, place?: { city, country, by: 'you' | 'gedo' }, plan_outcome?: 'done' | 'missed' }], next_cursor | null, notice? }",
    // 11-28（§9「P3 续二」②）：碎片自己没有年份、记忆按你给的锚点算得出的（「大二那年」）给 event_time 带 inferred: true（approximate 恒为 true，跨年的带 end）；
    // 只在锚点世界本来就看得到时给——出生年在基础事实里（旧问卷的不算），或你说入学年的那一句在这一次的范围里。依据那一行不给
    // 12-22：guessed 是整理时从正文里推出来、你没点过头的时间（「上周五」照记下的那天换的）；你自己改过、收下过更正的不带
    // 12-22：place 是这条记忆自己标着的地点，只到城和国家；by 是谁标的（you 你改过或收下的更正，gedo 整理时标的）。
    // 人生大事自己带着地点的只给 life_event.place；认不出是哪座城的、withheld 的不给
    // G9（11-26）：subject 只在主角不是你时有——你在场或是当事的一方（present）、只是听说（hearsay）、拿不准（unsure，没有这一项的存量行也算）；
    // 名字不出，卡对得上、出得去才带关系词与卡号；人一律隐去或带敏感类扣下的只给 role
    note: 'G1。新的在前；给不给一条由 reads.visibleIds 同一道闸定；summary 只有第一句（名字换关系词）；带敏感类的只说有这么一条（withheld），另给是哪几类（sensitive_classes，只有类名：health / finance / legal / precise_location / beliefs，G15 起加 relationship「关系和婚育」——只在世界的读口上有，情侣和孩子的事、指着配偶或孩子卡的；只因离婚 / 怀孕几个词才算 legal / health 的改记 relationship；范围「敏感类不给」时这一类整条不出，同别的类）。11-26 起没被收起来的那几条（范围「敏感类：给」而且你确认过的）也带 sensitive_classes，世界的闸才认得出。source_grade 四等：self_written / self_confirmed / bulk_accepted / auto_or_external。G9（11-26）：模型判这条人生节点时把握不住的带 life_event.unsure（is_event 算不算一件事 / kind 种类），你标过的不带。11-26：过了日子的计划你说了做没做的带 plan_outcome（done / missed）；做了的人生节点已经从「将要」改成「已经发生」。暂停记忆时空集 + notice',
  }),
  'reads.conflicts': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world']),
    args: '(userId, { share? })',
    returns: "{ schema: 'gedo/v1#conflicts', count, items: [{ a, b, kind }], notice? }",
    note: 'G9（11-26）：互相矛盾的组——对不上的几对，判法同记忆页「对不上的」（engines/life-conflicts.mjs：同一类人生节点、说的像是同一件事、年份差 1–3 年）。只给两边都过了范围那道闸的对，只出两个情节 id 与类目；你在记忆页答过的不再出。暂停记忆时空集 + notice',
  }),
  'reads.entities': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world']),
    args: '(userId, { share?, types? })',
    returns: "{ schema: 'gedo/v1#entities', count, items: [{ id, type, dimensions, relation? (person), sensitive_classes? (person：配偶、伴侣、前任、孩子＝['relationship']), span?: { from, to, end? } (person), lived_together?: [{ from, to }] (person，取自点名了这张卡的同住时期), relation_history?: [{ relation, from, to }] (person), city? country? place_kind?: 'public' | 'personal' precision?: 'block' | 'district' | 'city' | 'region' | 'country' name? (place：只有公开地点给名字) , name? (其余类型) }] }",
    // G16（11-26）：人物卡的起止（end：lost_touch 断了联系 / deceased 去世 / other）与住在一起的几段（to 为 null＝还住在一起），只有日子（YYYY 或 YYYY-MM）；
    // 住在一起不记在卡上，取自「一生」里点名了这张卡、你确认过的同住时期；地点卡的公开 / 个人与写到哪一档。没填的不出这几格。
    // 11-26：和你的关系怎么变过（relation_history，只有关系词和日子；哪一段是配偶、伴侣、前任、孩子的整张卡算「关系和婚育」）；
    // 公开地点给名字（名字里的人名换关系词，名字本身带敏感类的不给），个人地点与没标的照旧不出卡名。
    note: 'G2。人只给关系词（没有名字）；地点只到城；「不让 AI 碰」的、范围里点名排除的、带勾掉维度的卡不出；配偶、伴侣、前任、孩子的卡属「关系和婚育」（G15）：范围「敏感类不给」时不出',
  }),
  'reads.dimensions': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world']),
    args: "(userId, { share?, sensitiveDims = [] })  sensitiveDims＝明确授权带上的敏感维，只认 'health' / 'finance'",
    returns: "{ schema: 'gedo/v1#dimensions', generated_at | null, dimensions: { <八维每一维>: { status: 'scored', score, level, level_key, evidence_count, owner_confirmed?: true } | { status: 'insufficient', evidence_count } | { status: 'not_shared' } } }",
    note: 'G3。只出分、档、状态、证据条数——不出解读、信号、证据编号。健康与财务两维不带授权就是 not_shared',
  }),
  // ── 11-26 世界开发方案 G10：找原因的证据（判在入库之后那一趟，src/memory/reason-sweep.mjs；开关 MEMORY_REASONS 缺省关）──
  'reads.reasons': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world']),
    args: "(userId, { share?, sensitiveDims = [], now?, lang? })  sensitiveDims 同 reads.dimensions；now 缺省墙钟；lang 缺省你的语言",
    returns: "{ schema: 'gedo/v1#reasons', window_weeks: 52, evidence: [{ reason, weeks_ago, source: 'record' | 'said', against?: true, big?: true, sensitive_classes? }], summaries: [{ reason, text, sensitive_classes: ['health' | 'finance'] }], pending, notice? }",
    note: 'G10。原因编号照世界的固定清单（38 条，src/memory/engines/reason-evidence.mjs）；健康、财务以外六维给证据点，只取过了范围那道闸的情节；健康、财务两维只给 Gedo 这边照同一套门槛挑好的一句概括（不带数），要 sensitiveDims。不出正文、情节编号与卡号；pending 是窗里过了闸、还没判过的条数',
  }),
  'dimensions.confirmLevel': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['app']),
    args: "(userId, dimension, { confirmed = true, at? })",
    returns: "{ dimension, level, confirmed, confirmed_at } —— 这一维还评不出档抛 not_scored；不认识的维抛 invalid",
    note: '你确认（confirmed: false＝撤掉确认）这一维现在的档。记在最新一份评估的那一维上（owner_confirmed: { level, at }）；重新评了以后档没变的带过来，档变了的要重新确认。reads.dimensions 据此带出 owner_confirmed（世界开发方案 §5.2，11-25 定：健康和财务两维的档要你确认过才进世界）',
  }),
  'reads.identityModel': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world']),
    args: '(userId)',
    returns: "{ schema: 'gedo/v1#identity_model', computed_at | null, model: { risk_tendency?: { value, confidence }, decision_style?: { value, confidence } } | null }",
    note: 'G4。最新一版身份模型里的两项与各自的可信度（0–1）；还没算过回 model: null。不出标签文案、证据与改动记录',
  }),
  // ── 12-25 只对外面的 AI 关上（src/memory/closed-outside.mjs）──
  'reads.visitorProfile': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(userId)',
    returns: '画像原件的形状 { core_identity, semantic_memory } —— 一条都没关上时就是原件；关上过的，只剩分身对访客说的那几格（名字、职业与专长、看重的、特点、兴趣），里面可能带着关上那几条的已经去掉',
    note: '分身的公开资料从这里取，不从 store.instance().getProfile 直接取。没有按「谁能知道」筛，那一道在分身自己',
  }),
  'reads.basics': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world']),
    args: '(userId, { share? })',
    returns: "{ schema: 'gedo/v1#basics', basics: { birth: { value, precision } | null, birthplace, hometown: { city, country, entity_id? } | null, family: [{ relation, entity_id?, sensitive_classes? }], gender, siblings, parents_city, marital? }, sensitive_classes?: { marital: ['relationship'] }, confirmed_at, source, periods: [{ id | null, kind, start, end, status: 'confirmed' | 'draft', label?, place?, org?, form?, sensitive_classes?, entity_ids? }] }",
    // G16（11-26）：伴侣、同住时期点名的人物卡（entity_ids，只给出得去的卡号；人一律隐去时不给）
    note: 'G5。称呼（call_me）不出；家里人只给关系词；地点到城；伴侣、同住两种时期不出标签；草稿时期不出 id。G15：婚姻状况、家里人里的配偶和孩子、伴侣那一种时期属「关系和婚育」——范围「敏感类不给」时不出，否则标 sensitive_classes（婚姻状况标在顶上那一格，行标在行上）',
  }),
  // ── 11-26 决定（MEMORY_LIFE_REDESIGN_2026-11 §3.7；§10 第 6 件「做独立一层」）──
  'reads.decisions': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world']),
    args: '(userId, { share? })',
    returns: "{ schema: 'gedo/v1#decisions', count, items: [{ id, decided_at: { value, precision } | null, dimensions, source: 'chat' | 'world' | 'user' | 'goal', sensitive_classes?, withheld? } & ({ question, chosen, alternatives, leads_to: [{ kind: 'episode' | 'period' | 'goal', id }] } | {}) ], notice? }",
    note: '你确认过的决定（夜里从类型为决定的碎片收拢、你收下的，世界复盘交回、你收下的，你自己加的）。名字换关系词；带敏感类的「敏感类不给」时不出、「只给一句概括」时只有时间、维度、类名（withheld）；勾掉的维不出；带来的碎片只留过了范围那道闸的、时期只留你确认过的、目标只给编号。暂停记忆时空集 + notice',
  }),
  'decisions.propose': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world']),
    args: "(userId, { chosen, question?, alternatives?, decided_at?, dimensions?, leads_to?, origin? = 'world' | 'mcp' | 'a2a', ref? })",
    returns: "{ status: 'pending' | 'already', receipt_id: string | null, decision_id? } —— chosen 必填，不合规矩抛 invalid；同一件（选了什么一样、同一年）已经有了回 already；同一条已在等你回那一条",
    note: '世界复盘交回的决定进待确认（kind decision_suggest），收下才写成一条决定（来源 world）；回执经 inbox.receipt 查（result.decision_id）；撤销删掉那一条',
  }),
  // ── 12-23 chat 点名：认了一条发现，记成一个决定──
  'decisions.add': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: "(userId, { chosen, question?, alternatives?, decided_at?, dimensions?, leads_to?, review_at?: 'YYYY-MM-DD', from_finding?: { key, kind } })",
    returns: "{ id, question, chosen, …, source: 'user', review_at?, from_finding? } —— 写下的那一条；chosen 必填，缺了抛 invalid",
    note: '你自己点出来的决定，直接写下，不进待确认（同 POST /v1/memory/decisions）；review_at 是回看日期，from_finding 记来自简报哪条发现',
  }),
  'decisions.get': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, decisionId)', returns: '{ id, question, chosen, … } | null —— 那一条原样；不是这个人的、已经删了的回 null',
    note: '一个月后回看认过的发现：问的时候要说出当时定的是什么。只给本人看，不过对外那道闸',
  }),
  'decisions.remove': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, decisionId)', returns: 'boolean —— 删没删掉（不是这个人的、已经没有的回 false）',
    note: '撤销「像我」时，把「不改」记下的那条决定拿掉',
  }),
  // ── 11-25 世界开发方案 G13：外来的提议落成待确认，回执号＝候选 id ──
  'basics.propose': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'connect', 'app']),
    args: "(userId, { field, value, origin? = 'world' | 'mcp' | 'a2a', ref? })  field ∈ 基础事实九项",
    returns: "{ status: 'pending' | 'already', receipt_id: string | null } —— 值按画像同一套规矩归一，不合规矩抛 invalid；已经是这个值回 already；同一条已在等你回那一条",
    note: '写回基础事实（MEMORY_LIFE_REDESIGN §6.2「初始化提问的答案 → 基础事实」）：进待确认（kind basics_suggest），收下才写画像，来源等级按逐条 / 批量；撤销还原成之前那一项',
  }),
  'entities.propose': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'connect', 'app']),
    args: "(userId, { name, entity_type? = 'person', relation?, origin? = 'world' | 'mcp' | 'a2a', ref? })",
    returns: "{ status: 'pending' | 'already', receipt_id: string | null, entity_id? } —— 同名的卡已经有了回 already 带卡 id；同名提议已在等你回那一条",
    note: '提议一张图鉴卡（世界里新出现的人和地点）：进待确认（kind entity_suggest），收下建卡、关系一并写上',
  }),
  'periods.propose': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'connect', 'app']),
    args: "(userId, { kind: 'residence' | 'school' | 'work' | 'stage', label, start, end?, place?, employment_form?, origin? = 'world' | 'mcp' | 'a2a', ref? })",
    returns: "{ status: 'pending' | 'already', receipt_id: string | null, period_id? } —— 值按时期同一套规矩归一，不合规矩抛 invalid；同一段已经有了回 already 带它的 id；同一条提议已在等你回那一条",
    note: '提议一段时期（世界开发方案 11-26）：进待确认（kind period_suggest），收下才成为确认过的时期，撤销删掉。伴侣、同住两种不收。employment_form（只用在工作上：regular / fixed_term / dispatch / self_employed）带了、而同一段已经有了：提议给那一段补这一格，撤销还原',
  }),
  // ── 11-27 世界开发方案 §4.5「给记忆车道的需求」：沙盘「待核对」里你改的年份、城市提回 Gedo ──
  'events.proposeCorrection': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'world', 'connect', 'app']),
    args: "(userId, { id, event_time?: { value: 'YYYY', precision: 'year' } | { value: 'YYYY-MM', precision: 'month' }, place?: { city?, district?, country? }, origin? = 'world' | 'mcp' | 'a2a', ref? })  id＝情节 id；event_time、place 给哪样改哪样",
    returns: "{ status: 'pending' | 'already', receipt_id: string | null } —— 和现在一样的那一样不算、都一样回 already；同一条情节同样的改法已在等你回那一条；不合规矩、不是这个人的、删了 / 被取代 / 排除了的情节、地点认不出又没给国家都抛 invalid",
    note: '进待确认（kind event_correction_suggest，正文「更正 · 年份：2014（原来 2015）· 那条记录的头几个字」），收下才改那条情节的事件时间（精确到年，或到月）、人生节点上的地点和地点标注，来源等级按逐条 / 批量（confirmed_via）；改之前的值存进候选，撤销照它还原。回执经 inbox.receipt 查（result.episode_id）',
  }),
  'inbox.receipt': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['life', 'connect', 'app']),
    args: '(userId, receiptId)',
    returns: "{ receipt_id, kind, status: 'pending'|'confirmed'|'rejected'|'withdrawn'|'expired'|'undone', created_at, decided_at, ref?, result: { field? | entity_id? | period_id? | decision_id? | episode_id? | task_id? } } | null —— 不给正文",
    note: '按回执号查状态（G13）：basics_suggest / entity_suggest / period_suggest / decision_suggest / event_correction_suggest / memory / task（12-02，只认来源 world 的待办候选，收下后 result.task_id）这几类；不是这个人的、别的种类回 null',
  }),
  // ── 11-27 chat 点名：对话空界面那张卡换成一道具体的题（MEMORY_UNDERSTANDING_LOOP_2026-11 §5.4 C，P0）──
  'asks.next': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: "(userId, { where: 'empty' | 'card' = 'empty', lang?, exclude? })",
    returns: "{ id, depth, target, world, cells, form: 'confirm' | 'open', text, purpose, prefill?: { value, display, from }, score } | null —— 暂停记忆、没有合适的题回 null；where 'empty' 在开关 MEMORY_ASK_V2 不是 on 时一律 null",
    note: '题库与挑法在 src/memory/ask-bank.mjs（题号 Q-B-01…06，与 Gedo World 初始化共用）；答题走 POST /v1/memory/asks/:id（记忆自己的路由），这里只读不写',
  }),
  // ── 11-27 chat 点名：简报每周一张「这周有 N 项推测」（MEMORY_UNDERSTANDING_LOOP_2026-11 §5.4 E，P2）──
  'asks.openGuessCount': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId)',
    returns: "number —— 此刻还开着的推测有几项（同 GET /v1/memory/guesses 的 items）；开关 MEMORY_ASK_V2 不是 on、「让 Gedo 推测」关了、暂停记忆都回 0",
    note: '只给数，不给内容：简报正文不列推测（§5.4 E）。核对小卡点开以后由客户端读记忆自己的 GET /v1/memory/guesses，认 / 不对走 POST /v1/memory/asks/:id（where brief）',
  }),
  // ── 12-23 chat 点名：智伴先开口之前看最后那句话──
  'asks.quietReason': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(text)',
    returns: "'low_mood' | 'correction' | null —— 这句话听着心情不好，或者在纠正智伴",
    note: '纯函数，不读不写；和对话里「顺带一问」的 chatSkipReason 同一套词（src/memory/ask-bank.mjs）',
  }),
  // ── 12-24 chat 点名：「等你确认」一处收全──
  'waiting.list': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, { lang?, now? }?)',
    returns: '{ heard[], changes[], batches[], years[], unsure[], plans[], more, guesses[], kept[] } —— 每行的字段见 ops/waiting.mjs；没有的键不出现',
    note: '记忆这一块有什么在等你：听你说的一条一行，画像变更，成批的一批一行（只露每类几条和头三条），年份对不上 / 拿不准 / 日子过了的计划（各至多 3 条，more 是没摆出来的），推测，近 7 天已经收下还能整批撤的。每条写成一句，按 lang（缺省账号语言）。推测照 asks.openGuessCount 的开关。候选带 entity_ids：收下以后会挂到哪几张卡上（只有名字的按 entities.matchByName 找现有的卡，找不到就没有这一格）；一批另给 by_entity { 卡的编号: 几条 }。不调模型',
  }),
  'waiting.batch': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, key, { lang? }?)',
    returns: '{ key, kind, count, name?, platform?, moved?, risky?, at, expires_at?, can_undo, groups: [{ id, items[] }] } | null（没有这一批了）',
    note: '点开一批：全部条目，按类分好。带 risk 的是有风险提示的，客户端先不勾',
  }),
  'waiting.decide': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: true, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, { batch, accept?: id[], drop?: id[], edits?: { [id]: { content? | title? | due_date? | type? | dimensions? } }, batch_id?, more? })',
    returns: "{ accepted, dropped, failed: [{ id, error }], left, batch_id } | null（没有这一批了）—— error：not_found / already_decided / not_editable / bad_edit / quota_exceeded / materialise_failed",
    note: '只收这一批里此刻还在的、点名的那几条；没点名的原样留着。一次至多 500 条，多的数在 left 里，带同一个 batch_id 接着发。分几次发的，除了最后一次都带 more: true：收完才补跑一次的画像更新等到最后。batch_id 是整批撤销的凭据，收下的和去掉的都算在里面；这一批不能撤（已经在用的）时为 null',
  }),
  'waiting.undo': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: true, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat', 'tasks']),
    args: "(userId, { kind: 'accepted' | 'dropped' | 'auto_saved' | 'auto_review' | 'auto_merged', key, max? } | { ids: id[], max? })",
    returns: '{ undone, restored, failed, left?, more? } —— 都是条数，left 是编号；restored 是退回原处的几条。7 天以外的批、已经撤过的不算在里面。撤够 max 条先回来的：left＝没轮到的几条，拿它当 ids 再叫一次；auto_ 开头的三种没有 left，回 more: true，照原样再叫一次',
    note: '你收下的、去掉的，撤了退回原处，可以再答一遍：accepted 是一次处理的那一批（收下的和去掉的一起），dropped 只要其中去掉的，ids 是点名的几条。落下的东西照撤，它取代过的旧说法一起恢复；过了期限的（对话里来的 14 天，导入的 90 天）不退回，算进 undone，不算进 restored。系统替你收下的（auto_ 开头的三种）撤了就不再记着，不退回来问（同 inbox.undoBatch）',
  }),
  'waiting.handled': Object.freeze({
    legacy: null, partition: 'adapt.D', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['chat']),
    args: '(userId, { lang?, limit? = 50 }?)',
    returns: "[{ id, kind, text, at, outcome: 'accepted' | 'dropped', batch?, can_undo? } | { id, kind: 'batch', count, name?, platform?, at, outcome: 'dropped', batch, can_undo }] —— 近 7 天你处理过的，新的在前",
    note: '一条一条答的一条一行；整批里去掉的一批一行，id 是批号（撤用 waiting.undo 的 dropped）。整批收下的在 waiting.list 的 kept 里，这里不重复；系统自己放掉的（被记录取代、对方撤回）不列',
  }),
  // ── 11-24 tasks 点名：目标办完写成人生事件（MEMORY_LIFE_REDESIGN_2026-11 §3.5.1）──
  // ── 11-26 G15 跟进：世界的拼包要拿同一套判法过待办标题 ──────────────────────────────
  'share.worldClassesOfText': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['world']),
    args: '(text)',
    returns: "string[] —— 记忆的敏感类（关键词现判）再加 'relationship'（关系和婚育）；只因离婚 / 怀孕几个词才算 legal / health 的改记 relationship；没有回 []",
    note: '只给世界用（G15）：和 reads.events 给情节判类是同一个函数（ops/world-classes.mjs worldClassesOf，只看正文）。外部 AI 的那道闸照旧用 share.sensitiveOfText（记忆自己的六类）',
  }),
  // ── 12-25：名单里的人没了人物卡，照样不给（lib/share-scope.mjs）──
  'share.forOwner': Object.freeze({
    legacy: null, partition: 'act.H', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['connect', 'world']),
    args: "(row, cards, field? = 'exclude_people')",
    returns: '同一份去掉 people_names，再加 gone_people: [{ id, name | null }] —— 名单里已经没有人物卡的那几位；一位都没有就没有这一格',
    note: '存着的范围给你自己看之前都过这一道（people_names 是删卡时留下的名字，只在服务端用）。cards 是你的全部图鉴卡，没读到给 null，那时不说谁没了；来路的同意 field 传 hidden_people',
  }),
  'time.lifeEventKindOf': Object.freeze({
    legacy: null, partition: 'recall.B', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['tasks']),
    args: '(text)', returns: "string | null —— LIFE_EVENT_KINDS 里的一类（'career' / 'education' / …），认不出回 null",
    note: '只按关键词判种类（life-event.mjs detectKind），不走 classifyLifeEventByRules 前面那道主语闸：目标的主语就是本人，标题里多半没有「我」',
  }),
  // ── 11-28 avatar 点名：没写年份的「大二那年」算出的那一段给分身页（MEMORY_UNDERSTANDING_LOOP_2026-11 §9「P3 续二」③）──
  'time.inferredTimes': Object.freeze({
    legacy: null, partition: 'adapt.E', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['avatar']),
    args: '(userId, { lang? })',
    returns: "{ [episodeId]: { value, end?: { value, precision }, precision, approximate: true, basis: string[] } } —— 与 GET /v1/me/episodes 的 event_time_inferred 同一份；「让 Gedo 推测」关了、暂停记忆回 {}",
    note: '现算、不写回碎片（§9「P3 续」①）：锚点只用你自己给的（基础事实的出生年、没有就旧问卷的生日；你说过的入学年），账号年龄确认的生日不用。碎片自己有年份的不在里面。分身页只拿算出来是一个年份的（跨两年的不进候选）',
  }),
  // ── 11-16 阶段 B 第 2 批：组合根的健康页点名──
  'health': Object.freeze({
    legacy: null, partition: 'lifecycle', kind: 'function', async: false, binding: 'engine', stage: 0, file: null, consumers: Object.freeze(['app']),
    args: '()', returns: "{ memory_store: string } —— 向量索引后端：'file' | 'file+shadow-pgvector' | 'pgvector+mirror-file' | 'pgvector'",
    note: '旧 /healthz 与 /internal/admin/runtime 的 memory_store 格子（MemoryFileService.kind）；只读、不碰用户数据',
  }),
});
