// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 夜间分级维护（记忆模块优化方案 2026-10 §4.5，M5；开关 `MEMORY_TIER_SWEEP`，缺省关）。零 LLM。
 *
 * 分级存储写入时给每条碎片定了一次层（core / active / cold）和显著度；这里让分级**会动**：
 *
 *   ① 用则确认（拍板第 6 条）：一条按分级保留的未确认件（provisional，候选 inbox:false），被你自己的 AI 在回复里
 *      引用（`[M#]`）且没被纠正，累计 N 次（`MEMORY_PROMOTE_CITATIONS`，缺省 3；「又提了一次」seen_count 也算一次），
 *      就转正：status active、authority auto_saved、冷藏的回到活跃层；候选 provisional → saved（可撤销，走既有撤销）。
 *      有待确认的纠正 / 值冲突指着它的不转。
 *   ② 显著度重算：按公式（使用 / 引用次数、按 decay_class 衰减）重算，|Δ| ≥ 0.05 才写。
 *   ③ 层重判：active → core 按 tierOf；core → active 显著度跌破门槛；active → cold 只在「不是你说的 / 你确认的 /
 *      人生节点」且显著度低于冷层门槛且 180 天没被用过。cold 只靠 ① 或你在记忆页点「转正」回来。
 *      **只动带 tier 字段的行**——旧行交给 scripts/backfill-episode-tiers.mjs，夜里不批量改历史。
 *   ④ 互链对账：带 `record:<id>` 的碎片，记录已经不在了 → 脱钩（标「记录已删」）。
 *   冷藏层老化（365 天没人用）的「归档」提议在 organize.service（同一开关），这里不建候选。
 *
 * 夜间整理器不直改用户内容：这里只改分级（tier / salience，可重算）和 ① 的转正（拍板允许的唯一例外，可撤销）。
 * 每人每晚最多写 200 条（setEpisodeFlag 每次整文件重写，批量太大会拖住夜间任务）。
 */

import { getMemoryStore } from './store/index.mjs';
import { Store } from '../lib/store.mjs';
import { salienceOf, tierOf, tierThresholds } from './tiering.mjs';
import { recordIdOfEpisode, recordTag, unlinkEpisodeFromRecord } from './record-link.mjs';
import { isMemoryPaused } from './context-builder.mjs';
import * as Metrics from '../lib/metrics.mjs';

const envOn = (v) => ['on', '1', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());
const envInt = (env, key, dflt, min) => {
  const n = Math.floor(Number(env?.[key]));
  return Number.isFinite(n) && n >= min ? n : dflt;
};

/** `MEMORY_TIER_SWEEP=on`：引用计数、夜间维护、organize 池扩到未确认 / 冷层老化提议；缺省关。 */
export function tierSweepEnabled(env = process.env) {
  return envOn(env?.MEMORY_TIER_SWEEP);
}

/** 用则确认的门槛（拍板第 6 条：3 次，含冷藏层）。 */
export function promoteCitations(env = process.env) {
  return envInt(env, 'MEMORY_PROMOTE_CITATIONS', 3, 1);
}

/** 冷藏层多久没人用就提「归档」（organize.service 读它）。 */
export function coldArchiveDays(env = process.env) {
  return envInt(env, 'MEMORY_COLD_ARCHIVE_DAYS', 365, 1);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEMOTE_IDLE_DAYS = 180;
const SALIENCE_EPS = 0.05;
const MAX_WRITES = 200;
const MAX_RECORD_CHECKS = 50;
const TIER_RANK = Object.freeze({ cold: 0, active: 1, core: 2 });

/** 回复正文里的 `[M#]` → 本轮注入的哪几条碎片（memoryUsed.items 的 ref 与 id）。去重；编出来的号（对不上的）丢掉。 */
export function citedEpisodeIds(text, items = []) {
  const byRef = new Map((Array.isArray(items) ? items : []).filter((i) => i?.ref && i?.id).map((i) => [String(i.ref), i.id]));
  const out = new Set();
  for (const m of String(text || '').matchAll(/\[M(\d{1,3})\]/g)) {
    const id = byRef.get(`M${Number(m[1])}`);
    if (id) out.add(id);
  }
  return [...out];
}

export function idleDays(ep, now = new Date()) {
  const t = Date.parse(ep?.last_cited_at || ep?.last_accessed_at || ep?.created_at || '');
  return Number.isFinite(t) ? (now.getTime() - t) / DAY_MS : 0;
}

const isUserOwned = (ep) => ep?.authority === 'user_authored' || ep?.authority === 'user_confirmed';
const isLifeEvent = (ep) => !!ep?.life_event || ep?.type === 'milestone';

/**
 * 一个人今晚的分级维护。
 * @returns {Promise<{ skipped?: string, promoted?: number, tier_changed?: number, salience_updated?: number, unlinked?: number, writes?: number }>}
 */
export async function runTierMaintenanceForUser(userId, { now = new Date(), store = Store(), maxWrites = MAX_WRITES } = {}) {
  if (!tierSweepEnabled()) return { skipped: 'off' };
  if (isMemoryPaused(userId)) return { skipped: 'memory_paused' };
  const mem = getMemoryStore();
  const th = tierThresholds();
  const N = promoteCitations();
  const out = { promoted: 0, tier_changed: 0, salience_updated: 0, unlinked: 0, writes: 0 };

  // 读时投影已经挡掉被取代 / 到期的（listEpisodes 缺省）
  const episodes = mem.listEpisodes(userId, { limit: 100000, includeExcluded: true }) || [];
  // 分级保留的未确认件的把手：只有它们参加「用则确认」（.gmp 导入的 provisional 候选在收件箱里等人看，不自动转）
  const handles = new Map(
    store.listCaptures(userId, { status: 'provisional', limit: 100000, maxAgeDays: 36500 })
      .filter((c) => c.inbox === false && c.episode_id)
      .map((c) => [c.episode_id, c]),
  );
  // 有待确认的纠正 / 值冲突指着它：它的说法正在被质疑，不转正
  const contested = new Set(
    store.listCaptures(userId, { status: 'pending', limit: 100000 })
      .filter((c) => c.kind === 'memory' && Array.isArray(c.supersede_targets))
      .flatMap((c) => c.supersede_targets.map((t) => t?.id).filter(Boolean)),
  );

  for (const ep of episodes) {
    if (out.writes >= maxWrites) break;

    // ① 用则确认
    const handle = handles.get(ep.id);
    if (ep.status === 'provisional' && handle && !contested.has(ep.id)) {
      const uses = (Number(ep.cited_count) || 0) + (Number(handle.seen_count) || 0);
      if (uses >= N) {
        // 你采纳的 AI 方案（content_struct.origin adopted，§3.8）转正后仍记 ai_adopted：话是 AI 的，用得再多也不是你的原话
        const authority = ep.content_struct?.origin === 'adopted' ? 'ai_adopted' : 'auto_saved';
        const promoted = { ...ep, status: 'active', authority };
        const patch = {
          status: 'active', authority,
          ...(ep.tier === 'cold' ? { tier: 'active' } : {}),
          ...(ep.cold_at ? { cold_at: null } : {}), // 被反复用到的近况不再按期转冷
          salience: salienceOf(promoted, { now }),
        };
        mem.setEpisodeFlag(userId, ep.id, patch, { actor: 'system', op: 'use_confirm' });
        store.updateCapture(userId, handle.id, {
          status: 'saved', decided_at: now.toISOString(), ...(patch.tier ? { tier: patch.tier } : {}),
        });
        out.promoted += 1;
        out.writes += 1;
        try { Metrics.incr('memory_tier_use_confirm'); } catch { /* 计数不阻断 */ }
        continue;
      }
    }

    // ② ③ 显著度与层：只动带 tier 字段的行
    if (!ep.tier) continue;
    const s = salienceOf(ep, { now });
    const patch = {};
    if (typeof ep.salience !== 'number' || Math.abs(s - ep.salience) >= SALIENCE_EPS) patch.salience = s;
    let next = ep.tier;
    const protectedEp = isUserOwned(ep) || isLifeEvent(ep);
    if (ep.tier === 'active' && ep.status !== 'provisional') {
      if (tierOf({ ...ep, salience: s }, { thresholds: th, now }) === 'core') next = 'core';
      else if (!protectedEp && s < th.coldMax && idleDays(ep, now) >= DEMOTE_IDLE_DAYS) next = 'cold';
    } else if (ep.tier === 'core') {
      if (!protectedEp && s < th.coreMin) next = 'active';
    }
    if (next !== ep.tier) patch.tier = next;
    if (!Object.keys(patch).length) continue;
    const op = patch.tier ? (TIER_RANK[next] > TIER_RANK[ep.tier] ? 'tier_promote' : 'tier_demote') : undefined;
    mem.setEpisodeFlag(userId, ep.id, patch, { actor: 'system', ...(op ? { op } : {}) });
    out.writes += 1;
    if ('salience' in patch) out.salience_updated += 1;
    if (patch.tier) {
      out.tier_changed += 1;
      try { Metrics.incr(`memory_tier_change_${ep.tier}_to_${next}`); } catch { /* 计数不阻断 */ }
    }
  }

  // ④ 互链对账：记录不在了的脱钩
  let checks = 0;
  for (const ep of episodes) {
    if (checks >= MAX_RECORD_CHECKS || out.writes >= maxWrites) break;
    const rid = recordIdOfEpisode(ep);
    if (!rid || !(ep.tags || []).includes(recordTag(rid))) continue;
    checks += 1;
    let rec = null;
    try { rec = await store.getRecord(userId, rid); } catch { continue; } // 读不到（PG 抖动）不当「已删」
    if (rec) continue;
    if (unlinkEpisodeFromRecord(userId, ep.id, { id: rid, kind: ep.content_struct?.record?.kind || null }, { deleted: true })) {
      out.unlinked += 1;
      out.writes += 1;
    }
  }
  return out;
}

export default { tierSweepEnabled, promoteCitations, coldArchiveDays, citedEpisodeIds, idleDays, runTierMaintenanceForUser };
