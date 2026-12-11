// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 新写（第 1 轮内核搬入）：出站前的同意闸——实现在 platform/ai-consent.mjs（它本身进内核，方案 §2.2 ②），这里只是调用时惰性取用
/**
 * 「替一个**拒绝过**第三方 AI 共享的用户发的调用，直接抛 AiConsentRequiredError」（App Store 5.1.1(i) / 5.1.2(i)）。
 * router 的每个出站入口与 image.provider 的每次请求都先过这里，放在降级链之前——放进 provider 里的话，
 * 主端点抛了会被当成故障、转头把同一份数据发给备用端点（拦截变成了换一家发）。
 *
 * 为什么不直接 `import { assertAiSharingAllowed } from '../platform/ai-consent.mjs'`：
 * ai-consent 在 **import 期**就连 store 引擎（读 settings 行），而 llm 子模块要能在假宿主上被单独装起来
 * （AGENTS.md 规矩 3：import 时不连库）。所以这里在**第一次出站**时才取它，import 期零副作用；取不到（store 引擎没就位）
 * 就让这次出站失败——宁可发不出去，也不能在没过同意闸的情况下把数据发出去。
 * 测试与没有 store 的宿主用 `setOutboundGuard(fn)` 换掉（fn(userId) 抛即拦；传 null 换回缺省）。
 */
import { currentUserId } from '../identity/request-user.mjs';

let impl = null;
let loading = null;

export function setOutboundGuard(fn) {
  impl = typeof fn === 'function' ? fn : null;
  loading = null;
}

async function resolveImpl() {
  if (impl) return impl;
  if (!loading) {
    loading = import('../platform/ai-consent.mjs')
      .then((m) => { impl ??= (userId) => m.assertAiSharingAllowed(userId); return impl; })
      .catch((err) => { loading = null; throw err; });
  }
  return loading;
}

/** 每个出站入口的第一行。谁在发由请求级上下文给（identity/request-user）；批任务在选人时已经把拒绝的人滤掉了。 */
export async function guardOutbound(userId = currentUserId()) {
  const fn = await resolveImpl();
  fn(userId);
}

export default { guardOutbound, setOutboundGuard };
