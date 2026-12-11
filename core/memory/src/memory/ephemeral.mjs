// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 临时产物不进记忆。
 *
 * ## 它挡的是什么
 *
 * 抽取器（extract.service.analyzeMessage）除了这一轮的用户消息，还会把最近 5 条
 * 对话上下文按 `role: content` 拼进 prompt。上下文里混着**助手自己生成的东西**：
 * 一份代写的简历、一次目标拆解出来的里程碑清单、一张 GenUI 卡片的 JSON、
 * 一段被模型复述出来的技能说明书。这些是**产物**，不是用户说过的话——
 *
 *   「帮我写份简历」→ 助手编出「张三，10 年产品经验，曾任 X 公司 CTO」
 *   → 下一轮抽取器在上下文里看见它 → 一条**用户从没说过的履历**进了待确认队列。
 *
 * 用户点一下"收下"，编的就成了画像事实。这条链路上没有任何一环是错的：模型在
 * 认真写简历，抽取器在认真读上下文——**错的是没有人规定产物不是证据**。
 *
 * ## 判据的方向性（与「判不出读写的一律当写」同源）
 *
 * 两种误判的代价不对称：
 *   - 误当成临时产物 → 少抽一条记忆。用户还能「手动记一条」，损失可恢复。
 *   - 误当成用户事实 → 编造的事实进画像。用户无从分辨，损失不可恢复。
 * 所以**拿不准就排除**。这也是本模块只在**抽取侧**过滤、不动回复上下文的原因：
 * 模型该看见的照常看见（不然「把里面的 CTO 改成 VP」就接不上），只是那些内容
 * 不再有资格变成关于用户的事实。
 *
 * ## 两道闸
 *
 *   ① 抽取侧：`stripEphemeralContext()` 在拼 prompt 前摘掉临时产物消息。
 *   ② 写入侧：`assertNotEphemeral()` 在 `captureMemory()`（记忆双写唯一入口）
 *      拦住带 ephemeral 标记的写入——防的是绕过 ① 的新调用点。
 *
 * **用户自己的消息永远不过滤**。用户说的话是证据，哪怕他在念一段草稿。
 */

/**
 * 临时产物的成因。写死成枚举而不是自由文本：标记要能在探针与测试里断言，
 * 也要能在待确认队列里向用户解释「这条为什么没被记下来」。
 */
export const EPHEMERAL_REASONS = Object.freeze([
  /** 技能交付物正文（周报 / 简历 / 评估报告 / 体检解读…）：生成稿，不是自述 */
  'deliverable',
  /** 目标拆解产出的里程碑与任务清单：是计划，不是已经发生的事 */
  'plan_breakdown',
  /** GenUI 卡片围栏中间态：结构化载荷，不是叙述 */
  'card_state',
  /** 技能说明书正文被复述进正文（L2 回显） */
  'skill_doc',
  /** 出题 / 批改中间态（学习层 K1 复习记录用，见 §7.4.3） */
  'quiz',
  /** 其它由生产方显式标注的草稿 */
  'draft',
  /** Gedo 分身世界里的东西（推演、手记、对话卡里的链接注入）：虚构的，不是你的事（方案 §17.2 第 6 面） */
  'parallel_world',
]);

const REASON_SET = new Set(EPHEMERAL_REASONS);

/** 卡片围栏。与 conversation.service._neutralizeCardFences 同一正则，故意各留一份避免循环 import。 */
const CARD_FENCE_RE = /```+\s*gedo:card:v1/i;
/** 中和后的围栏残留：正文里出现它，说明这段文本本来就是卡片载荷。 */
const NEUTRALIZED_FENCE = '⟦card-fence⟧';
/** 技能说明书定界（runtime.renderSkillDoc 的可信与不可信两套开头）。 */
const SKILL_DOC_RE = /---\s*skill start\s*---|⟦skill:untrusted⟧/i;

/**
 * 产出临时产物的工具。命中即认为**这一轮的助手正文就是那份产物**——
 * 交付物正文与拆解清单都写在正文里（工具本身只挂动作条 / 只写库，不重复内容）。
 * @type {Readonly<Record<string, string>>}
 */
export const EPHEMERAL_TOOLS = Object.freeze({
  skill_deliverable: 'deliverable',
  plan_goal: 'plan_breakdown',
  // Twin 用你的口吻写的草稿：草稿不是你说过的话，里面的事不能被抽成你的记忆
  draft_as_me: 'draft',
});

/**
 * 归一化一个成因，非法值一律回落 'draft'（而不是抛错或静默丢标记）：
 * 标错原因只是解释不精确，丢掉标记才是漏过一条编造事实。
 * @param {unknown} reason
 * @returns {string}
 */
export function normalizeReason(reason) {
  const r = typeof reason === 'string' ? reason : '';
  return REASON_SET.has(r) ? r : 'draft';
}

/**
 * 给消息 metadata 打上临时产物标记。返回**新对象**，不改入参。
 * @param {object|undefined|null} metadata
 * @param {string} reason  EPHEMERAL_REASONS 之一
 * @returns {object} 带 ephemeral 字段的 metadata
 */
export function markEphemeral(metadata, reason) {
  return { ...(metadata || {}), ephemeral: normalizeReason(reason) };
}

/**
 * 从这一轮的工具调用与正文里判定成因。生产方（orchestrator 落库处）用它算标记，
 * 判定器（ephemeralReasonOf）用它兜底历史消息。
 *
 * 顺序即优先级：工具是确定信号，正文形状是启发式。
 *
 * @param {{ turnTools?: Array<{name?: string, result?: any}>, text?: string }} p
 * @returns {string|null} 成因；不是临时产物则 null
 */
export function detectEphemeralReason({ turnTools = [], text = '' } = {}) {
  for (const t of Array.isArray(turnTools) ? turnTools : []) {
    const reason = EPHEMERAL_TOOLS[t?.name];
    // result 缺省视为成功：工具卡已经发给用户了，正文就是产物；
    // 只有明确 success === false 才不算（那一轮什么都没产出）。
    if (reason && t?.result?.success !== false) return reason;
  }
  const s = typeof text === 'string' ? text : '';
  if (!s) return null;
  if (CARD_FENCE_RE.test(s) || s.includes(NEUTRALIZED_FENCE)) return 'card_state';
  if (SKILL_DOC_RE.test(s)) return 'skill_doc';
  return null;
}

/**
 * 一条已落库消息是不是临时产物。
 *
 * 先读显式标记（落库时算好的，权威），再退回形状识别——后者兜的是**标记上线前
 * 的存量消息**：老会话里那些卡片正文与交付物今天仍在上下文窗口里，没有形状识别
 * 它们就是漏网的。
 *
 * @param {{role?: string, content?: string, metadata?: object}} msg
 * @returns {string|null}
 */
export function ephemeralReasonOf(msg) {
  if (!msg || typeof msg !== 'object') return null;
  // 用户消息永不算临时产物：用户说的话是证据（哪怕他在念一段草稿）。
  if (msg.role === 'user') return null;
  const marked = msg.metadata?.ephemeral;
  if (marked === true) return 'draft';
  if (typeof marked === 'string' && marked) return normalizeReason(marked);
  return detectEphemeralReason({ text: msg.content });
}

/** @param {object} msg */
export function isEphemeralMessage(msg) {
  return ephemeralReasonOf(msg) !== null;
}

/**
 * 抽取侧过滤：摘掉临时产物消息，其余原样保留（顺序不变）。
 *
 * 只给 `analyzeMessage` 的上下文用。**不要**拿它过滤回复上下文——
 * 模型看不见自己上一轮写的稿子，对话就接不上了。
 *
 * @param {Array<object>} messages
 * @returns {{ messages: Array<object>, dropped: Array<{index: number, reason: string}> }}
 */
export function stripEphemeralContext(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const kept = [];
  const dropped = [];
  list.forEach((m, index) => {
    const reason = ephemeralReasonOf(m);
    if (reason) dropped.push({ index, reason });
    else kept.push(m);
  });
  return { messages: kept, dropped };
}

/**
 * 写入侧硬闸（`captureMemory` 调用）。带 ephemeral 标记的写入一律抛，
 * 不做静默丢弃：静默丢弃会让调用方以为写成功了，下次仍照写。
 *
 * @param {{ephemeral?: unknown, contentStruct?: {ephemeral?: unknown}}} p
 * @throws {Error} 命中时抛，message 形如 `captureMemory: ephemeral content (deliverable) ...`
 */
export function assertNotEphemeral({ ephemeral, contentStruct } = {}) {
  const flag = ephemeral ?? contentStruct?.ephemeral;
  if (flag === undefined || flag === null || flag === false) return;
  const reason = flag === true ? 'draft' : normalizeReason(flag);
  throw new Error(
    `captureMemory: ephemeral content (${reason}) must not become memory —— `
    + '临时产物（草稿/拆解/出题/卡片中间态/技能正文）不进记忆，见 EVEROS_ANALYSIS §7.6 决策 8',
  );
}
