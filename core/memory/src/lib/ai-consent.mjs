// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:consent — 旧树：只给 aiSharingDeclined(userId)，问 host.ports.consent.aiSharingDeclined（账号模块按 settings.ai_consent 判「明确拒绝过」）；宿主没给 consent 端口抛 MemoryPortMissing（合规闸不许静默放行）*/
/**
 * 旧树的语义不变：**只拦明确拒绝的（declined）**，没记录不拦；拒绝不论版本都算数（版本折算在账号模块那边）。
 * 引擎六处调用都是同步的 `if (aiSharingDeclined(userId))`，所以端口必须同步回 boolean——回了 Promise 就抛，
 * 不然 Promise 是真值，会把每个人都当成拒绝过（反过来按假值放行更糟），两样都不该静默发生。
 *
 * 宿主没绑抛 MemoryHostUnbound、没给 consent 端口抛 MemoryPortMissing（binding.mjs 的 port() 本来的样子，与别的端口适配器一致）：
 * 这是一道合规闸（App Store 5.1.1(i)），「不知道这个人拒没拒绝过」绝不能当成「没拒绝」——那样拒绝过的人的数据照样出站。
 * userId 为空时与旧树同样回 false（旧 record(null) 就是 null），不碰宿主。
 */
import { port } from '../_host/binding.mjs';

/** 这个人明确拒绝过：他的任何数据都不许出站到第三方 AI。 */
export function aiSharingDeclined(userId) {
  if (!userId) return false;
  const declined = port('consent').aiSharingDeclined(userId);
  if (declined && typeof declined.then === 'function') {
    throw new TypeError('host.ports.consent.aiSharingDeclined must answer synchronously with a boolean (the engine calls it without await)');
  }
  return Boolean(declined);
}
