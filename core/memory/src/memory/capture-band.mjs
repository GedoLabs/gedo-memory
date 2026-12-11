// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 候选分级的**纯判据**（自 inbox.service 抽出，信任面 V4）。
 *
 * 为什么单开一个叶子模块：这几个判定本身零依赖——只看一个 `{confidence,
 * confidence_explicit}`——但它们原来住在 `inbox.service.mjs` 里，而那个模块拉着
 * billing、conversation.service、record.service 一整条链。于是 MCP server 为了
 * 判一次「这条候选进哪档」，得把计费也拽进自己的模块图。
 *
 * 抽出来不是为了整洁，是为了**保住单一真源**：另一个可行解是在 MCP 侧照抄一遍
 * 判据，那正是这几行注释一直在警告的东西——两处判据迟早会分叉，然后出现
 * 「标着建议采纳、但一键全收不认」的错位。
 *
 * `inbox.service.mjs` 原样 re-export 这几个名字，既有 import 一个不用改。
 */

/** 自动收下 / 建议采纳的置信下限。两处判定共用同一个常量，改这里两边一起动。 */
export const AUTO_ACCEPT_MIN_CONFIDENCE = 0.8;
/** 单来源自动收下上限（防一次大导入吞几百条）。 */
export const AUTO_ACCEPT_MAX_PER_SOURCE = 50;
/** 放宽后的硬顶：再大的包也不许一次自动收下超过这个数。 */
export const AUTO_ACCEPT_ABS_MAX = 500;

/**
 * 这个来源允许自动收下多少条。
 *
 * 缺省仍是 50。放宽只给**自家记忆包里的会话**（`platform:'gedo'` 的聊天来源）：
 * 那是用户自己几年的对话，一包几百条会话时 50 这个数会让漏斗当场堵死 —— 用户
 * 搬一次家要在收件箱里点上几百次。按包内会话数给：`⌈50 × 会话数 / 10⌉`，硬顶 500。
 *
 * **每条的闸一个不动**：置信显式 + ≥0.8 + 用户的开关 + 未暂停 + 配额。放宽的是
 * 「一次最多收下几条」这个防爆闸，不是「什么样的条目配自动收下」那道判断。
 * 别家平台的导出不在此列 —— 那些是别人系统抽出来的结论，我们对它的成色没有把握。
 */
export function autoAcceptCapFor(source) {
  const isGedoChat = source?.platform === 'gedo'
    && (source?.type === 'chat_export' || source?.type === 'chat');
  if (!isGedoChat) return AUTO_ACCEPT_MAX_PER_SOURCE;
  const convs = Number(source?.origin?.conv_count) || 0;
  if (convs <= 0) return AUTO_ACCEPT_MAX_PER_SOURCE;
  const scaled = Math.ceil((AUTO_ACCEPT_MAX_PER_SOURCE * convs) / 10);
  return Math.min(AUTO_ACCEPT_ABS_MAX, Math.max(AUTO_ACCEPT_MAX_PER_SOURCE, scaled));
}

/**
 * 待确认分级（T2，08-30）——把已经算好但没用起来的置信分变成可批处理的分组。
 *
 * 线上字段名是 `confidence_band` 而非 `band`：codrive 的 DelegationGrant 已经占了
 * `band`（auto/draft/confirm，授权档位），同名不同义会坑后来人。
 *
 *   'suggested' 建议采纳 — 显式置信 ≥ 0.8，可一键全收
 *   'review'    需确认   — 其余，逐条看
 *
 * **判据与 autoAcceptGate 严格一致**（同两个条件、同一常量），否则会出现
 * 「标着建议采纳、但自动收下不认」的错位。`confidence_explicit === false`
 * 意味着模型漏填 confidence、由管线兜底成 0.8——那个 0.8 不代表模型的判断，
 * 不得进建议档（与 autoAcceptGate 的 confidence_missing 同源）。
 *
 * 历史候选（T2 之前入库）没有 confidence_explicit 字段：一律按 'review' 处理
 * ——宁可多让用户看一眼，不可把兜底值当模型判断。
 */
export const CAPTURE_BANDS = ['suggested', 'review'];

/**
 * 从别人写的内容里提出来的候选（`source_trust: 'external'`：转发的邮件、采集的网页、同步来的东西）
 * 一律 'review'，置信再高也不进建议档。
 * 那里的高置信只说明「信里确实这么写」，不说明「这是真的」——而建议档是给一键全收用的。
 *
 * @param {{confidence?:number, confidence_explicit?:boolean, source_trust?:string|null}} capture
 */
export function bandOf(capture) {
  if (capture?.source_trust === 'external') return 'review';
  if (capture?.confidence_explicit !== true) return 'review';
  const c = Number(capture?.confidence);
  return Number.isFinite(c) && c >= AUTO_ACCEPT_MIN_CONFIDENCE ? 'suggested' : 'review';
}

/**
 * 导入自动收下的开关判定（**红线函数**）。
 *
 * 归集方案把「auto-accept 永不默认开」写了三处（§0.5 硬门槛 / §4.2 / §6 风险表），
 * 而代码里长期是 `!== false`（默认开）——正是产品层审计标的「8 处确认承诺被违约」。
 * 抽成纯函数是为了让这条红线**可断言**：它此前之所以能静默违约几个月，正因为
 * 没有任何测试守着那个默认值。改这里必须同步改 test/capture-banding.test.mjs。
 *
 * 语义：只有用户**显式**置 true 才开。undefined / null / false 一律关。
 */
export function resolveAutoAcceptEnabled(userSettings) {
  return userSettings?.memory_settings?.auto_accept_imports === true;
}

/**
 * 自动收下三道闸（纯判定，导入管线调用）。任一不过即留在收件箱转人工：
 *   disabled          — 用户设置关闭（**默认关**，08-30 修：默认开曾是现网违约）
 *   memory_paused     — 暂停记忆期间冻结落库（候选生成豁免、落库不豁免）
 *   confidence_missing— 模型漏 confidence 字段（0.8 缺省值不得参与判定）
 *   low_confidence    — 显式置信 < 0.8
 *   per_source_cap    — 单来源自动收下超上限（防大导入一次吞几百条）
 *   quota_exceeded    — memory 配额闸（ENTITLEMENT_MODE=warn 只记不拦）
 */
export function autoAcceptGate({
  enabled, paused, confExplicit, confidence, acceptedCount, quotaGate, warnMode,
  // 本来源的上限（Q13）。不传＝缺省 50，既有调用点行为不变。
  cap = AUTO_ACCEPT_MAX_PER_SOURCE,
}) {
  if (!enabled) return { ok: false, reason: 'disabled' };
  if (paused) return { ok: false, reason: 'memory_paused' };
  if (!confExplicit) return { ok: false, reason: 'confidence_missing' };
  if (!(confidence >= AUTO_ACCEPT_MIN_CONFIDENCE)) return { ok: false, reason: 'low_confidence' };
  if (acceptedCount >= cap) return { ok: false, reason: 'per_source_cap' };
  if (quotaGate && !warnMode) return { ok: false, reason: 'quota_exceeded' };
  return { ok: true };
}

export default {
  AUTO_ACCEPT_MIN_CONFIDENCE, AUTO_ACCEPT_MAX_PER_SOURCE, AUTO_ACCEPT_ABS_MAX, CAPTURE_BANDS,
  bandOf, resolveAutoAcceptEnabled, autoAcceptGate, autoAcceptCapFor,
};
