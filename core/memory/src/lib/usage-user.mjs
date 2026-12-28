// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel（有状态，host.kernel.llm）— 旧树：withUsageUser(userId, fn)——fn 里发出的模型调用在路由出口的账上记在 userId 名下（内核 llm.withUsageAttribution，12-13 统计计划第 4 步）；meterEmbedding(entry)——嵌入一次请求记一行成本（内核 llm.meterEmbedding，12-18）。调用时才找宿主；没绑宿主、内核没给这个方法时 withUsageUser 直接跑 fn、meterEmbedding 不记。*/
/**
 * **只管记账**：不改出站同意闸、不换自带钥匙（那是 request-user 的 runAsUser 的事——夜间批任务按名单筛人，不以那个人的身份调模型）。
 * 换装后的旧进程里这个文件经反向映射落到旧树同路径那一份（直接用内核的 llm/ledger.mjs），两边同签名同行为。
 */
import { isBound, kernel } from '../_host/binding.mjs';

export function withUsageUser(userId, fn) {
  const w = userId && isBound() ? kernel()?.llm?.withUsageAttribution : null;
  return typeof w === 'function' ? w({ userId }, fn) : fn();
}

/** 嵌入的成本行（只记成本、不记点）；记账出错绝不连累嵌入 */
export function meterEmbedding(entry) {
  const m = isBound() ? kernel()?.llm?.meterEmbedding : null;
  if (typeof m !== 'function') return false;
  try { return !!m(entry); } catch { return false; }
}
