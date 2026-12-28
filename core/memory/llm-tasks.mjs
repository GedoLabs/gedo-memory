// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆引擎登记的 LLM 任务（manifest 装载器键 llmTasks；内核 llm 注册表按 id 查，名字全局唯一、重名即炸）。
 *
 * 条目是旧树 的 TASKS 里引擎会传给 runTask / getTask 的那些 id，
 * 字段逐字照抄（kind / description / route / options / outputSchema / viaText / requiresVision / tier），只是多了 id。
 * 旧表一改，这里要跟着改（test/adapters/llm.test.mjs 拿旧表逐条对照）。
 * 另加两条记忆自己的：引擎里不带任务名的 router.chat() / chatToText()（旧树直走主 / 备链、没登记任务），
 * 在 src/llm/router.mjs 里按 MEMORY_CHAT_TASK / MEMORY_CHAT_TEXT_TASK 交给内核，内核照样按任务名路由与计量。
 *
 * conversation.title 不在 llmTasks 里：chat 已经登记了同名任务，两边都登记组合根会炸。
 * 引擎只在 extract.service 的 summarizeConversation 里用它（引擎内没有调用方），定义放在 borrowedTasks，getTask 照样查得到。
 * chat.vision.describe 同理。
 *
 * 两处随内核注册表加的键（旧树写在别处）：memory.dimensions.assess 的 lane: 'deep'（旧 llm/lanes.mjs DEEP_TASKS，内核不再认业务任务名），
 * memory.extract / memory.review / memory.rerank 的 strictSchema（旧 llm/strict-schemas.mjs，定义在 ./llm-strict.mjs）。
 *
 * 纯数据：只 import 本包的 schema 定义与整理器开关。
 */
import {
  MEMORY_EXTRACT_STRICT, MEMORY_EXTRACT_STRICT_V2, MEMORY_REVIEW_STRICT, MEMORY_REVIEW_STRICT_V2, MEMORY_RERANK_STRICT, MEMORY_COMMAND_STRICT,
  MEMORY_EXTRACT_STRICT_X2, MEMORY_REVIEW_STRICT_X2, MEMORY_EXTRACT_STRICT_V2_X2, MEMORY_REVIEW_STRICT_V2_X2,
} from './llm-strict.mjs';
import { organizerEnabled, extractV2Enabled } from './src/memory/organizer.mjs';

/** router.chat(messages, options)：不带任务名的对话调用（画像、自传、叙事、认知树、tree.service、provider.chat）。 */
export const MEMORY_CHAT_TASK = 'memory.chat';
/** router.chatToText(messages, options)：同上，旧树走流式聚合成一段文字（长 JSON 经本机代理易断流）。 */
export const MEMORY_CHAT_TEXT_TASK = 'memory.chat.text';

const EXTRACT_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['extractions'],
  properties: {
    should_extract: { type: 'boolean' },
    extractions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          // 模型对"不适用"字段合法地输出 null（如 memory 类的 title），
          // 字段级钳制交给 normalizeExtraction，这里只挡形状错误
          kind: { type: 'string' },
          content: { type: ['string', 'null'] },
          title: { type: ['string', 'null'] },
          confidence: { type: ['number', 'null'] },
        },
      },
    },
  },
};

/** 与 runtime / chat 的 llmTasks 同一种写法：每条都有 name（＝旧树任务 id）；id 留着给 src/llm/tasks.mjs 的 getTask。 */
const withName = (list) => list.map((t) => ({ name: t.id, ...t }));

const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

export const llmTasks = deepFreeze(withName([
  {
    id: 'memory.extract',
    // 旧 strict-schemas.mjs strictSchemaFor：整理器 v2 开着时提示模板多几个键，schema 跟着换（router 每次调用时取）
    // 抽取 v2（MEMORY_EXTRACT_V2）与整理器 v2 正交：开着时提示多一段附加，schema 换成 *_X2
    strictSchema: () => (organizerEnabled() ? (extractV2Enabled() ? MEMORY_EXTRACT_STRICT_V2_X2 : MEMORY_EXTRACT_STRICT_V2) : (extractV2Enabled() ? MEMORY_EXTRACT_STRICT_X2 : MEMORY_EXTRACT_STRICT)),
    kind: 'perceive',
    description: '对话 → 结构化记忆/待办/实体事实抽取',
    // 先 Haiku 5.5（claude_fast；车道没开就跳过），失败再落到 cheap（生产是 gpt-5.6-luna），最后 gedo。
    route: ['claude_fast', 'cheap', 'gedo'],
    // 1000 → 1400：每条 extraction 多了 life_event 与 event_time 两个子对象
    // 截断在这条链上是静默的——JSON 断在
    // 一半会被宽容解析吞掉，表现为「这轮什么都没抽到」，不会报错。
    options: { temperature: 0.3, json: true, maxTokens: 1400 },
    outputSchema: EXTRACT_OUTPUT_SCHEMA,
    tier: 'free',
  },
  // 被动遗忘（forget-request.resolveForgetRequest）：过了 forget-detect 的句式闸才调，一轮最多一次——看着检索出的候选
  // （碎片 / 原话 / 记录）挑出用户要忘的那件事；判断这句话不是遗忘请求就一条不选。
  {
    id: 'memory.forget_resolve',
    kind: 'perceive',
    description: '一句「忘掉 / 别再提」+ 候选记忆 → 要忘的是哪几条（被动遗忘，B5）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0, json: true, maxTokens: 600, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['is_request', 'pick'],
      properties: { is_request: { type: 'boolean' }, mode: { type: 'string' }, pick: { type: 'array' }, keep: { type: 'array' } },
    },
    tier: 'free',
  },
  {
    id: 'memory.command',
    strictSchema: MEMORY_COMMAND_STRICT,
    kind: 'perceive',
    description: '记忆那几页的输入框：一句话 → 改哪一条的哪一格、写成什么（POST /v1/memory/command）',
    // 和 task.command 同一条路由：Haiku 5.5，没注册就跳过，主链兜底
    route: ['claude_fast', 'primary'],
    options: { json: true, maxTokens: 1500 },
    outputSchema: {
      type: 'object',
      required: ['kind', 'ops'],
      properties: { kind: { type: 'string' }, ops: { type: 'array' }, candidates: { type: 'array' } },
    },
    viaText: true,
    tier: 'free',
  },
  {
    id: 'memory.review',
    strictSchema: () => (organizerEnabled() ? (extractV2Enabled() ? MEMORY_REVIEW_STRICT_V2_X2 : MEMORY_REVIEW_STRICT_V2) : (extractV2Enabled() ? MEMORY_REVIEW_STRICT_X2 : MEMORY_REVIEW_STRICT)),
    kind: 'perceive',
    description: '整段会话 → 多轮才成形的记忆（会话级复盘抽取，CONVERSATION_REVIEW_EXTRACT_PLAN §3.3）',
    // 与 memory.extract 同 schema，于是 normalizeExtraction / ajv 一份都不用改。
    // 单轮抽「这句话里的事实」，这条抽「一段话里才看得出的东西」：决定与原因、
    // 反复出现的困扰、跨轮拼出的人物属性、隐含的价值观、人生节点。
    // 与 memory.extract 同一条路由：Haiku 5.5，失败再落到 cheap。
    route: ['claude_fast', 'cheap', 'gedo'],
    // 一段 ≤6k 字符最多出十几条，每条带 life_event / event_time / evidence_span：
    // 比单轮宽一点。截断在这条链上是静默的（长 JSON 断在一半被宽容解析吞掉）。
    // 2000 → 2600：灰度账号的复盘多一个顶层 goal_signals（≤8 条事件 + ≤10 条待办归属，
    // GOALS_FROM_ACTIONS G3）。只是上限，没有目标信号的运行不会多花。
    options: { temperature: 0.3, json: true, maxTokens: 2600 },
    outputSchema: EXTRACT_OUTPUT_SCHEMA,
    tier: 'free',
  },
  {
    id: 'memory.records.extract',
    kind: 'perceive',
    description: '用户这一轮 → 生活记录草稿（16 种内置 kind，与 record_upsert 的 items 同形，确认制进收件箱）',
    // 与 memory.extract 同一次触发、同一条路由（ASSESSMENT P12）：对话里说过的消费 / 行程 / 订阅 / 体征…
    // 此前只有对话模型主动调 record_upsert 才有记录；这条补成「说过就有候选」。落 record_suggest 待确认，
    // 收下才建记录（inbox.service）——出卡 ≠ 落库的同一条纪律。
    // 与 memory.extract 同一条路由：Haiku 5.5，失败再落到 cheap。
    route: ['claude_fast', 'cheap', 'gedo'],
    // 一轮最多收 5 条，每条 kind / title / fields（字段多的 kind 七八个）；按输入放宽见 extractionMaxTokens。
    options: { temperature: 0.2, json: true, maxTokens: 900 },
    outputSchema: {
      type: 'object',
      required: ['records'],
      properties: {
        records: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              title: { type: ['string', 'null'] },
              fields: { type: ['object', 'null'] },
            },
          },
        },
      },
    },
    tier: 'free',
  },
  {
    id: 'memory.rerank',
    strictSchema: MEMORY_RERANK_STRICT,
    kind: 'perceive',
    description: '记忆检索候选的 listwise 重排：问题 + 前 N 条候选 → 编号顺序（MEMPALACE_COMPARISON §4 第 2 条，缺省不调）',
    // 只有 MEMORY_RERANK 开着、recallEpisodes 的调用方要它时才调（评测臂），不进对话热路径。
    // claude_fast 在前：车道没注册（CLAUDE_FAST_LANE 没开）就跳过，落到 cheap。
    route: ['claude_fast', 'cheap', 'gedo'],
    options: { temperature: 0, json: true, maxTokens: 400 },
    outputSchema: {
      type: 'object',
      required: ['order'],
      properties: { order: { type: 'array', items: { type: ['integer', 'string'] } } },
    },
    tier: 'free',
  },
  {
    id: 'memory.consolidate.semantic',
    kind: 'perceive',
    description: '夜间巩固：episodes → 画像补丁 + 冲突检测',
    route: ['cheap', 'primary', 'gedo'],
    // 模型要交回**整份**画像（列表是整列覆写，见 memory-file.service updateProfile），用得久的人那份 JSON
    // 远超 4000 token：主模型被截断（解析报「Expected ',' or '}'」，位置随截断点漂），廉价车道的推理系
    // 模型先想一通把预算花光、正文为空——2026-10-19/20 两夜每个有新碎片的人都是这样，画像一次没更新。
    // noThink：推理与正文共用 max_completion_tokens（openai-model-quirks），这类结构化重写不需要先想。
    options: { temperature: 0.3, json: true, maxTokens: 12000, noThink: true },
    outputSchema: { type: 'object' },
    tier: 'free',
  },
  {
    id: 'memory.consolidate.working',
    kind: 'perceive',
    description: '工作记忆（L2）滚动更新',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.3, json: true, maxTokens: 1000, noThink: true },
    outputSchema: { type: 'object' },
    tier: 'free',
  },
  {
    id: 'memory.consolidate.quarterly',
    kind: 'perceive',
    description: '季度长期摘要',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.3, json: true, maxTokens: 800, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' }, tags: { type: 'array' } },
    },
    tier: 'free',
  },
  {
    id: 'memory.entities.suggest',
    kind: 'perceive',
    description: '记忆碎片 → 图鉴实体建议',
    route: ['cheap', 'primary', 'gedo'],
    // 只出一次的也要列（次数由调用方去全部碎片里数），导入收下后一次看 60 条：500 不够装
    options: { temperature: 0.2, json: true, maxTokens: 800, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['entities'],
      properties: { entities: { type: 'array' } },
    },
    tier: 'free',
  },
  {
    id: 'memory.records.suggest',
    kind: 'perceive',
    // 夜间整合漏斗（consolidation.service suggestRecords）：碎片 → 订阅 / 账单 / 保单 /
    // 纪念日 / 课程 / 人情的记录建议，确认制进收件箱。之前没登记：resolveRoute 退到
    // ['primary'] 且无 outputSchema，router 不填 res.json → 每晚都在解析 undefined、
    // 0 条建议，且不报错（LLM-only 通道没有规则兜底，静默得彻底）。
    description: '记忆碎片 → 生活记录建议（subscription / bill / policy / anniversary / course / favor，确认制）',
    route: ['cheap', 'primary', 'gedo'],
    // 一轮 ≤30 条碎片进；服务端只收前 3 条建议，但模型不知道上限，每条带 kind / title /
    // fields（订阅五个字段）/ episode_ids —— 给 800，截断在这条链上同样静默。
    options: { temperature: 0.2, json: true, maxTokens: 800, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['records'],
      properties: {
        records: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              title: { type: ['string', 'null'] },
              fields: { type: ['object', 'null'] },
              episode_ids: { type: ['array', 'null'] },
            },
          },
        },
      },
    },
    tier: 'free',
  },
  {
    id: 'memory.conflict',
    kind: 'perceive',
    description: '记忆冲突自动裁决',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.2, json: true, maxTokens: 500 },
    outputSchema: {
      type: 'object',
      required: ['resolution'],
      properties: { resolution: { type: 'string' } },
    },
    tier: 'free',
  },
  {
    id: 'memory.import',
    kind: 'perceive',
    description: '外部对话导入 → 记忆碎片（JSON 数组）',
    route: ['cheap', 'primary', 'gedo'],
    viaText: true, // primary 车道走流式聚合：长 JSON 经本机代理易断流
    options: { temperature: 0.2, maxTokens: 3000, noThink: true },
    outputSchema: { type: 'array', items: { type: 'object' } },
    tier: 'free',
  },
  {
    id: 'memory.import.doc',
    kind: 'perceive',
    description: '导入文档/博客/网页正文 → 记忆碎片（JSON 数组，来源中心文档类）',
    route: ['cheap', 'primary', 'gedo'],
    viaText: true, // 同 memory.import：长 JSON 走流式聚合
    options: { temperature: 0.2, maxTokens: 3000, noThink: true },
    outputSchema: { type: 'array', items: { type: 'object' } },
    tier: 'free',
  },
  {
    id: 'memory.import.ocr',
    kind: 'perceive',
    // 视觉车道：cheap = Luna 自带视觉（当初选它作 cheap 槽位的理由之一）。
    // 无 outputSchema —— 输出是逐字转录的纯文本，不是 JSON（同 memory.compress）。
    description: '图片/扫描件 → 纯文本（视觉 OCR，来源中心图片附件）',
    route: ['cheap', 'primary', 'gedo'],
    // gedo 现在挂的是纯文本 Qwen3：不标这一条，cheap 一挂就把图片发给它，
    // 换回来的是一段编的文字（不报错，所以没人会发现）。
    requiresVision: true,
    options: { temperature: 0, maxTokens: 4000, noThink: true },
    tier: 'free',
  },
  {
    id: 'memory.compress',
    kind: 'perceive',
    description: '检索结果 → 注入用摘要（纯文本）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.3, maxTokens: 400, noThink: true },
    tier: 'free',
  },
  {
    id: 'memory.struct.extract',
    kind: 'perceive',
    description: '记忆内容 → 结构化字段（人物/日期/技能/情绪…）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.3, json: true, maxTokens: 600 },
    outputSchema: { type: 'object' },
    tier: 'free',
  },
  {
    id: 'memory.insights',
    kind: 'reason',
    description: '目标 × 相关记忆 → 洞察（JSON 数组）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.5, maxTokens: 400, noThink: true },
    outputSchema: { type: 'array' },
    tier: 'free',
  },
  {
    id: 'memory.mindmap',
    kind: 'render',
    description: '用户所有记忆 → Markdown 格式思维导图（层次化分类）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.4, maxTokens: 4000, noThink: true },
    tier: 'free',
  },
  {
    id: 'entity.summary',
    kind: 'render',
    description: '图鉴实体卡 → 卡面 AI 总结（60-120 字，事件驱动+存量补跑）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.4, json: true, maxTokens: 800, noThink: true }, // 中文 JSON 给足余量
    outputSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } },
    },
    tier: 'free',
  },
  {
    id: 'memory.share.tag',
    kind: 'perceive',
    description: '一批记忆 → 生活或工作 / 敏感类（只出枚举；共享范围用，AGENT_INFRA §7.3）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0, json: true, maxTokens: 900, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['items'],
      properties: { items: { type: 'array' } },
    },
    tier: 'free',
  },
  {
    // 找原因的证据（世界开发方案 G10）：入库之后单独一趟，一批记忆 → 清单里哪几条原因的证据（只出编号与 for / against）
    id: 'memory.reasons.judge',
    kind: 'perceive',
    description: '一批记忆 → 找原因的证据（固定清单里的编号、for / against、是不是你概括自己；世界开发方案 G10）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0, json: true, maxTokens: 1500, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['items'],
      properties: { items: { type: 'array' } },
    },
    tier: 'free',
  },
  {
    // 月度 / 年度概述（src/memory/rollups.mjs，经历页聚合第二期）：一个月的碎片或一年各月的概述与大事 → 2–3 句
    id: 'memory.rollup',
    kind: 'perceive',
    description: '一个月的记忆（或一年各月的概述与大事）→ 2–3 句第二人称的概述（经历页按年 / 一生，夜里写）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.2, json: true, maxTokens: 1200, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } },
    },
    tier: 'free',
  },
  {
    // 存量元数据回填（MEMORY_LIFE_REDESIGN §8 M2）：一批记忆 → 性质 / 主语 / 地点 / 说时间的原话
    id: 'memory.annotate.backfill',
    kind: 'perceive',
    description: '一批记忆 → 性质 / 主语（你在不在场）/ 地点 / 说时间的原话（存量元数据回填，MEMORY_LIFE_REDESIGN §8 M2）',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0, json: true, maxTokens: 2400, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['items'],
      properties: { items: { type: 'array' } },
    },
    tier: 'free',
  },
  {
    // 夜里读懂（MEMORY_UNDERSTANDING_LOOP §4.5，P1b）：一批记录 → 白名单里四项的推测，各带依据编号
    id: 'memory.understand',
    kind: 'perceive',
    description: '一批你自己说过 / 导入的记录 → 出生年、长大的地方、现在住的城、现在在做什么的推测（各带依据编号；夜里读懂，MEMORY_UNDERSTANDING_LOOP §4.5）',
    route: ['claude_fast', 'cheap', 'gedo'],
    options: { temperature: 0, json: true, maxTokens: 1200, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['guesses'],
      properties: { guesses: { type: 'array' } },
    },
    tier: 'free',
  },
  {
    id: 'memory.dimensions.assess',
    lane: 'deep', // 旧 llm/lanes.mjs DEEP_TASKS：交付物类任务走深档（内核不再认业务任务名，漏了就悄悄降档）
    kind: 'reason',
    description: '生命之花八维评估：规则分+信号+记忆采样 → 带内微调分数与解读',
    route: ['primary'],
    // 8 维中文长 JSON：4000 在生产上撞过上限（2026-10-19，解析报「Expected ',' or '}'」）。上限只是天花板，
    // 输出多长才计多少。
    options: { temperature: 0.4, json: true, maxTokens: 8000, noThink: true },
    outputSchema: {
      type: 'object',
      required: ['dimensions'],
      properties: { dimensions: { type: 'object' } }, // 顶层形状校验，字段级钳制在 dimension-engine normalize
    },
    tier: 'free',
  },

  // ── 记忆自己的（旧树没登记：直走主 / 备链，参数全由调用方给）──────────────
  {
    id: MEMORY_CHAT_TASK,
    kind: 'reason',
    description: '引擎里不带任务名的对话调用（router.chat / provider.chat）：画像、自传、叙事、认知树、目标拆解、检索重排与压缩的裸 provider 路',
    route: ['primary'],
    tier: 'free',
  },
  {
    id: MEMORY_CHAT_TEXT_TASK,
    kind: 'reason',
    description: '引擎里不带任务名的流式聚合调用（router.chatToText）：记忆页的「分析这段内容」',
    route: ['primary'],
    viaText: true, // 旧 chatToText 就是流式聚合：长 JSON 经本机代理易断流
    tier: 'free',
  },
]));

/** 引擎会传、但登记在别的模块的任务（定义逐字照抄旧表，只给 getTask 查，不进 llmTasks）。 */
export const borrowedTasks = deepFreeze(withName([
  {
    id: 'conversation.title',
    registeredBy: 'chat',
    kind: 'render',
    description: '对话 → 5-15 字标题',
    route: ['cheap', 'primary', 'gedo'],
    options: { temperature: 0.3, maxTokens: 50, noThink: true },
    tier: 'free',
  },
  {
    id: 'chat.vision.describe',
    registeredBy: 'runtime',
    kind: 'perceive',
    // 聊天读图的**兜底**车道：只在本轮真正执行的对话端点不认图时才走
    //（断供模式 / 自托管纯文本模型）。主链路有视觉时图片直接进对话模型，
    // 不经过这里 —— 转成文字必然丢掉版式、配色、图表趋势这些「看」才有的东西。
    description: '聊天附件图片 → 文字转录 + 要点描述（无视觉端点时的兜底）',
    // 尾位仍挂 gedo：断供模式下路由只剩本地端点，不挂就等于「自托管＝没有读图」。
    // 现在那台是纯文本 Qwen3，会被 requiresVision 摘掉；换成 VL 权重并置
    // GEDO_LLM_VISION=1 后它就是这条链上唯一能用的一环。
    route: ['cheap', 'primary', 'gedo'],
    requiresVision: true,
    options: { temperature: 0, maxTokens: 1200, noThink: true },
    tier: 'free',
  },
]));

export default llmTasks;
