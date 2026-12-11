// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆的「信任面」派生。
 *
 * 一条记忆落库时要回答两个**不同**的问题，别把它们揉成一个字段：
 *
 *   provenance.kind —— **谁说的**：用户亲口说的 / 模型从原文提取的 / 模型推断的。
 *                      字段早就在 schema 与 .gmp v0.2 里（types.mjs PROVENANCE_KINDS），
 *                      只是一直没人写。R1 的「来源信任」轴用它。
 *   authority       —— **怎么进来的**：我手动记的 / 我确认过的 / 自动收下的 /
 *                      未确认的 / 外部导入的。记忆卡上那个徽标看的是它。
 *
 * 两者会同时成立且不冗余：「模型从对话里提取的，我确认过」正是用户最想知道的那句话
 * （provenance=extracted × authority=user_confirmed）。
 *
 * **只有这里能定这两个值**。写入方给的是 `origin`（我从哪条路来的），不是结论——
 * 让调用方自填 authority 等于把「这条可信吗」交给最没资格回答的人：MCP 工具、
 * 导入管线、外部 Agent 都会给自己打满分。路由层也因此不接受客户端传来的 authority。
 */

/**
 * 用户可见的权威档（记忆卡徽标）。术语 附录 A。
 * `ai_adopted`（10-27，记忆即服务 §3.8）：话是 AI 提的、你当场点了头——比自动记下你自己的话弱、比未确认强。
 */
export const AUTHORITIES = ['user_authored', 'user_confirmed', 'auto_saved', 'ai_adopted', 'provisional', 'external', 'ai_stated'];

/**
 * 写入路径 → 信任结论。键是**路径**不是结论，加一条新入口时必须在这张表里
 * 显式登记——漏登记会落到 UNKNOWN_ORIGIN（auto_saved + extracted），那是
 * 「说不清」的保守值，不是静默通过。
 */
export const TRUST_BY_ORIGIN = Object.freeze({
  // 用户亲手写的：手动记一笔、首见引导问卷（「初见」，2026-09-30 退役；存量记忆仍带这个来源）、聚合卡上的 quick_log
  manual:        { authority: 'user_authored',  provenance: 'user_stated' },
  onboarding:    { authority: 'user_authored',  provenance: 'user_stated' },
  quick_log:     { authority: 'user_authored',  provenance: 'user_stated' },

  // 过了待确认队列、用户点过「收下」
  inbox_confirm: { authority: 'user_confirmed', provenance: 'extracted' },
  // 分身访客互动：主人在访客收件箱 approve 之后才落库，与上面同级
  visitor_approve: { authority: 'user_confirmed', provenance: 'extracted' },

  // 没经过用户，但可撤销（对话高重要度直落、模型主动调 capture_memory）
  chat_auto:     { authority: 'auto_saved',     provenance: 'extracted' },
  chat_tool:     { authority: 'auto_saved',     provenance: 'extracted' },
  // 导入自动收下（opt-in 开关打开时）
  import_auto:   { authority: 'auto_saved',     provenance: 'extracted' },
  // 会话级复盘直落：与 chat_auto 同级 ——
  // 没经过用户，但留了 status:'saved' 的撤销凭据，且比单轮多三道闸
  //（置信显式 + ≥ 阈值 + 用户的「自动收下」开关）。
  review_auto:   { authority: 'auto_saved',     provenance: 'extracted' },
  // 巩固/整理派生出来的结论：不是用户说的，也不是原文里的
  consolidation: { authority: 'auto_saved',     provenance: 'inferred' },

  // 你采纳的 AI 方案（记忆即服务 §3.8）：AI 排的行程、改的期、提的规矩，你说「就这样」——直落可撤，与 chat_auto 同形；
  // 原话是 AI 的，所以 provenance 是 inferred（不是 user_stated）
  chat_ai_adopted:   { authority: 'ai_adopted', provenance: 'inferred' },
  review_ai_adopted: { authority: 'ai_adopted', provenance: 'inferred' },
  // 接入的 agent 自己的结论 / 计划 / 工作笔记（「助手内容抽取」的 all 档，记忆即服务 §3.8，Q10）：只定义、还没有写入方。
  // 规矩先定死：永不出外部 AI 的门（memory-reads）、不进画像与巩固、只给写它的那条连接读回——它是 agent 的工作状态，不是你的事
  session_ai_stated: { authority: 'ai_stated', provenance: 'inferred' },

  // R1 第二路：已入库但未经确认，检索可见、注入带标注
  provisional:   { authority: 'provisional',    provenance: 'extracted' },
  // 分级存储（记忆模块优化方案 2026-10 §4.3）：对话抽取里 normal 档与低分件不再丢或进待确认，
  // 以 provisional 态落库——活跃层可注入（带「未经确认」标注），冷藏层只在明确查询时拿出来。
  // 与 `provisional` 同级，分开登记是为了打点与变更流水能分清「导入的未确认」和「对话的未确认」。
  chat_provisional: { authority: 'provisional', provenance: 'extracted' },

  // 系统外来的：外部 AI 经 MCP 写入、.gmp 导入、别家记忆清单直通道
  mcp:           { authority: 'external',       provenance: 'extracted' },
  gmp_import:    { authority: 'external',       provenance: 'extracted' },
  memories_list: { authority: 'external',       provenance: 'extracted' },
  legacy_import: { authority: 'external',       provenance: 'extracted' },
});

/** 登记表里没有的路径落这里：保守但可查（打点会告诉我们漏了谁）。 */
export const UNKNOWN_ORIGIN = Object.freeze({ authority: 'auto_saved', provenance: 'extracted' });

/**
 * @param {string} origin 写入路径（TRUST_BY_ORIGIN 的键）
 * @returns {{ authority: string, provenance: string, known: boolean }}
 */
export function deriveTrust(origin) {
  const hit = TRUST_BY_ORIGIN[origin];
  if (hit) return { ...hit, known: true };
  return { ...UNKNOWN_ORIGIN, known: false };
}

/** 非法/缺失的 authority 一律落 auto_saved —— 与 source 白名单同一条钳制纪律。 */
export function normalizeAuthority(v) {
  return AUTHORITIES.includes(v) ? v : 'auto_saved';
}

export default { AUTHORITIES, TRUST_BY_ORIGIN, UNKNOWN_ORIGIN, deriveTrust, normalizeAuthority };
