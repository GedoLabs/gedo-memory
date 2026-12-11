// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Extract Agent Service
 * 
 * Automatically extracts structured information from conversations:
 * - Important facts about the user
 * - Skills and traits mentioned
 * - Key events and experiences
 * - Date-based reminders
 * - Goal intentions
 */

import { getLLMRouter } from '../llm/router.mjs';
import { getTask } from '../llm/tasks.mjs';
import { ENTITY_TYPES } from '../memory/entity-registry.mjs';
import { canonicalFactKey, cleanRelationValue, entityNameLine } from '../memory/entity-relation.mjs';
import { LIFE_DIMENSIONS, EPISODE_NATURES, EVENT_TIME_PRECISIONS, SUBJECT_ROLES } from '../memory/types.mjs';
import { classifyDimensions } from '../memory/dimension-classifier.mjs';
import { toWallClock, accountTimezone, resolveNow } from '../lib/timezone.mjs';
import { normalizeCounterpart, counterpartPromptBlock } from '../memory/counterpart.mjs';
import { normalizeLang } from '../lib/language.mjs';
import { classifyLifeEventByRules } from '../memory/life-event.mjs';
import { buildGoalSignalBlock, normalizeGoalSignals } from './goal-signals.mjs';
import { buildTaskSignalBlock, normalizeTaskSignals } from '../lib/task-signals.mjs';
import { RECORD_KINDS, describeKindSchemas, normalizeRecordInput } from '../records/types.mjs';
import { organizerEnabled, extractV2Enabled, inferLayer, normalizeLayer, normalizeDurability, normalizeRecordHint, verifyEvidenceSpan, preserveDetails } from '../memory/organizer.mjs';
import { lookupPlace } from '../lib/geo/cities.mjs';
import { numericDualWriteEnabled } from '../memory/write-flags.mjs';

/**
 * Analyze a conversation message for extractable information.
 * Uses LLM to detect and structure information worth remembering.
 *
 * @param {string} message
 * @param {Array}  conversationContext
 * @param {object} [opts]
 * @param {Array}  [opts.unfilledSlots] — core memory slots not yet filled for
 *   this user ({ id, label, hint }); the extractor is steered to proactively
 *   capture them and tag hits with slot_id.
 *
 * Each extraction item:
 *   { kind: 'memory'|'todo', type, content, title, due_date, tags,
 *     confidence: 0-1, importance: 'core'|'high'|'normal'|'low',
 *     slot_id: string|null, reminder_date }
 */
/**
 * 抽出来的文字用账号语言写。提示词是中文写的，不说这一句，英文账号的对话会被记成
 * 「用户计划在明年三月参加并完成半程马拉松。」这样的中文碎片，画像页、时间轴、分身的回答里都是它
 * （09-27 发布片实拍撞见）。evidence_span 是原话照抄，保持原文语言。
 */
function extractionLanguageLine(language) {
  const name = { en: 'English', ja: '日本語', zh: '简体中文' }[normalizeLang(language)];
  // 口吻：memory 的 content 会原样出现在他的时间轴与「待确认」里。此前没说，模型写成
  // 「The user wants to run a half marathon next March.」，而时间轴上别的记忆都是「I run three mornings a week…」
  // （09-28 发布片第二幕实拍，待确认页）。
  return `\n\n输出语言：content、title、entity_name、fact_key、fact_value 这些由你写的文字一律用${name}；evidence_span 是原话照抄，保持原文语言，不要翻译。`
    // 名字不是要翻译的文字（10-06 走查 I1：英文账号的「小雨」被记成了「Xiaoyu」）。
    + `\n${entityNameLine(normalizeLang(language))}`
    + `\n口吻：kind=memory 的 content 用用户自己的口吻写（第一人称：英文用 I，中文用「我」，日文省略主语或用「私」），`
    + `不要写成「用户…」「The user…」「ユーザーは…」——这些句子会原样出现在他自己的时间轴和待确认列表里。`;
}

/**
 * 抽取类提示的 system 消息：静态说明在前、标 cache，每用户 / 每天变的放末尾（evals/memory-bench ASSESSMENT §9.3 E3）。
 *
 * 此前「今天是 ${today}」嵌在提示中段（todo 那一节、event_time 那一行），把可缓存前缀从那里截断了——
 * 每个用户、每一天的前缀都不一样，Haiku 一档 0% 走缓存（pilot：LoCoMo 每用户轮 4.5k 输入全按原价）。
 * 现在静态那块全体用户逐字节相同：Anthropic 端按 `_blocks` 渲染、在静态块末尾打缓存断点（标准档 1 小时 TTL，
 * anthropic.provider prefixCacheControl）；OpenAI / gedo 端读 `content` 整串（顺序同 _blocks），
 * 自动前缀缓存同样受益于「不变的在前」。
 *
 * @param {string} staticText  不随用户 / 日期 / 语言变的说明
 * @param {Array<string|null|undefined>} dynamicParts  今天的日期、核心记忆点、已记录在案、目标 / 待办信号、输出语言…
 */
export function cachedSystemMessage(staticText, dynamicParts = []) {
  const dynamic = dynamicParts.map((p) => String(p || '').trim()).filter(Boolean).join('\n\n');
  return {
    role: 'system',
    content: dynamic ? `${staticText}\n\n${dynamic}` : staticText,
    _blocks: [{ text: staticText, cache: true }, ...(dynamic ? [{ text: dynamic }] : [])],
  };
}

/** 抽取输出上限的天花板：再往上是一次抽取在写一篇作文，不是在列事实。 */
const EXTRACT_MAX_TOKENS_CAP = 6000;
/** 输入每多 1,000 字符，输出上限多给这么多。 */
const EXTRACT_TOKENS_PER_1K_CHARS = 400;

/**
 * 抽取的输出上限随输入放宽（ASSESSMENT §2 D2 / §6.5 P7）。注册表里的 1400 / 2600 是按「一轮几句话」
 * 定的；一条贴进来的长消息能抽出十几条事实，尾部被截断时 JSON 断在一半、宽容解析吞掉，**不报错**，
 * 只是这一轮少了几条。按输入长度每 1k 字符 +400，上限 6000；不足 1k 字符与此前完全一样。
 *
 * @param {string} taskId  'memory.extract' | 'memory.review' | 'memory.records.extract'
 * @param {number} inputChars  交给模型的那段文字的长度（不含系统提示）
 */
export function extractionMaxTokens(taskId, inputChars) {
  const registered = Number(getTask(taskId)?.options?.maxTokens) || 1400;
  // 整理器 v2（MEMORY_ORGANIZER）：每条多四个字段、低分件也要输出，单轮上限 1400 → 2000（复盘本就 2600）
  const base = organizerEnabled() && taskId === 'memory.extract' ? Math.max(registered, 2000) : registered;
  const extra = Math.floor(Math.max(0, Number(inputChars) || 0) / 1000) * EXTRACT_TOKENS_PER_1K_CHARS;
  return Math.max(base, Math.min(EXTRACT_MAX_TOKENS_CAP, base + extra));
}

/**
 * 单轮抽取的静态块 v1（「信息抽取助手」；MEMORY_ORGANIZER 关着时逐字节照旧，test/extract-prompt-cache 钉缓存稳定）。
 */
const EXTRACT_STATIC_V1 = `你是一个信息抽取助手。分析用户的对话消息，判断是否包含值得长期记忆的信息或需要跟进的待办事项。

如果包含，返回 JSON:
{
  "should_extract": true,
  "extractions": [
    {
      "kind": "memory|todo|entity_fact",
      "type": "important_info|personal_trait|key_event|date_reminder (仅 kind=memory)",
      "content": "结构化的记忆内容",
      "title": "待办标题 (仅 kind=todo)",
      "due_date": "YYYY-MM-DD (仅 kind=todo，可选)",
      "entity_name": "实体名字，如 妈妈/球球/我的车 (仅 kind=entity_fact)",
      "entity_type": "person|pet|object|place|event|org|other (仅 kind=entity_fact)",
      "fact_key": "事实键 (仅 kind=entity_fact)",
      "fact_value": "事实值 (仅 kind=entity_fact)",
      "entity_names": ["该记忆提到的人/物名字"] (仅 kind=memory，可选),
      "dimensions": ["health|career|family|finance|growth|social|hobby|self_realization"] (仅 kind=memory，该记忆触及的生命之花维度，0-2 个，都不沾则空数组),
      "life_event": { "kind": "...", "subkind": "...", "unsure": "", "level": "major|minor", "status": "happened|upcoming", "transition": { "from": "...", "to": "..." }, "place": "地名", "confidence": 0.0-1.0 } (仅 kind=memory，不是人生节点则省略或 null),
      "event_time": { "value": "YYYY-MM-DD | YYYY-MM | YYYY", "precision": "day|month|year", "approximate": true/false } (仅 kind=memory，文中有**过去**的时间才给，否则省略；文中是相对时间（last Tuesday / 两周前 / 去年夏天）时，按提示末尾给出的「今天」折算成绝对日期再填，approximate 填 true),
      "tags": ["标签1", "标签2"],
      "confidence": 0.0-1.0,
      "importance": "core|high|normal|low",
      "slot_id": "命中的核心记忆点 id，未命中则 null",
      "reminder_date": "YYYY-MM-DD (仅 date_reminder 类型)",
      "intent": "statement|correction|open_loop (仅 kind=memory，缺省 statement)",
      "corrects_hint": "被纠正的旧说法（仅 intent=correction，用一句话概括你认为它推翻了什么）"
    }
  ]
}

如果没有值得记录的信息，返回:
{ "should_extract": false, "extractions": [] }

memory 类型判断标准：
- important_info: 用户分享的重要事实、偏好、习惯
- personal_trait: 用户展现的能力、性格特点、价值观、身份信息
- key_event: 重要经历、成就、转折点
- date_reminder: 提到的具体日期和相关事件

life_event 判断标准（人生节点；与 type 正交，两个都要给）：
只有真的改变了什么的事才算。按顺序过三道门，任一不过就不要输出 life_event：
- 门①「真实且关于本人」：真实发生在用户本人或其直系亲属/伴侣/子女身上。第三方的事（同事结婚、朋友升职）不算；假设、模拟、虚构的不算
- 门②「之后有什么不一样」：能写出 transition.from → transition.to（如 上海→新加坡、员工→创始人、无准证→EP获批）。写不出来就只能是 minor
- 门③「会持续多久」：这个"不一样"持续 3 个月以上或不可逆。旅行/出差/单次成就不过这门，只能是 minor
三门全过 = "major"（里程碑）；只过门① = "minor"（节点）。
kind 取值：relocation(迁徙/移民/搬家/签证身份) education(学业) career(职业) family(家庭) health(健康) finance(财务) journey(旅程) achievement(成就) relationship(关系) turning(转向)
subkind：细种类（具体是哪一件事），可选的值见输出格式里这一格的说明；拿不准就给 ""，不要硬挑
unsure：照样给出你最好的判断，只是把握不住时标上是哪一样——"is_event"＝拿不准它算不算一件事（可能只是感觉、状态或打算，或者主角不是本人）；"kind"＝是一件事，但拿不准类目或细种类（比如换工作和搬家同时发生、出差还是旅行）；拿得准给 ""
status：整件事都还没发生的（计划、即将、打算）才是 "upcoming"，且 upcoming 永远不是 major
level 只能是 "major" 或 "minor" 两个词之一，不要写别的（它是分量，不是时态；时态在 status）。
一条碎片里同时有「已经发生的变化」和「将要做的事」时，按**已经发生的那部分**判断：
「EP 已获批，计划下月去办落地手续」= 身份已经变了（major/happened），后面的行程是另一件事，不要因为出现「计划」二字就整条判成 upcoming。
place：只在文中明确提到地名时给，写地名原文即可（不要猜国家代码）
confidence：对这个判断本身的把握；没把握就调低，不要为了显得肯定而给高分

entity_fact 判断标准（优先于 memory）：
- 关于用户身边某个具体的人/宠物/物品/地点/组织的**稳定属性**（如"妈妈的生日是3月8日"、"我的车是特斯拉 Model 3"、"同事老王特别靠谱"）→ 输出 entity_fact，不要作为 memory 重复输出
- 发生的**事件**（"昨天陪妈妈去医院"）仍是 memory，不是 entity_fact；事件里提到的名字放进 entity_names
- fact_key 优先用这些固定键：relation/birthday/personality/likes/how_we_met/breed/brand/model/acquired_at/meaning/city/period/when/my_role/joined_at（relation＝这人和用户的关系）；都不贴切时用输出语言写一个简短的键（≤6字 / 3 词）
- 关于用户**自己**的信息不是 entity_fact（那是 memory 或核心记忆点）

importance 分级标准：
- core: 身份级事实（称呼、角色、价值观、重要的人、长期愿景），或命中下方核心记忆点
- high: 对理解用户有持续价值（关键经历、能力证据、当前重大挑战）
- normal: 有价值但非关键（一般偏好、近况）
- low: 价值存疑，宁可不记

intent 判断标准（仅 kind=memory；缺省 statement）：
- correction：用户在**纠正**——纠正你刚才说错的，或纠正他自己此前说过的。典型信号：
  "不是…是…"、"我已经不在…了"、"改成…"、"上次说错了"、"现在是…"。
  纠正会**取代**旧记忆，所以宁可漏判不可错判：只有用户明确在推翻某个旧说法时才给
  correction；单纯说一件新事（哪怕与旧事不同）是 statement。
- open_loop：一件**还没完成、需要跟进**但又不是待办的事（"还在等对方回复"、
  "这事悬着"）。它不该变成一条永久记忆，会被放进近期状态。
- statement：其余全部。

todo 判断标准：
- 用户提到自己要做、要交、要去、别忘了的具体事项（如"下周三要交报名表"）
- 输出简洁的 title；能推断日期时填 due_date（今天的日期在提示末尾）
- 用户向 AI 发出的当下指令不算待办

不要记录：
- 日常闲聊（你好、谢谢等）
- 已经在对话中直接处理的操作请求
- 模糊或无实质的内容
- **可结构化的生活记录，它的数值 / 金额 / 日期 / 周期本身**：订阅、账单、保单、用药、
  体征、症状、纪念日、礼物、人情、清单、工作成果、消费、行程、人生大事、课程 ——
  这些由记录工具处理，不要抽成 memory（否则同一句话会同时落成一条记录和一条碎片，
  之后改了价只改一边）。围绕它的**感受、决定、原因**仍照常抽：
  「Netflix 每月 68，下月 2 号续费」→ 不抽；「我决定退掉 Netflix，钱要省着花」→ 抽`;

/**
 * 抽取 v2 的附加段（MEMORY_LIFE_REDESIGN_2026-11 §3.2 / §4.1，`MEMORY_EXTRACT_V2=on`）：接在单轮与复盘的静态块后面，
 * 本身也是静态的——开着时全体用户的前缀仍逐字节相同（缓存照走）。上面模板里的 event_time 只到日 / 月 / 年，这一段把它改成八档加终点；
 * 严格 schema 跟着换（strict-schemas 的 *_X2），模板里的每个键都在里面（test/claude-fast-structured）。
 */
export const EXTRACT_V2_ADDENDUM = `

## 抽取 v2：每条 kind=memory 再多给三个字段，并按这里的写法给 event_time
{
  "nature": "event|state|plan|view|product|sim",
  "subject": "这件事的主角不是用户本人时，写那个人的名字（照原文）；是用户自己的事给空串",
  "subject_role": "present|hearsay|unsure——只在 subject 不是空串时给；是用户自己的事给空串",
  "place": "这件事发生在哪（城市或地名原文）；文中没提给空串",
  "evidence_span": "支撑这一条的用户原话，照抄不改一字，不超过 120 字（只能出自「用户消息」那一段，不能出自上下文里的旧消息）",
  "event_time": { "value": "YYYY-MM-DD | YYYY-MM | YYYY", "precision": "day|month|season|term|quarter|year|decade|era", "approximate": true/false, "label": "原话里的时间说法（如「2015 年夏天」「大二上学期」）；没有给空串", "end": { "value": "终点，写法同 value；只是一个时间点给空串", "precision": "同上；没有终点给空串" } }
}

nature 判断标准（与 type 正交，两个都要给）：
- event：发生过的一件事——一次经历、一次决定、一个转折
- state：持续成立的状态——住在哪、在哪工作、和谁是什么关系、长期习惯、身体状况
- plan：还没发生、打算 / 计划 / 约好要做的事
- view：观点、偏好、评价、价值观、对自己的看法
- product：只是在说 Gedo 这个产品本身（功能、设置、用起来的感受）
- sim：模拟、假设、虚构、角色扮演、平行人生里的事（不是真实发生的）

event_time（仍然只在文中有**过去**的时间时给，没有就整个省略）：
- season（季节）、term（学期）的 value 写那一段开始的那个月：「2015 年夏天」→ 2015-06，「2013 年秋季学期 / 大二上学期」→ 2013-09；原话写进 label
- 说的是一段时间（「2010 到 2015 年在深圳」「读研那三年」）就给 end：value 写起点、end.value 写终点；终点不早于起点
- 相对时间仍按提示末尾的「今天」折算，approximate 给 true

subject_role 判断标准（主角是别人时，这件事算不算用户自己的经历）：
- present：用户在场，或是当事的一方（陪妈妈去医院、参加了朋友的婚礼、收到了同事送的礼物）
- hearsay：用户不在场，只是听说或转述（听说同事结婚了、妈妈说她换了工作）
- unsure：原话看不出用户在不在场，不要猜

上下文里的旧消息只用来理解指代：照抄不到「用户消息」里的原话的条目，说明它是旧事，不要输出。

拆分：一条只说一件事。用户一句话里讲了几件事（「去年搬到新加坡，今年三月开始在 Northlight 上班」），拆成几条 memory，各自给自己的时间、地点、性质；不要把两件事揉进一条 content。`;

/** 复盘用的那一份：复盘的原文是整段对话，没有「用户消息 / 上下文」之分——去掉只适用于单轮的两处。 */
export const REVIEW_V2_ADDENDUM = EXTRACT_V2_ADDENDUM
  .replace('（只能出自「用户消息」那一段，不能出自上下文里的旧消息）', '')
  .replace('上下文里的旧消息只用来理解指代：照抄不到「用户消息」里的原话的条目，说明它是旧事，不要输出。\n\n', '');

/**
 * 单轮抽取的静态块 v2「记忆整理员」（记忆模块优化方案 2026-10 §4.1，MEMORY_ORGANIZER=on）：任务从「判断是否值得记」改成
 * 「整理全部、归层、打分，取舍由服务端做」；每条多 evidence_span / layer / durability / record_hint；数字、专名、日期
 * 必须原样进 content；删掉「数值归记录工具、不要抽成 memory」整段（试跑里 4 道题因它整类消失）；助手的话不出条目。
 */
const EXTRACT_STATIC_V2 = `你是用户的**记忆整理员**。把用户这一轮说的每一件事整理成条目：归层（layer）、打分（importance / confidence）、标耐久（durability）、照抄原话（evidence_span）。**取舍不由你做**——服务端按分级决定每条存到哪一层、要不要问用户。所以不要因为「不重要」「没把握」就漏掉一条：不重要就标 importance low、layer ephemeral；没把握就把 confidence 调低。漏掉的事服务端永远补不回来，标低了它还在冷藏层。

返回 JSON:
{
  "should_extract": true,
  "extractions": [
    {
      "kind": "memory|todo|entity_fact",
      "type": "important_info|personal_trait|key_event|date_reminder (仅 kind=memory)",
      "content": "一句话一件事；原话里的数字、金额、单位、日期、数量、专名必须原样出现在这里，不许用「显著 / 很多 / 最近 / 一些」替代",
      "evidence_span": "支撑这一条的用户原话，照抄不改一字，不超过 120 字；origin=adopted 时照抄助手原话里被采纳的那一段",
      "origin": "user|adopted（这一条是用户自己说的，还是用户这一轮采纳的助手方案；缺省 user）",
      "layer": "identity|semantic|episodic|state|ephemeral",
      "durability": "permanent|year|month|week",
      "record_hint": { "kind": "记录类型（见下方清单）或空串", "title": "记录标题或空串" },
      "title": "待办标题 (仅 kind=todo)",
      "due_date": "YYYY-MM-DD (仅 kind=todo，可选)",
      "entity_name": "实体名字，如 妈妈/球球/我的车 (仅 kind=entity_fact)",
      "entity_type": "person|pet|object|place|event|org|other (仅 kind=entity_fact)",
      "fact_key": "事实键 (仅 kind=entity_fact)",
      "fact_value": "事实值 (仅 kind=entity_fact)",
      "entity_names": ["该记忆提到的人/物名字"] (仅 kind=memory，可选),
      "dimensions": ["health|career|family|finance|growth|social|hobby|self_realization"] (仅 kind=memory，该记忆触及的生命之花维度，0-2 个，都不沾则空数组),
      "life_event": { "kind": "...", "subkind": "...", "unsure": "", "level": "major|minor", "status": "happened|upcoming", "transition": { "from": "...", "to": "..." }, "place": "地名", "confidence": 0.0-1.0 } (仅 kind=memory，不是人生节点则省略或 null),
      "event_time": { "value": "YYYY-MM-DD | YYYY-MM | YYYY", "precision": "day|month|year", "approximate": true/false } (仅 kind=memory，文中有**过去**的时间才给，否则省略；文中是相对时间（last Tuesday / 两周前 / 去年夏天）时，按提示末尾给出的「今天」折算成绝对日期再填，approximate 填 true),
      "tags": ["标签1", "标签2"],
      "confidence": 0.0-1.0,
      "importance": "core|high|normal|low",
      "slot_id": "命中的核心记忆点 id，未命中则 null",
      "reminder_date": "YYYY-MM-DD (仅 date_reminder 类型)",
      "intent": "statement|correction|open_loop|forget (仅 kind=memory，缺省 statement)",
      "corrects_hint": "被纠正的旧说法（仅 intent=correction，用一句话概括你认为它推翻了什么）；intent=forget 时写用户要你忘掉的那件事"
    }
  ]
}

这一轮没有任何关于用户的事实（纯问候、纯指令）时返回:
{ "should_extract": false, "extractions": [] }

memory 类型判断标准：
- important_info: 用户分享的重要事实、偏好、习惯
- personal_trait: 用户展现的能力、性格特点、价值观、身份信息
- key_event: 重要经历、成就、转折点
- date_reminder: 提到的具体日期和相关事件

layer 归层标准（每条必填）：
- identity: 这个人是谁——称呼、角色、价值观、长期愿景、对他重要的人
- semantic: 关于他和他世界的稳定事实、偏好、习惯、知识（住哪、喝什么、对什么过敏、谁是谁）
- episodic: 发生过的事——带时间地点的经历、成就、转折；一次性的数值记录（这次体重、这顿花了多少、这趟行程）也在这层并填 record_hint
- state: 悬着的、很快会变的——在等的回复、在办的事、这周的安排（intent=open_loop 一律 state）
- ephemeral: 对理解这个人没有长期价值的——闲聊、临时情绪、一次性的提问。照常输出，服务端不存成碎片

durability 耐久标准（每条必填）：
- permanent: 不会变的（出生地、母语、价值观、家人是谁）
- year: 一年内大概不变（住处、工作、长期习惯、宠物）
- month: 几个月内会变（在学的课、在准备的考试、短期计划）
- week: 几天内就过时（这周的安排、临时状态、在等的事）

record_hint（每条必填；不是记录就两个字段都给空串）：这条若同时该是一条可统计的生活记录，kind 从这些里选：
subscription（订阅）bill（账单）policy（保单）medication（用药）health_metric（体征）symptom_log（症状）anniversary（纪念日）gift_idea（礼物）favor（人情）list_item（清单）win_log（工作成果）expense（消费）trip（行程）residence（住处）event（人生大事）course（课程）
title 是记录的标题（Netflix / 体重 / 午饭）。

life_event 判断标准（人生节点；与 type 正交，两个都要给）：
只有真的改变了什么的事才算。按顺序过三道门，任一不过就不要输出 life_event：
- 门①「真实且关于本人」：真实发生在用户本人或其直系亲属/伴侣/子女身上。第三方的事（同事结婚、朋友升职）不算；假设、模拟、虚构的不算
- 门②「之后有什么不一样」：能写出 transition.from → transition.to（如 上海→新加坡、员工→创始人、无准证→EP获批）。写不出来就只能是 minor
- 门③「会持续多久」：这个"不一样"持续 3 个月以上或不可逆。旅行/出差/单次成就不过这门，只能是 minor
三门全过 = "major"（里程碑）；只过门① = "minor"（节点）。
kind 取值：relocation(迁徙/移民/搬家/签证身份) education(学业) career(职业) family(家庭) health(健康) finance(财务) journey(旅程) achievement(成就) relationship(关系) turning(转向)
subkind：细种类（具体是哪一件事），可选的值见输出格式里这一格的说明；拿不准就给 ""，不要硬挑
unsure：照样给出你最好的判断，只是把握不住时标上是哪一样——"is_event"＝拿不准它算不算一件事（可能只是感觉、状态或打算，或者主角不是本人）；"kind"＝是一件事，但拿不准类目或细种类（比如换工作和搬家同时发生、出差还是旅行）；拿得准给 ""
status：整件事都还没发生的（计划、即将、打算）才是 "upcoming"，且 upcoming 永远不是 major
level 只能是 "major" 或 "minor" 两个词之一，不要写别的（它是分量，不是时态；时态在 status）。
一条碎片里同时有「已经发生的变化」和「将要做的事」时，按**已经发生的那部分**判断：
「EP 已获批，计划下月去办落地手续」= 身份已经变了（major/happened），后面的行程是另一件事，不要因为出现「计划」二字就整条判成 upcoming。
place：只在文中明确提到地名时给，写地名原文即可（不要猜国家代码）
confidence：对这个判断本身的把握；没把握就调低，不要为了显得肯定而给高分

entity_fact 判断标准（优先于 memory）：
- 关于用户身边某个具体的人/宠物/物品/地点/组织的**稳定属性**（如"妈妈的生日是3月8日"、"我的车是特斯拉 Model 3"、"同事老王特别靠谱"）→ 输出 entity_fact，不要作为 memory 重复输出
- 发生的**事件**（"昨天陪妈妈去医院"）仍是 memory，不是 entity_fact；事件里提到的名字放进 entity_names
- fact_key 优先用这些固定键：relation/birthday/personality/likes/how_we_met/breed/brand/model/acquired_at/meaning/city/period/when/my_role/joined_at（relation＝这人和用户的关系）；都不贴切时用输出语言写一个简短的键（≤6字 / 3 词）
- 关于用户**自己**的信息不是 entity_fact（那是 memory 或核心记忆点）

importance 是**分层档位**，不是「记 / 不记」——四档都要输出，服务端按档决定存哪一层、要不要问：
- core: 身份级事实（称呼、角色、价值观、重要的人、长期愿景），或命中下方核心记忆点
- high: 对理解用户有持续价值（关键经历、能力证据、当前重大挑战）
- normal: 有价值但非关键（一般偏好、近况、顺带提到的细节）
- low: 价值存疑——仍要输出，服务端会放进冷藏层，只在被问到时拿出来
confidence 必须给：是你对这条判断本身的把握，没把握就给低分，不要为了显得肯定而虚高，也不要因为没把握就不输出。

intent 判断标准（仅 kind=memory；缺省 statement）：
- correction：用户在**纠正**——纠正你刚才说错的，或纠正他自己此前说过的。典型信号：
  "不是…是…"、"我已经不在…了"、"改成…"、"上次说错了"、"现在是…"。
  纠正会**取代**旧记忆，所以宁可漏判不可错判：只有用户明确在推翻某个旧说法时才给
  correction；单纯说一件新事（哪怕与旧事不同）是 statement。
- open_loop：一件**还没完成、需要跟进**但又不是待办的事（"还在等对方回复"、
  "这事悬着"）。它不该变成一条永久记忆，会被放进近期状态。
- forget：用户**明确要你忘掉 / 别再记着**某件事（"忘掉我说过的…"、"别记着…了"、"把…从记忆里删掉"）。
  content 与 corrects_hint 都写用户要忘的那件事本身（一句话）；**不要**再把那件事当成别的条目输出。
  "算了不提了"、"忘了吧（意思是不在意）"不算。
- statement：其余全部。

todo 判断标准：
- 用户提到自己要做、要交、要去、别忘了的具体事项（如"下周三要交报名表"）
- 输出简洁的 title；能推断日期时填 due_date（今天的日期在提示末尾）
- 用户向 AI 发出的当下指令不算待办

主要整理**用户**说的话：最近对话上下文里助手的话用来理解指代（「它」「那个」指什么）。只有一种情形可以从助手的话里出条目——用户这一轮**明确采纳**了上一条助手回复里的方案、安排、规则或结论（「好，就这样」「按第二个来」「行，以后都这么写」「就订这家」）：把被采纳的那部分整理成用户自己的决定（第一人称、数字与专名原样），kind=memory，origin 填 adopted，evidence_span 照抄助手原话里被采纳的那一段。
以下一律不出条目：助手提了但用户没接（没回应、换了话题、说「再想想」）的建议；助手的一般知识与解释；助手对用户的猜测与推断（「你可能是…」）；助手代写的成品（简历、邮件、文章、代码）——那是交付物，不是用户说过的事。用户自己说的条目 origin 填 user。

不输出的只有三样：纯问候与客套（你好、谢谢）、用户对你下的当下指令本身（「帮我改成…」）、已经在对话里处理完的操作请求。

但**问句和指令里顺带说出的事实照常出条目**：用户很少专门陈述自己的情况，多半是在提问时带出来的。「孩子对花生过敏，有什么零食推荐？」→ 出一条「我的孩子对花生过敏」；「我刚升了主管，第一次带团队要注意什么？」→ 出一条「我刚升为主管、第一次带团队」。整理的是句子里关于他和他身边的事，不是这个问题本身。

用户句子里提到的**他人数据、统计、规则、价格**也是他生活里的事实，照常出条目、数字原样：「我们公司出差报销每天上限 300 元」「健身房每满 10 次送 1 次」「我们组的人平均工龄 4 年」。

**专名一个字都不换**：地名、店名、品牌、作品名、机构名、人名照抄原文的写法，不写成「一家美术馆」「某个平台」「一位朋友」这类泛称；原文是英文专名就保留英文。「周末去了 Tate Modern 看展」→ content 写「周末去了 Tate Modern 看展」，不写「周末去了一家美术馆」。

拿不准算不算事实的，输出并标 layer ephemeral，由服务端决定。

数值句照常出条目：订阅、账单、用药、体征、消费、行程、课程里的数字、金额、日期、周期**原样写进 content**，并填 record_hint（服务端会同时记成一条结构化记录，两边互链；此前这类句子被整类跳过，用户问「我上次体重多少」时谁都答不上）。围绕它的感受、决定、原因另出一条。
「Netflix 每月 68，下月 2 号续费」→ 出一条 content 原样带 68 与 2 号、record_hint { kind: subscription, title: Netflix }；「我决定退掉 Netflix，钱要省着花」→ 另出一条 decision`;

/** 会话复盘的静态块 v1（五类；开关关着时逐字节照旧）。 */
const REVIEW_STATIC_V1 = `你在做**对话复盘**：读完下面这一整段对话，找出「单看某一句话看不出来、要连起来读才成形」的信息。

只输出这五类，其余一律不要：
1. **决定与它的原因**：用户在这段里定下来的事，连带他说的理由（「所以我决定…」「算了，还是…」）。
2. **反复出现的困扰**：同一件悬着的事在这段里被提起两次以上。kind 用 memory、intent 用 open_loop。
3. **跨轮拼出来的人物属性**：名字在一处、属性在另一处，要连起来才知道「谁的什么」。kind 用 entity_fact。
4. **隐含的价值观 / 偏好**：用户没直说、但从他的选择与措辞里看得出来的取向。type 用 personal_trait。
5. **人生节点**：真的改变了什么的事（搬家、入职、毕业、结婚…）。按三道门判：真实且是本人 → 之后的日子不一样了 → 变化持续 ≥3 个月；任一不过就不要给 life_event。给 life_event 时顺带给 subkind（细种类，可选的值见输出格式；拿不准给 ""）与 unsure（把握不住算不算一件事给 "is_event"、种类拿不准给 "kind"，拿得准给 ""）。

**不要输出**：
- 单独某一句话里就看得出的事实（那由单轮抽取负责，你重复一遍只会让用户多确认一次）；
- 可结构化的生活记录的**数值 / 金额 / 日期 / 周期本身**（订阅、账单、保单、用药、体征、症状、纪念日、礼物、人情、清单、工作成果、消费、行程、人生大事、课程）——它们归记录工具；围绕它的感受与决定照常输出；
- 日常闲聊、AI 自己说的话、用户对 AI 下的当下指令、草稿与中间产物；
- 猜测。看不出来就不输出，宁可漏。

返回 JSON（与单轮抽取同一形状，多一个 evidence_span）：
{
  "should_extract": true,
  "extractions": [
    {
      "kind": "memory|todo|entity_fact",
      "type": "important_info|personal_trait|key_event|decision|failure_learning|milestone|relationship_event (仅 kind=memory)",
      "content": "结构化的一句话",
      "entity_name": "实体名字 (仅 kind=entity_fact)",
      "entity_type": "person|pet|object|place|event|org|other (仅 kind=entity_fact)",
      "fact_key": "事实键 (仅 kind=entity_fact)",
      "fact_value": "事实值 (仅 kind=entity_fact)",
      "entity_names": ["这条提到的人/物名字"] (仅 kind=memory，可选),
      "dimensions": ["health|career|family|finance|growth|social|hobby|self_realization"] (仅 kind=memory),
      "life_event": { "kind": "...", "subkind": "...", "unsure": "", "level": "major|minor", "status": "happened|upcoming", "transition": { "from": "...", "to": "..." }, "place": "地名原文", "confidence": 0.0-1.0 } (仅第 5 类),
      "event_time": { "value": "YYYY-MM-DD | YYYY-MM | YYYY", "precision": "day|month|year", "approximate": true/false } (有时间才给；文中是相对时间（last Tuesday / 两周前 / 去年夏天）时，按提示末尾给出的「今天」折算成绝对日期再填，approximate 填 true),
      "intent": "statement|correction|open_loop (仅 kind=memory，缺省 statement)",
      "tags": ["标签"],
      "confidence": 0.0-1.0,
      "importance": "core|high|normal|low",
      "slot_id": "命中的核心记忆点 id，未命中 null",
      "evidence_span": "支撑这一条的原话，照抄不超过 60 字"
    }
  ]
}

没有值得记的就返回 { "should_extract": false, "extractions": [] }。

importance：core = 身份级；high = 对长期理解这个人有持续价值；normal = 有价值但不关键；low = 宁可不记。
confidence 是你对这条判断本身的把握，**必须给**：没把握就给低分，不要为了显得肯定而虚高（服务端按它决定要不要直接收下）。`;

/** 会话复盘的静态块 v2：多第 6 类「同一事实的新值」（intent correction + corrects_hint），字段与单轮 v2 对齐，数值不再排除。 */
const REVIEW_STATIC_V2 = `你在做**对话复盘**：读完下面这一整段对话，找出「单看某一句话看不出来、要连起来读才成形」的信息。

只输出这八类，其余一律不要：
1. **决定与它的原因**：用户在这段里定下来的事，连带他说的理由（「所以我决定…」「算了，还是…」）。
2. **反复出现的困扰**：同一件悬着的事在这段里被提起两次以上。kind 用 memory、intent 用 open_loop。
3. **跨轮拼出来的人物属性**：名字在一处、属性在另一处，要连起来才知道「谁的什么」。kind 用 entity_fact。
4. **隐含的价值观 / 偏好**：用户没直说、但从他的选择与措辞里看得出来的取向。type 用 personal_trait。
5. **人生节点**：真的改变了什么的事（搬家、入职、毕业、结婚…）。按三道门判：真实且是本人 → 之后的日子不一样了 → 变化持续 ≥3 个月；任一不过就不要给 life_event。给 life_event 时顺带给 subkind（细种类，可选的值见输出格式；拿不准给 ""）与 unsure（把握不住算不算一件事给 "is_event"、种类拿不准给 "kind"，拿得准给 ""）。
6. **同一事实的新值**：这段里用户说出的数量、状态、所在地、关系与此前说过的不一样了（「现在是 71 公斤了」「已经不在那家公司了」）。kind 用 memory、intent 用 correction、corrects_hint 写一句你认为它推翻了什么；数字原样写进 content。
7. **遗忘请求**：用户在这段里明确要你忘掉 / 别再记着某件事（「忘掉我说过的…」「别记着…了」）。kind 用 memory、intent 用 forget，content 与 corrects_hint 写那件事本身；那件事不要再作为别的条目输出。
8. **用户采纳的 AI 方案 / 结论**：AI 在这段里提出的方案、安排、规则或结论，用户明确接受了（「好」「就这样」「按这个来」「以后都这么做」，或之后照着做了）。写成用户自己的决定（第一人称、数字与专名原样），kind 用 memory，origin 填 adopted，evidence_span 照抄 AI 原话里被采纳的那一段。AI 提了但用户没接的、AI 的一般知识与解释、AI 对用户的猜测、AI 代写的成品（简历、邮件、文章、代码）不算。

**不要输出**：
- 单独某一句话里就看得出的事实（那由单轮抽取负责，你重复一遍只会让用户多确认一次）；
- 单看一句就有的数值句（那由单轮抽取负责）；跨轮才拼得出的数值（「上次说 73，这次说 71」）照常输出，数字原样写进 content 并填 record_hint；
- 日常闲聊、AI 自己说的话（第 8 类除外）、用户对 AI 下的当下指令、草稿与中间产物；
- 猜测。看不出来就不输出，宁可漏。

返回 JSON（与单轮抽取同一形状，多一个 evidence_span）：
{
  "should_extract": true,
  "extractions": [
    {
      "kind": "memory|todo|entity_fact",
      "type": "important_info|personal_trait|key_event|decision|failure_learning|milestone|relationship_event (仅 kind=memory)",
      "content": "一句话一件事；数字、金额、单位、日期、专名原样保留",
      "layer": "identity|semantic|episodic|state|ephemeral",
      "durability": "permanent|year|month|week",
      "record_hint": { "kind": "记录类型或空串", "title": "记录标题或空串" },
      "entity_name": "实体名字 (仅 kind=entity_fact)",
      "entity_type": "person|pet|object|place|event|org|other (仅 kind=entity_fact)",
      "fact_key": "事实键 (仅 kind=entity_fact)",
      "fact_value": "事实值 (仅 kind=entity_fact)",
      "entity_names": ["这条提到的人/物名字"] (仅 kind=memory，可选),
      "dimensions": ["health|career|family|finance|growth|social|hobby|self_realization"] (仅 kind=memory),
      "life_event": { "kind": "...", "subkind": "...", "unsure": "", "level": "major|minor", "status": "happened|upcoming", "transition": { "from": "...", "to": "..." }, "place": "地名原文", "confidence": 0.0-1.0 } (仅第 5 类),
      "event_time": { "value": "YYYY-MM-DD | YYYY-MM | YYYY", "precision": "day|month|year", "approximate": true/false } (有时间才给；文中是相对时间（last Tuesday / 两周前 / 去年夏天）时，按提示末尾给出的「今天」折算成绝对日期再填，approximate 填 true),
      "intent": "statement|correction|open_loop|forget (仅 kind=memory，缺省 statement)",
      "corrects_hint": "被纠正的旧说法（仅 intent=correction，一句话概括它推翻了什么）；intent=forget 时写用户要你忘掉的那件事",
      "tags": ["标签"],
      "confidence": 0.0-1.0,
      "importance": "core|high|normal|low",
      "slot_id": "命中的核心记忆点 id，未命中 null",
      "evidence_span": "支撑这一条的原话，照抄不改一字，不超过 120 字",
      "origin": "user|adopted（仅第 8 类填 adopted，其余 user）"
    }
  ]
}

没有值得记的就返回 { "should_extract": false, "extractions": [] }。

importance 是分层档位不是「记 / 不记」：core = 身份级；high = 对长期理解这个人有持续价值；normal = 有价值但不关键；low = 价值存疑——仍要输出，服务端放进冷藏层。
layer / durability 每条必填：layer ∈ identity（这个人是谁）/ semantic（稳定事实与偏好）/ episodic（发生过的事）/ state（悬着的、很快会变的，open_loop 一律 state）/ ephemeral（没有长期价值）；durability ∈ permanent / year / month / week。record_hint 每条必填，不是记录就两个字段给空串；kind 从 subscription / bill / policy / medication / health_metric / symptom_log / anniversary / gift_idea / favor / list_item / win_log / expense / trip / residence / event / course 里选。
confidence 是你对这条判断本身的把握，**必须给**：没把握就给低分，不要为了显得肯定而虚高（服务端按它决定要不要直接收下）。`;

export async function analyzeMessage(message, conversationContext = [], opts = {}) {
  const router = getLLMRouter();
  const organizer = organizerEnabled();
  const v2 = extractV2Enabled();
  const unfilledSlots = Array.isArray(opts.unfilledSlots) ? opts.unfilledSlots : [];
  // 「今天」必须按账号时区算：拿错时区会让用户在当地凌晨/深夜被告知是昨天或明天，
  // "明天交报名表"于是抽成错的那一天。opts.timezone 缺省回落 UTC（accountTimezone
  // 同一套判据）—— 猜错时区不如不猜。
  // 「今天」按这条消息的时间（opts.now，B3）；没给就是此刻
  const today = toWallClock(accountTimezone({ timezone: opts.timezone }), resolveNow(opts.now)).slice(0, 10);

  if (!router.isAvailable()) {
    return normalizeExtraction(ruleBasedExtraction(message, resolveNow(opts.now)), { organizer, sourceText: message });
  }

  const slotBlock = unfilledSlots.length > 0
    ? `\n\n该用户的核心画像中以下"核心记忆点"尚未填充，请优先留意捕获（命中时在 slot_id 填对应 id，importance 至少为 high）：\n${unfilledSlots.map(s => `- ${s.id}：${s.label}（${s.hint}）`).join('\n')}\n其中 id 以 entity: 开头的对应图鉴卡片的待补事实——命中时 kind 用 entity_fact，slot_id 照填，entity_name/fact_key 按该行提示填写。`
    : '';

  // Dedup steering: tell the model what the user already has on record so it
  // stops re-emitting the same goal/todo/memory turn after turn.
  const knownItems = Array.isArray(opts.knownItems) ? opts.knownItems.filter(Boolean) : [];
  // 去重 B1：清单里现在有已经存下的记忆（此前只有目标 / 待办 / 待确认），
  // 说法也改了——用户这一轮只是提起或换个说法复述时不抽；值变了才抽、标 correction。
  const knownBlock = knownItems.length > 0
    ? `\n\n以下目标 / 待办 / 记忆该用户已经记录在案。用户这一轮只是提起、或换个说法复述其中一条时不要再抽（措辞变体、换人称、加空格、改标点、多半句话都算复述）；只有值变了（数字、日期、地点、状态）才抽，并把 intent 标成 correction；全新的、不同的事项照常抽：\n${knownItems.map(t => `- ${t}`).join('\n')}`
    : '';

  // 对方是个真人（B6，memory/counterpart.mjs）：他这一轮的话放在用户消息后面，提示里多一段怎么记他的事
  const cp = normalizeCounterpart(opts.counterpart);
  const cpLine = cp ? `\n\n对方（${cp.name}）这一轮说：${cp.text}` : '';
  // 去重 B1（同上 §5 第一层）：上下文是前几轮的话，那几轮各自抽过了——只拿来理解指代，不再从里面抽（多轮重复抽取的主因）。
  // 整理器 v2 的「用户这一轮明确采纳了上一条助手回复」照旧可以出条目，所以那一版的标题把这一种除外。
  const contextLabel = organizer
    ? '最近对话上下文（只用来理解指代；用户在这些旧消息里说过的事前几轮已经处理过，不要再抽——只有用户这一轮明确采纳的助手方案按上面的规则出条目）'
    : '最近对话上下文（只用来理解指代，不要从里面抽：这些旧消息前几轮已经处理过）';
  const userContent = `用户消息：${message}${cpLine}\n\n${conversationContext.length > 0 ? `${contextLabel}：\n${conversationContext.slice(-5).map(m => `${m.role}: ${m.content}`).join('\n')}` : ''}`;
  // 照抄的原话可以出自对方那一句：核验时两句一起算
  const sourceText = cp ? `${message}\n${cp.text}` : message;
  // 用户这一轮采纳的助手方案（origin adopted）：照抄的是上一条助手回复里的话，核验对那一条
  const adoptText = [...conversationContext.slice(-5)].reverse().find((m) => m?.role === 'assistant' && m.content)?.content || null;

  try {
    // 任务路由（K4）：默认 gedo 自有模型端点（本地 Qwen3 / 训练后的 Gedo Persona），
    // 失败降级外部主/备链；参数与 schema 在 llm/tasks.mjs 的 memory.extract 条目
    const response = await router.runTask('memory.extract', [
      cachedSystemMessage((organizer ? EXTRACT_STATIC_V2 : EXTRACT_STATIC_V1) + (v2 ? EXTRACT_V2_ADDENDUM : ''),
      // 以下每用户 / 每天都变：放在缓存断点之后
      [`今天是 ${today}。`, slotBlock, knownBlock, counterpartPromptBlock(cp), extractionLanguageLine(opts.language)]),
      {
        role: 'user',
        content: userContent,
      },
    ], { maxTokens: extractionMaxTokens('memory.extract', userContent.length) });

    // 路由层已完成 JSON 宽容解析 + schema 校验，此处直接拿结构化结果
    const recent = conversationContext.slice(-5);
    const textOf = (role) => recent.filter((m) => m?.role === role).map((m) => String(m.content || '')).join('\n') || null;
    const normalized = normalizeExtraction(response.json, { organizer, v2, sourceText, adoptText, contextText: textOf('user'), assistantText: textOf('assistant') });
    normalized.provenance = response.provenance || null; // 溯源：哪个端点/模型抽取的
    return normalized;
  } catch (error) {
    console.error('[ExtractService] analyzeMessage error:', error);
    return normalizeExtraction(ruleBasedExtraction(message, resolveNow(opts.now)), { organizer, sourceText: message });
  }
}

const IMPORTANCE_LEVELS = ['core', 'high', 'normal', 'low'];

/** Defensive normalisation of LLM / rule output to the unified shape. */
/**
 * 会话级复盘抽取。
 *
 * 与 `analyzeMessage` 的分工：单轮抽「这句话里的事实」，看的是新消息 + 最近 5 条；
 * 这条抽「一整段话里才看得出的东西」，看的是整段原文。今天所有整理都在碎片之上
 * 进行、从不回到会话，于是**跨多轮才成形的信息一条都抽不到**：一个决定分三轮讲完、
 * 一个人物在第十二轮才说出名字、一个反复出现的困扰、一次谈话里隐含的价值观。
 *
 * 输出与 `memory.extract` 同 schema（`normalizeExtraction` 与 ajv 一份都不用改），
 * 多一个 `evidence_span`：复盘的原文离用户更远，收件箱要能把原话摆出来。
 *
 * **没有规则兜底**：跨轮成形这件事没有确定性算法能做，router 不可用就老实返回空
 * （单轮那条路的 `ruleBasedExtraction` 至少还能正则出日期与待办，这里连那个都没有；
 * 硬造一个关键词版复盘只会产出噪声候选，而候选是要用户一条条过的）。
 *
 * @param {string} chunkText 一段会话的原文（调用方已按 chunkConversations 分块）
 * @param {{ knownItems?: string[], unfilledSlots?: object[], timezone?: string }} [opts]
 * @returns {Promise<{ should_extract: boolean, extractions: object[] }>}
 */
export async function analyzeConversation(chunkText, opts = {}) {
  const text = String(chunkText || '').trim();
  if (!text) return { should_extract: false, extractions: [] };

  const router = getLLMRouter();
  if (!router.isAvailable()) return { should_extract: false, extractions: [] };
  const organizer = organizerEnabled();
  const v2 = extractV2Enabled();

  // 「今天」按这条消息的时间（opts.now，B3）；没给就是此刻
  const today = toWallClock(accountTimezone({ timezone: opts.timezone }), resolveNow(opts.now)).slice(0, 10);

  // 已记录在案的清单比单轮长得多（复盘看整段，重复的机会也大得多）。
  const knownItems = Array.isArray(opts.knownItems) ? opts.knownItems.filter(Boolean) : [];
  const knownBlock = knownItems.length > 0
    ? `\n\n以下内容**已经记录在案**（含这段对话里单轮抽取已经抽走的），一条都不要重复输出；`
      + `措辞变体、换个说法、补个标点都算重复：\n${knownItems.map(t => `- ${t}`).join('\n')}`
    : '';

  // 目标信号（GOALS_FROM_ACTIONS G3）：调用方给了 `goalSignals` 才追加那一块、才回 `goal_signals`。
  // 不给＝与改动前逐字一致（灰度外的账号、单测、导入路径都走这条）。
  const goalSignals = opts.goalSignals && typeof opts.goalSignals === 'object' ? opts.goalSignals : null;
  const goalBlock = goalSignals ? buildGoalSignalBlock(goalSignals) : '';
  // 待办信号：同上，调用方给了还开着的待办才追加、才回 `task_signals`。
  const taskSignals = opts.taskSignals && Array.isArray(opts.taskSignals.tasks) && opts.taskSignals.tasks.length ? opts.taskSignals : null;
  const taskBlock = taskSignals ? buildTaskSignalBlock(taskSignals) : '';

  const slotBlock = Array.isArray(opts.unfilledSlots) && opts.unfilledSlots.length > 0
    ? `\n\n该用户的核心画像里这些"核心记忆点"还空着，看到就优先捕获（命中时 slot_id 填对应 id，importance 至少 high）：\n`
      + opts.unfilledSlots.map(s => `- ${s.id}：${s.label}（${s.hint}）`).join('\n')
      + `\n其中 id 以 entity: 开头的对应图鉴卡待补事实——命中时 kind 用 entity_fact，slot_id 照填。`
    : '';

  try {
    const response = await router.runTask('memory.review', [
      cachedSystemMessage((organizer ? REVIEW_STATIC_V2 : REVIEW_STATIC_V1) + (v2 ? REVIEW_V2_ADDENDUM : ''),
      // 以下每用户 / 每天都变：放在缓存断点之后
      [`今天是 ${today}。`, slotBlock, knownBlock, goalBlock, taskBlock, extractionLanguageLine(opts.language)]),
      { role: 'user', content: `对话原文：\n${text}` },
    ], {
      maxTokens: extractionMaxTokens('memory.review', text.length),
      // 带了目标 / 待办信号那几块时不走结构化输出：严格 schema 装上它们就超了 API 的语法上限（strict-schemas.mjs 文件头）
      ...(goalSignals || taskSignals ? { structured: false } : {}),
    });
    const normalized = normalizeExtraction(response.json, { organizer, v2, sourceText: text });
    if (!goalSignals && !taskSignals) return normalized;
    return {
      ...normalized,
      ...(goalSignals ? {
        goal_signals: normalizeGoalSignals(response.json?.goal_signals, {
          goalRefs: (goalSignals.goals || []).map(g => g.ref),
          taskRefs: (goalSignals.tasks || []).map(t => t.ref),
        }),
      } : {}),
      ...(taskSignals ? {
        task_signals: normalizeTaskSignals(response.json?.task_signals, {
          taskRefs: taskSignals.tasks.map(t => t.ref),
          text,
        }),
      } : {}),
    };
  } catch (error) {
    console.error('[ExtractService] review error:', error?.message || error);
    return { should_extract: false, extractions: [] };
  }
}

// ── 被动记录抽取（ASSESSMENT §6.2 / §6.5 P12）────────────────────────────────

/** 一轮最多收几条记录草稿：多于此多半是把一段闲聊拆碎了，宁可少。 */
const RECORD_DRAFTS_PER_TURN = 5;

/** `MEMORY_RECORDS_EXTRACT=off|0|false` 关掉；缺省开。 */
export function recordsExtractEnabled(env = process.env) {
  const v = String(env.MEMORY_RECORDS_EXTRACT ?? 'on').trim().toLowerCase();
  return !['off', '0', 'false', 'no'].includes(v);
}

/** 16 种内置 kind 的字段表（键 + 形状），直接从词表生成——改词表不用改提示。 */
function recordKindLines() {
  const schemas = describeKindSchemas();
  return Object.keys(RECORD_KINDS).map((kind) => {
    const d = schemas[kind];
    const required = new Set(d.required || []);
    // 内部关联键（brief_id 之类）不给模型看：它们由服务端写，模型填了也是编的
    const fields = Object.entries(d.fields).filter(([name]) => !/_id$/.test(name)).map(([name, f]) => {
      const shape = Array.isArray(f.enum) ? f.enum.join('|')
        : f.format === 'date' ? (f.pattern && !f.pattern.startsWith('^\\d{4}') ? 'YYYY-MM-DD 或 MM-DD' : 'YYYY-MM-DD')
          : f.format === 'datetime' ? 'YYYY-MM-DDTHH:mm'
            : f.type === 'number' || f.type === 'integer' ? '数字'
              : f.type === 'boolean' ? 'true|false'
                : f.type === 'array' ? '数组' : '文字';
      return `${name}${required.has(name) ? '*' : ''}(${shape})`;
    });
    return `- ${kind}：${fields.join(', ')}`;
  }).join('\n');
}

/**
 * 从用户这一轮里抽**生活记录草稿**（与 `record_upsert` 的 items 同形：kind / title / fields）。
 *
 * 与 `analyzeMessage` 各管一类：那边的提示明写「数值归记录工具，不要抽成 memory」，于是在没有对话
 * 模型调工具的地方（评测回放、对话模型没想起调工具的那一轮）这类事实整类消失（A1）。这条把它接住，
 * 落 record_suggest 待确认，收下才建记录。那条排除规则**不动**。
 *
 * 每条过 `normalizeRecordInput`：kind 只认 16 种内置的，字段键按各 kind 的 schema，校验不过的丢掉。
 * **没有规则兜底**：router 不可用就是空（规则猜出来的记录只会是噪音，与 suggestRecords 同一条判断）。
 *
 * @returns {Promise<Array<{ kind: string, title: string, fields: object }>>}
 */
/**
 * P12 记录草稿提示的静态块按开关微调（数值双写 §4.2，MEMORY_NUMERIC_DUAL_WRITE）：放开「用户身边的人 / 宠物的
 * 测量值与花销」——此前一律算「别人的事」，于是「球球今天称了 12 公斤」整句没人接。关着时原样返回（缓存前缀不变）。
 */
const RECORDS_OTHERS_V1 = '别人的事、假设、玩笑、问 AI 的问题都不算。';
const RECORDS_OTHERS_V2 = '别人的事、假设、玩笑、问 AI 的问题都不算；但用户身边的人 / 宠物的测量值与花销算（「球球今天称了 12 公斤」「给妈妈买药花了 80」），for_whom 写那个名字。';
function recordsStaticFor(text) {
  return numericDualWriteEnabled() ? text.replace(RECORDS_OTHERS_V1, RECORDS_OTHERS_V2) : text;
}

export async function analyzeRecordDrafts(message, conversationContext = [], opts = {}) {
  const text = String(message || '').trim();
  if (!text || !recordsExtractEnabled()) return [];
  const router = getLLMRouter();
  if (!router.isAvailable()) return [];
  // 「今天」按这条消息的时间（opts.now，B3）；没给就是此刻
  const today = toWallClock(accountTimezone({ timezone: opts.timezone }), resolveNow(opts.now)).slice(0, 10);
  const lang = { en: 'English', ja: '日本語', zh: '简体中文' }[normalizeLang(opts.language)];
  const userContent = `用户消息：${text}\n\n${conversationContext.length > 0 ? `最近对话上下文（只用来理解指代，不要从里面抽）：\n${conversationContext.slice(-5).map(m => `${m.role}: ${m.content}`).join('\n')}` : ''}`;

  let json = null;
  try {
    const response = await router.runTask('memory.records.extract', [
      cachedSystemMessage(recordsStaticFor(`你在帮用户记**生活记录**：从用户这一轮说的话里，找出他明确陈述过、值得记一笔的结构化事实——花了多少钱、量了体重 / 血压、订了什么、吃什么药、去哪旅行、住在哪、哪天纪念日、帮了谁 / 欠了谁人情、做成了什么、在上什么课、要买的清单。

kind 只能是下面 16 种之一，字段键只能用该 kind 列出的（* 为必填，括号里是取值形状）：
${recordKindLines()}

规则：
- 只抽**用户本人这一轮**明确说出的；上下文只用来理解指代。别人的事、假设、玩笑、问 AI 的问题都不算。
- 字段只填原文里有的，不猜。金额、数值只在原文真的报了数字时才填；币种看不出就不填。
- 日期一律 YYYY-MM-DD。相对时间（昨天 / last Tuesday / 两周前）按提示末尾给出的「今天」折算；只说了「今天」就填那一天。
- 一次性的消费用 expense；周期扣费的才是 subscription / bill。体重、血压、步数这类量出来的数用 health_metric（metric 写指标名，value 写数字，unit 写单位）。
- title 用提示末尾指定的语言写，简短（如「午饭」「Netflix」「东京之行」）。
- 一轮最多 ${RECORD_DRAFTS_PER_TURN} 条；没有就返回空数组，宁可漏，不要编。

只返回 JSON：{"records":[{"kind":"expense","title":"…","fields":{…}}]}`),
      // 以下每用户 / 每天都变：放在缓存断点之后
      [`今天是 ${today}。`, `title 用${lang}写。`]),
      { role: 'user', content: userContent },
    ], { maxTokens: extractionMaxTokens('memory.records.extract', userContent.length) });
    json = response.json;
  } catch (error) {
    console.error('[ExtractService] records extract error:', error?.message || error);
    return [];
  }
  return normalizeRecordDrafts(json);
}

/**
 * 模型输出 → 校验过的草稿（kind 白名单 = 16 种内置；字段过 normalizeRecordInput，不过的丢）。
 * @returns {Array<{ kind: string, title: string, fields: object }>}
 */
export function normalizeRecordDrafts(json) {
  const list = Array.isArray(json?.records) ? json.records : [];
  const out = [];
  for (const r of list) {
    if (out.length >= RECORD_DRAFTS_PER_TURN) break;
    if (!r || typeof r !== 'object') continue;
    const kind = String(r.kind || '').trim();
    if (!Object.prototype.hasOwnProperty.call(RECORD_KINDS, kind)) continue;
    const fields = r.fields && typeof r.fields === 'object' && !Array.isArray(r.fields) ? r.fields : {};
    const norm = normalizeRecordInput(kind, { title: typeof r.title === 'string' ? r.title : '', fields });
    if (!norm.ok) continue;
    out.push({ kind, title: norm.value.title, fields: norm.value.fields });
  }
  return out;
}

/** 证据原文：≤120 字，空串归一成 null（模型给空字符串比不给更常见）。 */
function normalizeEvidenceSpan(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim().slice(0, 120);
  return t || null;
}

/**
 * @param {object} result  模型 / 规则输出
 * @param {{ organizer?: boolean, sourceText?: string|null }} [opts]  整理器 v2 开着时多四个字段并核验 evidence_span
 *   是 sourceText 的子串、原话有数字而 content 没有时用原话（memory/organizer.mjs）。关着时输出形状逐字节不变。
 */
function normalizeExtraction(result, { organizer = false, v2 = false, sourceText = null, adoptText = null, contextText = null, assistantText = null } = {}) {
  if (!result || typeof result !== 'object') return { should_extract: false, extractions: [] };
  const extractions = (Array.isArray(result.extractions) ? result.extractions : [])
    .filter(e => e && typeof e === 'object')
    .map(e => {
      const kind = e.kind === 'todo' ? 'todo' : e.kind === 'entity_fact' ? 'entity_fact' : 'memory';
      const spanRaw = normalizeEvidenceSpan(e.evidence_span);
      // 用户采纳的助手方案（整理器 v2，10-27 记忆即服务 §3.8）：只认 memory；照抄的必须真是助手那一段的子串
      //（单轮核对上一条助手回复，复盘核对整段原文）。核不上就整条不要——没有出处的「你采纳过」比漏一条更糟
      const adopted = organizer && kind === 'memory' && e.origin === 'adopted';
      // 整理器 v2：原话必须真是原文的子串，润色过的「原话」比没有更糟（它会顶着原话的名字进证据）
      const span = !organizer && !v2 ? spanRaw : verifyEvidenceSpan(spanRaw, adopted ? (adoptText ?? sourceText) : sourceText);
      if (adopted && !span) return null;
      // 去重 B2（抽取 v2）：照抄的原话不在本轮、却在上下文的旧消息里——这是前几轮的旧事被又抽了一遍，整条不要。
      // 只在「确认出自旧消息」时丢：原话照抄得不准（本轮、上下文都对不上）的照旧留着，宁可多存一条也不丢新事。
      if (v2 && kind === 'memory' && !adopted && spanRaw && !span && contextText && verifyEvidenceSpan(spanRaw, contextText)) return null;
      // 确认状态要真（G11）：照抄的原话只在助手说过的话里、你这一轮没说，又没标「采纳」——那是助手的话被记成了你的事，整条不要。
      // 你明确采纳的照旧走 adopted（核对的是同一段助手回复，记 ai_adopted）。
      if (v2 && kind === 'memory' && !adopted && spanRaw && !span && assistantText && verifyEvidenceSpan(spanRaw, assistantText)) return null;
      if (kind === 'entity_fact') {
        // 三字段缺一即丢弃（防御 LLM 幻觉输出半截事实）。
        const entityName = String(e.entity_name || '').trim();
        // 关系键归一成 relation：落库时它写到卡片的 relation 字段上，不当普通事实（I1）。
        const factKey = canonicalFactKey(String(e.fact_key || '').trim().slice(0, 40));
        const rawValue = String(e.fact_value || '').trim().slice(0, 200);
        const factValue = factKey === 'relation' ? cleanRelationValue(rawValue) : rawValue;
        if (!entityName || !factKey || !factValue) return null;
        return {
          kind,
          entity_name: entityName,
          entity_type: ENTITY_TYPES.includes(e.entity_type) ? e.entity_type : 'person',
          fact_key: factKey,
          fact_value: factValue,
          content: `${entityName}：${factKey} = ${factValue}`,
          tags: [],
          confidence: typeof e.confidence === 'number' ? Math.max(0, Math.min(1, e.confidence)) : 0.5,
          confidence_explicit: typeof e.confidence === 'number',
          importance: IMPORTANCE_LEVELS.includes(e.importance) ? e.importance : 'high',
          slot_id: typeof e.slot_id === 'string' && e.slot_id ? e.slot_id : null,
          evidence_span: span,
          ...(organizer ? { layer: normalizeLayer(e.layer, 'semantic'), durability: normalizeDurability(e.durability, normalizeLayer(e.layer, 'semantic')), record_hint: null } : {}),
        };
      }
      const content0 = String(e.content || e.title || '').trim();
      // 整理器 v2：原话里有数字（或英文正文丢了原话里的专名）而改写里没有 → 正文用原话（试跑「改写丢数字」、开发集「MoMA → 一家博物馆」）
      // 采纳的助手方案不换：照抄的是 AI 的话，正文要留用户自己的决定（第一人称）
      const content = organizer && kind === 'memory' && !adopted ? preserveDetails(content0, span) : content0;
      const typeV = kind === 'memory' ? (e.type || 'important_info') : null;
      // 纠正/未闭环（信任面 V2 §4.3）：白名单钳制，脏值一律落 statement。
      // 判错的代价不对称——把普通陈述当成纠正会去**取代**一条好记忆，
      // 所以宁可漏判：只认模型明确给的那两个词。
      // forget（B5）：用户要你忘掉某件事——只在整理器 v2 的提示里有这个词，服务端据此去忘、不把它当新记忆存
      const intentV = kind === 'memory' && (e.intent === 'correction' || e.intent === 'open_loop' || (organizer && e.intent === 'forget')) ? e.intent : 'statement';
      const organizerFields = organizer ? (() => {
        const layer = normalizeLayer(e.layer, inferLayer({ kind, type: typeV, intent: intentV }));
        return {
          layer, durability: normalizeDurability(e.durability, layer), record_hint: kind === 'memory' ? normalizeRecordHint(e.record_hint) : null,
          origin: adopted ? 'adopted' : 'user',
        };
      })() : {};
      return {
        kind,
        type: typeV,
        content,
        title: kind === 'todo' ? String(e.title || content).trim().slice(0, 120) : null,
        due_date: kind === 'todo' ? (e.due_date || null) : null,
        entity_names: kind === 'memory' && Array.isArray(e.entity_names)
          ? e.entity_names.map(String).slice(0, 5)
          : [],
        // 维度：LLM 显式给了（含空数组）就钳制采纳；缺失（规则兜底/旧模型输出）
        // 才用关键词分类器补——两条路径都可能合法地得出"空"。
        dimensions: kind !== 'memory' ? []
          : Array.isArray(e.dimensions)
            ? e.dimensions.filter(d => LIFE_DIMENSIONS.includes(d)).slice(0, 2)
            : classifyDimensions(content, Array.isArray(e.tags) ? e.tags.map(String) : []),
        tags: Array.isArray(e.tags) ? e.tags.map(String).slice(0, 8) : [],
        confidence: typeof e.confidence === 'number' ? Math.max(0, Math.min(1, e.confidence)) : 0.5,
        // 上面那个 0.5 是**兜底值，不是模型的判断**。自动收下要的是「模型自己给了
        // 多少把握」，所以判定必须看得见这个区别 —— 否则漏填 confidence 的输出会
        // 被当成「模型说 0.5」，与 capture-band 的 confidence_missing 判据错位
        //（那条判据存在的全部理由就是不让兜底值参与自动收下）。
        confidence_explicit: typeof e.confidence === 'number',
        importance: IMPORTANCE_LEVELS.includes(e.importance) ? e.importance : 'normal',
        slot_id: typeof e.slot_id === 'string' && e.slot_id ? e.slot_id : null,
        reminder_date: e.reminder_date || null,
        // 人生节点与事件时间原样带出，**在这里不归一**：地点查表、门① 复核、
        // 等级钳制都在 memory/life-event.mjs 里做（那里才看得到 tags）。
        life_event: kind === 'memory' && e.life_event && typeof e.life_event === 'object' ? e.life_event : null,
        event_time: kind === 'memory' && e.event_time && typeof e.event_time === 'object' ? e.event_time : null,
        intent: intentV,
        corrects_hint: kind === 'memory' && (intentV === 'correction' || intentV === 'forget') && typeof e.corrects_hint === 'string'
          ? e.corrects_hint.trim().slice(0, 200) : null,
        // 「来自哪几句」：
        // 复盘的原文离用户更远，收件箱要能把原话摆出来他才判断得了。单轮那条路
        // 不问这个字段，于是恒为 null —— 它有 evidence（evidenceOfTurn 采的原话）。
        evidence_span: span,
        ...organizerFields,
        // 抽取 v2：三样标注原样带出（只钳形状，地点查表、主语对卡在 extractionPayloadFields 里做）；关着时不落键，输出形状照旧
        ...(v2 && kind === 'memory' ? v2Fields(e) : {}),
      };
    })
    .filter(e => e && e.content);
  return { should_extract: extractions.length > 0, extractions };
}

/** 抽取 v2 的三样（nature / subject / place）与清过的 event_time：空串当没给，脏值整项不要。 */
function v2Fields(e) {
  const out = {};
  if (EPISODE_NATURES.includes(e.nature)) out.nature = e.nature;
  const subject = typeof e.subject === 'string' ? e.subject.trim().slice(0, 60) : '';
  if (subject && !SELF_WORDS.has(subject.toLowerCase())) {
    out.subject = subject;
    // G9：主语是别人时你在不在场；没给或认不出的不落（读口那一侧当「拿不准」）
    if (SUBJECT_ROLES.includes(e.subject_role)) out.subject_role = e.subject_role;
  }
  const place = typeof e.place === 'string' ? e.place.trim().slice(0, 120) : '';
  if (place) out.place = place;
  const et = cleanEventTimeV2(e.event_time);
  if (et !== undefined) out.event_time = et;
  return out;
}
const SELF_WORDS = new Set(['self', 'me', 'i', 'user', '我', '用户', '本人', '自分', '私', 'ユーザー']);

/** 结构化输出的 event_time 用空串占位（label / end）：清成 normalizeEventTime 认得的样子；value 也是空的就当没给（null）。 */
function cleanEventTimeV2(raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object') return null;
  const value = typeof raw.value === 'string' ? raw.value.trim() : '';
  if (!value) return null;
  const precision = EVENT_TIME_PRECISIONS.includes(raw.precision) ? raw.precision : undefined;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 200) : undefined;
  const endValue = typeof raw.end?.value === 'string' ? raw.end.value.trim() : '';
  const end = endValue ? { value: endValue, ...(EVENT_TIME_PRECISIONS.includes(raw.end.precision) ? { precision: raw.end.precision } : {}) } : undefined;
  return {
    value,
    ...(precision ? { precision } : {}),
    ...(typeof raw.approximate === 'boolean' ? { approximate: raw.approximate } : {}),
    ...(label ? { label } : {}),
    ...(end ? { end } : {}),
  };
}

/**
 * 抽取 v2 → 候选 payload 的三样标注（单轮与复盘两条路共用）：地点查城市表补城与国家；主语能对上人物卡就挂卡。
 * 性质是 sim 的另给 extraTags ['sim']：走现有的虚构隔离（不判人生节点、不进画像）。
 * @param {object} ext  normalizeExtraction 之后的一条
 * @param {{ matchPerson?: (name: string) => ({ id: string, entity_type?: string } | null) }} [opts]
 * @returns {{ fields: { nature?: string, subject?: object, place?: object }, extraTags: string[] }}
 */
export function extractionPayloadFields(ext, { matchPerson = null } = {}) {
  const fields = {};
  const extraTags = [];
  if (!ext || typeof ext !== 'object') return { fields, extraTags };
  if (EPISODE_NATURES.includes(ext.nature)) {
    fields.nature = ext.nature;
    if (ext.nature === 'sim') extraTags.push('sim');
  }
  if (typeof ext.place === 'string' && ext.place.trim()) {
    const name = ext.place.trim().slice(0, 120);
    const hit = lookupPlace(name);
    fields.place = { name, city: hit?.city ?? null, country: hit?.country ?? null, entity_id: null };
  }
  if (typeof ext.subject === 'string' && ext.subject.trim()) {
    const name = ext.subject.trim().slice(0, 60);
    let card = null;
    try { card = matchPerson ? matchPerson(name) : null; } catch { card = null; }
    fields.subject = {
      name, entity_id: card && (!card.entity_type || card.entity_type === 'person') ? card.id : null,
      ...(SUBJECT_ROLES.includes(ext.subject_role) ? { role: ext.subject_role } : {}),
    };
  }
  return { fields, extraTags };
}

/**
 * Rule-based extraction as fallback
 */
function ruleBasedExtraction(message, now = new Date()) {
  const extractions = [];
  const lower = message.toLowerCase();

  // Detect personal traits
  const traitPatterns = [
    { pattern: /我擅长(.+)/g, type: 'personal_trait', tag: 'skill' },
    { pattern: /我喜欢(.+)/g, type: 'personal_trait', tag: 'preference' },
    { pattern: /我的专业是(.+)/g, type: 'personal_trait', tag: 'profession' },
  ];

  for (const { pattern, type, tag } of traitPatterns) {
    const match = pattern.exec(message);
    if (match) {
      extractions.push({
        type,
        content: match[0],
        tags: [tag],
        confidence: 0.6,
      });
    }
  }

  // 人生节点的规则兜底。**替代了原来的「刚刚/今天我/昨天/上周/最近/终于 + >15字
  // → key_event」那条**：那条规则是双端「里程碑」宽桶的主要来源之一 —— 时间副词
  // 说明的是「什么时候说的」，不是「发生了什么」，用它判经历等于把闲聊全收进来。
  // 换成类目关键词 + 城市词典，只在真的认出一类人生事件时才出，且只给 minor。
  const ruleLifeEvent = classifyLifeEventByRules(message);
  if (ruleLifeEvent) {
    extractions.push({
      type: 'key_event',
      content: message,
      tags: ['experience'],
      confidence: 0.5,
      life_event: ruleLifeEvent,
    });
  }

  // Detect date reminders
  const dateMatch = message.match(/(\d{1,2})月(\d{1,2})[日号]/);
  if (dateMatch) {
    const month = parseInt(dateMatch[1]);
    const day = parseInt(dateMatch[2]);
    const year = now.getFullYear();
    const date = new Date(year, month - 1, day);
    if (date < now) date.setFullYear(year + 1);

    extractions.push({
      type: 'date_reminder',
      content: message,
      tags: ['reminder'],
      confidence: 0.7,
      reminder_date: date.toISOString().split('T')[0],
    });
  }

  // Detect todo candidates ("记得/别忘了/要交/得做…")
  const todoPatterns = [
    /(?:别忘了|记得|提醒我)(.{2,60})/,
    /(?:明天|后天|今晚|本周|下周[一二三四五六日天]?|周[一二三四五六日天]|下个?月)[^，。！？]{0,20}?(?:要|得|去|交|做|完成|提交|报名|准备)[^，。！？]{0,40}/,
  ];
  for (const pattern of todoPatterns) {
    const match = pattern.exec(message);
    if (match) {
      const title = (match[1] || match[0]).trim().slice(0, 80);
      if (title.length >= 2) {
        extractions.push({
          kind: 'todo',
          title,
          content: title,
          tags: ['todo'],
          confidence: 0.6,
          importance: 'normal',
        });
      }
      break;
    }
  }

  return {
    should_extract: extractions.length > 0,
    extractions,
  };
}

/**
 * Generate a conversation title from messages
 */
export async function summarizeConversation(messages) {
  const router = getLLMRouter();

  if (!router.isAvailable() || messages.length < 2) {
    return messages[0]?.content?.slice(0, 30) || '新对话';
  }

  try {
    const response = await router.runTask('conversation.title', [
      {
        role: 'system',
        content: '根据对话内容，用 5-15 个字生成对话标题。直接返回标题，不要格式化。',
      },
      {
        role: 'user',
        content: messages.slice(0, 6).map(m => `${m.role}: ${m.content?.slice(0, 100)}`).join('\n'),
      },
    ]);

    return response.content.trim().replace(/^["'「]|["'」]$/g, '').slice(0, 50);
  } catch {
    return messages[0]?.content?.slice(0, 30) || '新对话';
  }
}

export default {
  analyzeMessage,
  extractionPayloadFields,
  analyzeRecordDrafts,
  cachedSystemMessage,
  normalizeRecordDrafts,
  recordsExtractEnabled,
  summarizeConversation,
  extractionMaxTokens,
};
