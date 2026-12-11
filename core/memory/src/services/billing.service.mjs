// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:metering — 旧树：createBillingService(store) 只给引擎真用到的四个方法——resolveUserTier → host.kernel.identity.tierOf；checkEntitlement → host.ports.quota.check（记忆条数那一项由引擎自己数 episode 交过去）；recordUsage → host.ports.metering.recordUsage；getMonthlyUsage → host.ports.quota.monthlyUsage。订阅、对账、赠送台账、首订优惠都归 account，这里没有*/
import { kernel, port, MemoryPortMissing } from '../_host/binding.mjs';
// 经工厂拿记忆存储（与旧树同一条 import）：绕过工厂直读文件轨，pg 切轨当天额度与检索就对不上。
// 静态 import 只装模块，不调 getMemoryStore()、不碰宿主；它的依赖链里没有本文件（无环）。
import { getMemoryStore } from '../memory/store/index.mjs';

/** 端口上的一个方法；host/ports.mjs 还没写进去的（本组提案）缺了就点名抛 MemoryPortMissing('<端口>.<方法>')。 */
function portMethod(name, method) {
  const p = port(name);
  if (typeof p[method] !== 'function') throw new MemoryPortMissing(`${name}.${method}`);
  return (...args) => p[method](...args);
}

/*
 * 记忆条数闸（kind 'memory' → memory_items）数的是引擎自己的 episode：account 层号低于记忆，不能回头调记忆（contract REGISTRATIONS），
 * 所以条数由这里数好交给 quota.check——与旧树 checkCustomRolesQuota(userId, count)「数由调用方给」同一个做法。
 * checkEntitlement 是同步的（几十个调用点），所以数也是同步数：getMemoryStore() 在调用的那一刻才取（它自己记住单例）。
 */

/** 已收下的记忆条数（含 ai_excluded 的，与旧树同口径；待审候选住在 pendingCaptures、不是 episode，天然不计）。 */
function countMemoryItems(userId) {
  return getMemoryStore().countEpisodes(userId, { includeExcluded: true });
}

/**
 * @param {object} [_store] 引擎传进来的 Store()（旧树据它读 billing_customers / 用量账本 / 目标）；这里一律经宿主，不用它
 */
export function createBillingService(_store) {
  /** 生效档位（旧树：max(付费订阅, 此刻生效的赠送)）：'free' | 'pro' | 'ultra'，由 account 登记进内核的 identity 给。 */
  function resolveUserTier(userId) {
    return kernel().identity.tierOf(userId);
  }

  /**
   * 超了返回旧树的 quotaError 形状 `{ error: 'quota_exceeded', resource, upgrade_tier, current_tier }`，没超返回 null。同步。
   * 引擎用到的 kind：memory · import_sources · mindmap_summary · smart（opts.feature）· profile_refresh（opts.feature）；
   * 判定（档位、本账期用量、智能点换算、自带密钥、OSS 不设限）全在 account，端口提案 quota.check(userId, kind, opts)。
   * kind 'memory' 多带一个 opts.count（记忆自己数的条数）；这一档不限条数（memoryItemsLimit 为 null，含 OSS）时不数也不问，与旧树同。
   */
  function checkEntitlement(userId, kind, opts = {}) {
    const check = portMethod('quota', 'check');
    if (kind === 'memory') {
      const ent = portMethod('quota', 'entitlementsForTier')(resolveUserTier(userId));
      if (ent?.memoryItemsLimit == null) return null;
      // ── 待审候选不计入────────────────────（旧 billing.service.mjs:732–747，原样）
      // 数的是 **episode**，而待审候选住在 `pendingCaptures`（store 集合），压根
      // 不是 episode —— 所以它们天然不计。这不是巧合，是**口径**：
      //
      //   · 待审 = 「还没进来」。它不可检索、不进注入、用户一眼没看过。把它计进
      //     上限，等于让一次导入（单会话源上限 800 条候选）把 free 档 2000 一次顶穿，
      //     而用户其实**一条都没收下** —— 他会以为自己用完了。
      //   · provisional = 「进来了但没过审」。它已经在库里、已经能被检索、注入时
      //     带「未经确认」标注 —— 它消耗的正是这道闸计量的东西，所以**照计**。
      //   · 收下才计，但**收下必须计**（§12 红线④：不能两头都不计）。
      //
      // `MEMORY_SOURCES_IMPORT.md` 曾自承这件事「尚未定义」。现在定义在这里，
      // 并由 `test/ported/capture-quota.test.mjs` 钉住 —— 哪天有人让待审也落 episode，
      // 这道口径会静默失效，而那正是最难被发现的一种。
      return check(userId, kind, { ...opts, count: countMemoryItems(userId) }) ?? null;
    }
    return check(userId, kind, opts) ?? null;
  }

  /**
   * 记一笔用量，参数与旧树相同（feature 名 + { credits, force, llmCalls, model, inputTokens, outputTokens, estimatedCostUsd, … }），
   * 返回旧树的形状：null（0 点且不 force，没落账）或 `{ event, warned, overLimit, firstFreeProfile, creditsDeducted }`。
   * 计点、首次深度画像免费、超额标记都在 account；端口方法 metering.recordUsage 的签名提案改成与旧树一致的 (userId, feature, opts)。
   */
  function recordUsage(userId, feature, opts = {}) {
    return port('metering').recordUsage(userId, feature, opts) ?? null;
  }

  /**
   * 本账期的额度计数：`{ smart, visitor, images, profileRefresh, importSources, mindmapSummary, billingPeriod }`
   *（只数最后一次运营重置之后的事件，口径在 account）。端口提案 quota.monthlyUsage(userId)。
   */
  function getMonthlyUsage(userId) {
    return portMethod('quota', 'monthlyUsage')(userId);
  }

  return Object.freeze({ resolveUserTier, checkEntitlement, recordUsage, getMonthlyUsage });
}
