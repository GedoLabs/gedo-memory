// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆三个感知任务的严格 schema（结构化输出用；内核 llm/strict-schemas.mjs 只剩机制，业务 schema 随各模块的任务定义登记，
 * 见 core/kernel/AGENTS.md）。下面的定义逐字搬自旧树 第 40–166 行
 *（复杂度计数、STRUCTURED_SKIPPED 与上限常量是机制，留在内核）。llm-tasks.mjs 把它们挂在 memory.extract / memory.review /
 * memory.rerank 的 strictSchema 上：前两个是函数形式，整理器 v2（MEMORY_ORGANIZER）开着时换 V2，router 每次调用时取。
 * 纯数据：只 import 自己。
 */
const str = (description) => (description ? { type: 'string', description } : { type: 'string' });
const num = (description) => (description ? { type: 'number', description } : { type: 'number' });
const bool = () => ({ type: 'boolean' });
const arr = (items) => ({ type: 'array', items });
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });

const LIFE_EVENT = nullable(obj({
  kind: str('relocation|education|career|family|health|finance|journey|achievement|relationship|turning'),
  // 细种类（11-25，世界开发方案 G9）：strict 下每格必填，拿不准给空串——服务端认不出的一律当没给
  subkind: str('move_local|move_city|school_start|graduation|exam|course_done|job_start|job_change|promotion|job_end|startup|stage_change|marriage|separation|childbirth|bereavement|household_change|partnership|meeting|farewell|hospital_stay|illness|home_purchase|big_money|lending|trip|business_trip|visit_family|goal_reached|decision；拿不准给 ""'),
  // 拿不准（G9，11-26）：is_event＝算不算一件事拿不准、kind＝种类拿不准；拿得准给空串。必填字符串，计数不涨
  unsure: str('is_event|kind；拿得准给 ""'),
  level: str('major|minor'),
  status: str('happened|upcoming'),
  transition: nullable(obj({ from: str(), to: str() })),
  place: str('地名原文；文中没提地名给 ""'),
  confidence: num('0.0-1.0'),
}));

const EVENT_TIME = nullable(obj({
  value: str('YYYY-MM-DD | YYYY-MM | YYYY'),
  precision: str('day|month|year'),
  approximate: bool(),
}));

/** 只有 entity_fact 才用的四个字段可选（最常空着，见文件头）；其余全部必填。 */
const ENTITY_ONLY = ['entity_name', 'entity_type', 'fact_key', 'fact_value'];

/** memory.extract / memory.review 的一条（extract.service 两条提示里的 JSON 模板逐字段）。 */
function extractItem(typeDescription, extra = {}) {
  const properties = {
    kind: str('memory|todo|entity_fact'),
    type: str(`${typeDescription}（仅 kind=memory，其余给 ""）`),
    content: str(),
    title: str('仅 kind=todo，其余给 ""'),
    due_date: nullable(str('YYYY-MM-DD，仅 kind=todo')),
    entity_name: str('仅 kind=entity_fact'),
    entity_type: str('person|pet|object|place|event|org|other，仅 kind=entity_fact'),
    fact_key: str('仅 kind=entity_fact'),
    fact_value: str('仅 kind=entity_fact'),
    entity_names: arr(str('这条提到的人 / 物名字，没有给 []')),
    dimensions: arr(str('health|career|family|finance|growth|social|hobby|self_realization')),
    life_event: LIFE_EVENT,
    event_time: EVENT_TIME,
    tags: arr(str('没有给 []')),
    confidence: num('0.0-1.0'),
    importance: str('core|high|normal|low'),
    slot_id: nullable(str()),
    reminder_date: nullable(str('YYYY-MM-DD')),
    intent: str('statement|correction|open_loop（仅 kind=memory，其余给 ""）'),
    corrects_hint: str('仅 intent=correction，其余给 ""'),
    ...extra,
  };
  return obj(properties, Object.keys(properties).filter((k) => !ENTITY_ONLY.includes(k)));
}

const EXTRACT_TYPES = 'important_info|personal_trait|key_event|date_reminder';
const REVIEW_TYPES = 'important_info|personal_trait|key_event|decision|failure_learning|milestone|relationship_event';

export const MEMORY_EXTRACT_STRICT = obj({
  should_extract: bool(),
  extractions: arr(extractItem(EXTRACT_TYPES)),
});

/**
 * 复盘：与单轮同一份条目，多一个 evidence_span。**不含 goal_signals / task_signals**（见文件头：带上就编译不过），
 * 提示里带了那两块的调用由 analyzeConversation 传 `structured: false`。
 */
export const MEMORY_REVIEW_STRICT = obj({
  should_extract: bool(),
  extractions: arr(extractItem(REVIEW_TYPES, { evidence_span: str('支撑这一条的原话，照抄') })),
});

/**
 * 整理器 v2（memory/organizer.mjs，`MEMORY_ORGANIZER=on`）多出的五个字段（10-27 加 origin）：全部必填、不可空（record_hint 不是记录时
 * 两个子字段给 ""），所以 union / optional 计数一个都不涨。单轮与复盘同一组；evidence_span 从「复盘才有」变成两边都有。
 */
const ORGANIZER_FIELDS = Object.freeze({
  evidence_span: str('支撑这一条的用户原话，照抄不改一字'),
  layer: str('identity|semantic|episodic|state|ephemeral'),
  durability: str('permanent|year|month|week'),
  record_hint: obj({ kind: str('记录类型；这条不是记录给 ""'), title: str('记录标题；这条不是记录给 ""') }),
  // 10-27（记忆即服务 §3.8）：用户自己说的（user）还是用户采纳的助手方案（adopted）——必填字符串，计数不涨
  origin: str('user|adopted'),
});
/** v2 的 intent 多一个 forget（B5，用户要你忘掉某件事）：同名覆盖，键数与 union / optional 计数都不变。 */
const ORGANIZER_INTENT = Object.freeze({
  intent: str('statement|correction|open_loop|forget（仅 kind=memory，其余给 ""）'),
  corrects_hint: str('仅 intent=correction / forget：被推翻的旧说法 / 要忘掉的那件事；其余给 ""'),
});
export const MEMORY_EXTRACT_STRICT_V2 = obj({
  should_extract: bool(),
  extractions: arr(extractItem(EXTRACT_TYPES, { ...ORGANIZER_FIELDS, ...ORGANIZER_INTENT })),
});
export const MEMORY_REVIEW_STRICT_V2 = obj({
  should_extract: bool(),
  extractions: arr(extractItem(REVIEW_TYPES, { ...ORGANIZER_FIELDS, ...ORGANIZER_INTENT })),
});

/**
 * 抽取 v2（memory/organizer.mjs extractV2Enabled，`MEMORY_EXTRACT_V2=on`；MEMORY_LIFE_REDESIGN_2026-11 §4.1）多出的字段：
 * 性质、主语、地点三个必填字符串（不适用给 ""），event_time 换成八档精度 + label + end（end 是必填对象，没有终点两个子字段给 ""）。
 * event_time 本来就可空，换掉它不加 union；其余全部必填——union / optional 计数一个都不涨。与整理器 v2 正交，四种组合各一份。
 */
const EVENT_TIME_X2 = nullable(obj({
  value: str('YYYY-MM-DD | YYYY-MM | YYYY'),
  precision: str('day|month|season|term|quarter|year|decade|era'),
  approximate: bool(),
  label: str('原话里的时间说法；没有给 ""'),
  end: obj({ value: str('终点，写法同 value；只是一个时间点给 ""'), precision: str('同上；没有终点给 ""') }),
}));
const EXTRACT_X2_FIELDS = Object.freeze({
  nature: str('event|state|plan|view|product|sim（仅 kind=memory，其余给 ""）'),
  subject: str('主角不是用户本人时写那个人的名字；是用户自己的事给 ""'),
  // G9：主语是别人时你在不在场（世界总纲 §2.4.1：在场或是当事的一方算你的事，只是听说的挂在那个人的卡上）。必填字符串，计数不涨
  subject_role: str('主角不是用户本人时：用户在场或是当事的一方给 present，只是听说给 hearsay，判不准给 unsure；是用户自己的事给 ""'),
  place: str('发生在哪（地名原文）；没提给 ""'),
  // 去重 B2：照抄本轮原话（不能出自上下文的旧消息）；normalize 据此丢掉「其实是旧事」的条目。必填字符串，计数不涨
  evidence_span: str('支撑这一条的用户原话，照抄；只能出自本轮用户消息'),
  event_time: EVENT_TIME_X2,
});
export const MEMORY_EXTRACT_STRICT_X2 = obj({
  should_extract: bool(),
  extractions: arr(extractItem(EXTRACT_TYPES, EXTRACT_X2_FIELDS)),
});
export const MEMORY_REVIEW_STRICT_X2 = obj({
  should_extract: bool(),
  extractions: arr(extractItem(REVIEW_TYPES, { ...EXTRACT_X2_FIELDS, evidence_span: str('支撑这一条的原话，照抄') })),
});
export const MEMORY_EXTRACT_STRICT_V2_X2 = obj({
  should_extract: bool(),
  extractions: arr(extractItem(EXTRACT_TYPES, { ...ORGANIZER_FIELDS, ...ORGANIZER_INTENT, ...EXTRACT_X2_FIELDS })),
});
export const MEMORY_REVIEW_STRICT_V2_X2 = obj({
  should_extract: bool(),
  extractions: arr(extractItem(REVIEW_TYPES, { ...EXTRACT_X2_FIELDS, ...ORGANIZER_FIELDS, ...ORGANIZER_INTENT })),
});

/** 记忆检索重排（memory/rerank.mjs）：只有一串编号。 */
export const MEMORY_RERANK_STRICT = obj({ order: arr({ type: 'integer' }) });

/** 说一句就改（POST /v1/memory/command）：哪一行、哪一格、写成什么。每格必填，用不到的给空串。 */
export const MEMORY_COMMAND_STRICT = obj({
  kind: str('ops|create|ask|forget|unclear'),
  ops: arr(obj({ target: str('代号，如 m1；新加的写 new1；分不清是哪一行给 ""'), field: str('哪一格，照提示里的名字'), was: str('只有 text 用，其余给 ""'), value: str('照提示里那一格的写法') })),
  candidates: arr(str('代号；没有给 []')),
});
