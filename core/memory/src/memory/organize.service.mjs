// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 整理批次：Gedo 版的 Dreaming。
 *
 * 对标 Devin 的 Dreaming（合并重复、清掉过期），但守着 §11.1「闲时整理器永不直改用户数据」：
 * 夜里只**提议**，写成待确认收件箱里的一组候选；你收下了才动记忆，收下了也能撤。
 *
 * 两类提议（都是零成本档：纯本地计算，不调模型）：
 *   organize_merge    E6 近重复合并：近 90 天里两条说的是同一件事（isNearDuplicate 0.66）。
 *                     收下 → 留一条（权威高的、话说得全的、新的），另一条标「已被取代」，证据并过去。
 *   organize_archive  E7 沉睡低置信：置信 < 0.5、180 天没被想起过、不是你说的也不是你确认过的。
 *                     收下 → 标为已失效（invalid_at = 现在）：AI 不再提起，记忆页里仍看得到。
 * 矛盾不在这里：画像层的矛盾早就以 `profile_change` 逐项进收件箱，且不能整批收（拍板 Q3 原样成立）。
 *
 * 一组提议共用一个 run_id（同时写进 capture.turn_id，现成的 undo-batch 按 turnId 就能整批撤），
 * 每次收下 / 撤销都按 run_id 记进变更流水（O5）。
 *
 * 去重 B4：
 *   · 合并按组给，不按对：几条说的是同一件事 → 一张卡「这 3 条说的是同一件事 · 合成一条」（payload.drops；旧的 drop 照旧带第一条）；
 *   · 规范化后一字不差的副本，夜里直接合（不进待确认）：只合状态 / 观点类，或事件类里发生时间也相同的——
 *     三条「晨跑 5 公里」可能是三天的三次晨跑，字一样不等于是同一件事，那种照旧出成卡让你定。
 *     自动合的那一组照样记一条整理候选（status saved、payload.auto），收件箱里「夜里自动合了 N 组 · 撤销」整批可撤；
 *   · 上一批没处理完也照常出新的，但待确认里的整理提议总数不超过 30（旧的往后排、不叠加）；每晚最多 30 项。
 *
 * 节流：
 *   · 每人每晚最多一批、每批最多 10 项；上一批还有没处理完的，今晚不再出新的——不制造收件箱负担（B4 开着：30 项、总数不过 30）；
 *   · 活跃度分桶（lib/activity.mjs JOB_POLICY 'memory-organize'）：近 7 天活跃每晚，7–30 天只周一，更久不跑；
 *   · 暂停记忆的人一律跳过；
 *   · 你拒过或撤过的提议不再提（按 key 记，任何年龄）；只有放着没管、过期了的才可能再出现。
 */

import { randomUUID } from 'node:crypto';
import { Store } from '../lib/store.mjs';
import { isNearDuplicate, factValuesConflict } from '../lib/dedup.mjs';
import { isMemoryPaused } from './context-builder.mjs';
import { listEpisodes, setEpisodeFlag } from './memory-file.service.mjs';
import { recordChange } from './change-log.mjs';
import { isClosedOutside } from './closed-outside.mjs';
import { tierSweepEnabled, coldArchiveDays } from './tier-maintenance.mjs';
import { dedupMode } from './capture.mjs';
import * as Metrics from '../lib/metrics.mjs';

const routeCount = (kind, outcome) => { try { Metrics.incr(`memory_route_${kind}_${outcome}`); } catch { /* 计数不该让整理失败 */ } };

const store = Store();

export const ORGANIZE_KINDS = Object.freeze(['organize_merge', 'organize_archive']);
export const isOrganizeKind = (kind) => ORGANIZE_KINDS.includes(kind);

const DAY_MS = 24 * 60 * 60 * 1000;
const MERGE_WINDOW_DAYS = 90;
const MERGE_THRESHOLD = 0.66;
const MERGE_SCAN_MAX = 300;
const MAX_MERGES = 6;
const MAX_MERGES_V2 = 30;
/** 一组最多几条（再多就是一大类话题，不是「同一件事」）。 */
const MAX_GROUP = 6;
const ARCHIVE_IDLE_DAYS = 180;
const ARCHIVE_MAX_CONFIDENCE = 0.5;
export const MAX_BATCH_ITEMS = 10;
export const MAX_BATCH_ITEMS_V2 = 30;
/** B4：待确认里的整理提议总数上限——上一批没处理完照常出新的，但不叠过这个数。 */
export const MAX_PENDING_ORGANIZE = 30;
const PENDING_CAP = 500;
const PREVIEW_CHARS = 280;

/** 留哪一条：你说的 > 你确认的 > 自动收下 > 外部导入 > 未确认；同级取话说得全的，再同取新的。 */
const AUTHORITY_RANK = { user_authored: 5, user_confirmed: 4, auto_saved: 3, external: 2, provisional: 1 };
const rank = (ep) => AUTHORITY_RANK[ep.authority] ?? 3;
function keeperFirst(a, b) {
  if (rank(a) !== rank(b)) return rank(b) - rank(a);
  const la = String(a.content_raw || '').length;
  const lb = String(b.content_raw || '').length;
  if (la !== lb) return lb - la;
  return String(b.created_at || '').localeCompare(String(a.created_at || ''));
}

function earliestFirst(a, b) {
  if (rank(a) !== rank(b)) return rank(b) - rank(a);
  return String(a.created_at || '').localeCompare(String(b.created_at || ''));
}

const brief = (ep) => ({
  id: ep.id,
  content: String(ep.content_raw || '').slice(0, PREVIEW_CHARS),
  created_at: ep.created_at || null,
  authority: ep.authority || null,
});

const ageDays = (iso, now) => {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? (now.getTime() - t) / DAY_MS : 0;
};

/** E6：近重复对。只看 AI 可见、在用、不在待确认里的；同一条只进一对。 */
export function findMergeCandidates(episodes, { now = new Date() } = {}) {
  // 分级存储（§4.5，MEMORY_TIER_SWEEP）：按分级保留的未确认件也参加合并——它们才是近重复最多的地方
  const statuses = tierSweepEnabled() ? ['active', 'provisional'] : ['active'];
  const pool = episodes
    .filter((ep) => ep && ep.content_raw && statuses.includes(ep.status || 'active'))
    .filter((ep) => ageDays(ep.created_at, now) <= MERGE_WINDOW_DAYS)
    .slice(0, MERGE_SCAN_MAX);
  const used = new Set();
  const out = [];
  for (let i = 0; i < pool.length; i++) {
    if (used.has(pool[i].id)) continue;
    for (let j = i + 1; j < pool.length; j++) {
      if (used.has(pool[j].id)) continue;
      if (!isNearDuplicate(pool[i].content_raw, pool[j].content_raw, MERGE_THRESHOLD)) continue;
      const [keep, drop] = [pool[i], pool[j]].sort(keeperFirst);
      out.push({ keep, drop, key: `merge:${[keep.id, drop.id].sort().join('+')}` });
      used.add(pool[i].id);
      used.add(pool[j].id);
      break;
    }
  }
  return out;
}

/** 规范化后的正文：判「一字不差」用（大小写、全半角、空白与标点不算差别）。 */
const exactKey = (text) => String(text || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const EVENTISH_TYPES = new Set(['key_event', 'date_reminder', 'milestone', 'decision', 'failure_learning', 'relationship_event']);
const eventish = (ep) => (ep.nature ? ep.nature === 'event' || ep.nature === 'plan' : EVENTISH_TYPES.has(ep.type));

/**
 * 去重 B4：近重复成组。每组：keep（权威高、话说得全、新的）+ drops。
 *   · 一条进组要和组里**每一条**都近重复（isNearDuplicate 0.66，与原来成对的判据相同）——不串链：
 *     A≈B、B≈C 不等于 A≈C，「周末散步」和「周末散步、跑步、游泳、骑车」不该被一张卡合掉；
 *   · 值不同的不进组（factValuesConflict：数字、日期、被替换的实词、否定）——「体重 78」和「体重 71」是一次改口，
 *     归「对不上的」，不是重复；
 *   exact：组里每条规范化后一字不差；
 *   autoOk：exact 且（都是状态 / 观点类，或都有发生时间且相同）——夜里直接合的那种。
 * windowDays / scanMax：夜里只看近 90 天、最多 300 条；存量报告（scripts/dedup-backfill-report.mjs --all）放开。
 */
export function findMergeGroups(episodes, { now = new Date(), windowDays = MERGE_WINDOW_DAYS, scanMax = MERGE_SCAN_MAX } = {}) {
  const statuses = tierSweepEnabled() ? ['active', 'provisional'] : ['active'];
  const pool = episodes
    .filter((ep) => ep && ep.content_raw && statuses.includes(ep.status || 'active'))
    .filter((ep) => ageDays(ep.created_at, now) <= windowDays)
    .slice(0, scanMax);
  const same = (a, b) => isNearDuplicate(a.content_raw, b.content_raw, MERGE_THRESHOLD) && !factValuesConflict(a.content_raw, b.content_raw);
  const clusters = [];
  for (const ep of pool) {
    const home = clusters.find((c) => c.length < MAX_GROUP && c.every((m) => same(m, ep)));
    if (home) home.push(ep); else clusters.push([ep]);
  }
  const out = [];
  for (const members of clusters) {
    if (members.length < 2) continue;
    const exact = members.every((ep) => exactKey(ep.content_raw) === exactKey(members[0].content_raw));
    // 一字不差的副本留最早的那条（权威仍然优先）：字都一样，比长短只会挑中多一个感叹号、多一个空格的那份
    const sorted = [...members].sort(exact ? earliestFirst : keeperFirst);
    const [keep, ...drops] = sorted;
    const times = sorted.map((ep) => (typeof ep.event_time?.value === 'string' ? ep.event_time.value : null));
    const sameTime = times.every((t) => t && t === times[0]);
    const autoOk = exact && (sorted.every((ep) => !eventish(ep)) || sameTime);
    out.push({ keep, drops, exact, autoOk, key: `merge:${sorted.map((e) => e.id).sort().join('+')}` });
  }
  return out;
}

/** E7：沉睡低置信。你说的、你确认过的、标了人生节点的、权重高的都不提。 */
export function findArchiveCandidates(episodes, { now = new Date() } = {}) {
  // 冷藏层老化（§4.5，MEMORY_TIER_SWEEP）：冷藏、很久没人用、从没被引用过的 → 提「归档」（只提议，永不删除）
  const coldAged = tierSweepEnabled()
    ? episodes
      .filter((ep) => ep && ep.content_raw && ep.tier === 'cold' && !(Number(ep.cited_count) > 0))
      .filter((ep) => ageDays(ep.last_cited_at || ep.last_accessed_at || ep.created_at, now) >= coldArchiveDays())
      .map((ep) => ({ episode: ep, key: `archive:${ep.id}` }))
    : [];
  const coldIds = new Set(coldAged.map((a) => a.episode.id));
  return [...coldAged, ...findIdleLowConfidence(episodes, { now }).filter((a) => !coldIds.has(a.episode.id))];
}

/** E7 原判据：沉睡低置信。 */
function findIdleLowConfidence(episodes, { now }) {
  return episodes
    .filter((ep) => ep && ep.content_raw && (ep.status || 'active') === 'active')
    .filter((ep) => typeof ep.confidence === 'number' && ep.confidence < ARCHIVE_MAX_CONFIDENCE)
    .filter((ep) => ep.authority !== 'user_authored' && ep.authority !== 'user_confirmed')
    .filter((ep) => !ep.life_event && ep.type !== 'milestone')
    .filter((ep) => !(typeof ep.impact_score === 'number' && ep.impact_score >= 0.7))
    .filter((ep) => ageDays(ep.last_accessed_at || ep.created_at, now) >= ARCHIVE_IDLE_DAYS)
    .map((ep) => ({ episode: ep, key: `archive:${ep.id}` }));
}

/**
 * 给一个人出今晚的整理批次。
 *   MEMORY_DEDUP_V2 不是 on（缺省 off）：B4 之前的样子——只建待确认候选、成对、每批 ≤ 10、上一批没处理完不出新的；
 *     shadow 另外数一下 B4 会怎么做（成组几张、能直接合几组），行为不变；
 *   on：去重 B4——按组出卡、每批 ≤ 30、待确认里的整理提议不叠过 30；一字不差的副本夜里直接合（可撤）。
 * @returns {{ created: number, run_id?: string, merges?: number, archives?: number, skipped?: string, auto_merged?: number, auto_run_id?: string }}
 */
export function runOrganizeForUser(userId, { now = new Date(), maxItems } = {}) {
  if (isMemoryPaused(userId)) return { created: 0, skipped: 'memory_paused' };
  const mode = dedupMode();
  const v2 = mode === 'on';
  const limit = maxItems ?? (v2 ? MAX_BATCH_ITEMS_V2 : MAX_BATCH_ITEMS);

  const previous = store.listCaptures(userId, { limit: 100000 }).filter((c) => isOrganizeKind(c.kind));
  const pendingPrev = previous.filter((c) => c.status === 'pending');
  if (!v2 && pendingPrev.length) return { created: 0, skipped: 'previous_batch_pending' };
  if (store.countCaptures(userId, { status: 'pending' }) >= PENDING_CAP) return { created: 0, skipped: 'review_queue_full' };

  // 拒过、撤过、收下过的、还在待确认里的都不再提；只有放着没管、过期了的（expired）可以再出现。
  // 组的成员变了（多了一条）key 就变了，会再出一张——这正是要的：新的一条要你再看一眼
  const seen = new Set(previous.filter((c) => c.status !== 'expired').map((c) => c.payload?.key).filter(Boolean));
  let episodes = listEpisodes(userId, { limit: 5000 });

  let merges;
  let autoMerged = 0;
  let autoRun = null;
  const autoIds = new Set();
  let room = limit;
  let pendingIds = new Set();
  if (!v2) {
    merges = findMergeCandidates(episodes, { now }).filter((m) => !seen.has(m.key)).slice(0, MAX_MERGES)
      .map((m) => ({ keep: m.keep, drops: [m.drop], key: m.key }));
    if (mode === 'shadow') {
      for (const g of findMergeGroups(episodes, { now }).filter((x) => !seen.has(x.key))) {
        routeCount('organize', g.autoOk ? 'b4_shadow_auto' : g.drops.length > 1 ? 'b4_shadow_group' : 'b4_shadow_pair');
      }
    }
  } else {
    // 还在待确认里的提议占着的碎片：今晚不再拿它们出新卡（不叠加）
    pendingIds = new Set(pendingPrev.flatMap((c) => {
      const p = c.payload || {};
      return [p.keep?.id, p.drop?.id, ...(Array.isArray(p.drops) ? p.drops.map((d) => d?.id) : []), p.episode?.id].filter(Boolean);
    }));
    room = Math.max(0, Math.min(limit, MAX_PENDING_ORGANIZE - pendingPrev.length));

    // ① 一字不差的副本：夜里直接合（可撤）。记一条已收下的整理候选，撤销走现成的整批撤
    const groups = findMergeGroups(episodes, { now }).filter((g) => !seen.has(g.key) && ![g.keep, ...g.drops].some((e) => pendingIds.has(e.id)));
    autoRun = `orgauto_${now.toISOString().slice(0, 10).replace(/-/g, '')}_${randomUUID().slice(0, 8)}`;
    for (const g of groups.filter((x) => x.autoOk)) {
      const payload = { key: g.key, run_id: autoRun, keep: brief(g.keep), drops: g.drops.map(brief), drop: brief(g.drops[0]), auto: true };
      try {
        const { prev } = applyOrganize(userId, { kind: 'organize_merge', payload, turn_id: autoRun }, { actor: 'organizer' });
        store.createCapture(userId, {
          source: 'organizer', turn_id: autoRun, confidence: 1, importance: 'normal',
          kind: 'organize_merge', status: 'saved', payload: { ...payload, prev },
        });
        autoMerged += 1;
        for (const d of g.drops) autoIds.add(d.id);
      } catch (e) {
        if (e?.code !== 'ORGANIZE_STALE') console.warn('[organize] auto merge failed:', e?.message || e);
      }
    }
    if (autoMerged) episodes = episodes.filter((e) => !autoIds.has(e.id));
    // ② 其余的近重复：按组出成待确认的卡
    merges = groups.filter((g) => !g.autoOk).slice(0, Math.min(MAX_MERGES_V2, room));
  }

  const inMerge = new Set([...merges.flatMap((m) => [m.keep.id, ...m.drops.map((d) => d.id)]), ...autoIds, ...pendingIds]);
  const archives = findArchiveCandidates(episodes, { now })
    .filter((a) => !seen.has(a.key) && !inMerge.has(a.episode.id))
    .slice(0, Math.max(0, room - merges.length));
  const auto = autoMerged ? { auto_merged: autoMerged, auto_run_id: autoRun } : {};
  if (!merges.length && !archives.length) {
    return { created: 0, ...auto, ...(v2 && room === 0 ? { skipped: 'organize_queue_full' } : {}) };
  }

  const runId = `org_${now.toISOString().slice(0, 10).replace(/-/g, '')}_${randomUUID().slice(0, 8)}`;
  const common = { source: 'organizer', turn_id: runId, confidence: 0.7, importance: 'normal' };
  for (const m of merges) {
    store.createCapture(userId, {
      ...common, kind: 'organize_merge',
      payload: {
        key: m.key, run_id: runId, keep: brief(m.keep), drop: brief(m.drops[0]),
        // 成组的卡才带 drops；成对的照旧只有 drop（B4 之前的 payload 逐字节不变）
        ...(v2 ? { drops: m.drops.map(brief) } : {}),
      },
    });
  }
  for (const a of archives) {
    store.createCapture(userId, {
      ...common, kind: 'organize_archive',
      payload: {
        key: a.key, run_id: runId,
        episode: { ...brief(a.episode), confidence: a.episode.confidence, last_accessed_at: a.episode.last_accessed_at || null },
      },
    });
  }
  return { created: merges.length + archives.length, run_id: runId, merges: merges.length, archives: archives.length, ...auto };
}

// ── 收下 / 撤销 ──────────────────────────────────────────────────────────────

function findEpisode(userId, id) {
  return listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true })
    .find((e) => e.id === id) || null;
}

function stale(reason) {
  const err = new Error(`organize_stale:${reason}`);
  err.code = 'ORGANIZE_STALE';
  return err;
}

/** 证据并起来：按原话去重，最多 12 条（与 normalizeEvidence 的上限同口径）。 */
function mergeEvidence(a = [], b = []) {
  const seen = new Set();
  const out = [];
  for (const e of [...(a || []), ...(b || [])]) {
    const k = String(e?.excerpt || e?.hash || '');
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(e);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * 收下一条整理提议，动记忆。返回要并进 payload 的撤销底（prev）。
 * 提议出来之后记忆已经变了（被删、被改正、被别处取代）就不动，抛 ORGANIZE_STALE。
 */
/** 一张合并卡里要并掉的那几条（新卡有 drops；B4 之前的卡只有一条 drop）。 */
const dropIdsOf = (p) => (Array.isArray(p.drops) && p.drops.length ? p.drops.map((d) => d?.id) : [p.drop?.id]).filter(Boolean);

export function applyOrganize(userId, capture, { actor = 'user' } = {}) {
  const p = capture.payload || {};
  const runId = p.run_id || capture.turn_id || null;
  const meta = { actor, runId };
  const now = new Date().toISOString();

  if (capture.kind === 'organize_merge') {
    const keep = findEpisode(userId, p.keep?.id);
    const drops = dropIdsOf(p).map((id) => findEpisode(userId, id));
    if (!keep || !drops.length || drops.some((d) => !d)) throw stale('missing');
    if ([keep, ...drops].some((e) => !['active', 'provisional'].includes(e.status || 'active'))) throw stale('changed');
    const prev = {
      keep_evidence: keep.evidence || [],
      keep_supersedes: keep.supersedes || [],
      drop_expired_at: drops[0].expired_at || null,
      drops_prev: drops.map((d) => ({ id: d.id, status: d.status || 'active', expired_at: d.expired_at || null })),
      // 并进来的里有对外面的 AI 关上的，留下的那条跟着关（setEpisodeFlag）；撤销时照这一格还回去
      ...(!isClosedOutside(keep) && drops.some(isClosedOutside) ? { keep_closed_by_merge: true } : {}),
    };
    setEpisodeFlag(userId, keep.id, {
      evidence: drops.reduce((ev, d) => mergeEvidence(ev, d.evidence), keep.evidence || []),
      supersedes: [...new Set([...(keep.supersedes || []), ...drops.map((d) => d.id)])],
    }, meta);
    for (const d of drops) setEpisodeFlag(userId, d.id, { status: 'superseded', superseded_by: keep.id, expired_at: now }, meta);
    recordChange(userId, { op: 'merge', episodeId: keep.id, actor, runId, supersedes: drops.map((d) => d.id) });
    return { prev };
  }

  if (capture.kind === 'organize_archive') {
    const ep = findEpisode(userId, p.episode?.id);
    if (!ep) throw stale('missing');
    if ((ep.status || 'active') !== 'active') throw stale('changed');
    const prev = { invalid_at: ep.invalid_at || null, expired_at: ep.expired_at || null };
    setEpisodeFlag(userId, ep.id, { invalid_at: now, expired_at: now }, { ...meta, op: 'archive' });
    return { prev };
  }

  throw new Error(`applyOrganize: unknown kind ${capture.kind}`);
}

/** 撤销一条已收下的整理提议：照 prev 还原。还原不了的（期间被删了）跳过，不抛。 */
export function undoOrganize(userId, capture) {
  const p = capture.payload || {};
  const prev = p.prev || {};
  const runId = p.run_id || capture.turn_id || null;
  const meta = { actor: 'user', runId, op: 'organize_undo' };

  if (capture.kind === 'organize_merge') {
    const keep = p.keep?.id ? findEpisode(userId, p.keep.id) : null;
    if (keep) {
      setEpisodeFlag(userId, keep.id, { evidence: prev.keep_evidence || [], supersedes: prev.keep_supersedes || [] }, meta);
      recordChange(userId, { op: 'organize_undo', episodeId: keep.id, actor: 'user', runId });
    }
    const before = new Map((Array.isArray(prev.drops_prev) ? prev.drops_prev : []).map((d) => [d.id, d]));
    for (const id of dropIdsOf(p)) {
      const drop = findEpisode(userId, id);
      if (!drop || drop.superseded_by !== p.keep?.id) continue;
      const b = before.get(id);
      setEpisodeFlag(userId, drop.id, {
        status: b?.status || 'active', superseded_by: null,
        expired_at: b ? b.expired_at : (prev.drop_expired_at ?? null),
      }, meta);
    }
    // 放在最后：那几条已经各回各的，不会跟着一起打开
    if (keep && prev.keep_closed_by_merge) setEpisodeFlag(userId, keep.id, { outside_ai_excluded: false }, meta);
    return;
  }

  if (capture.kind === 'organize_archive') {
    const ep = p.episode?.id ? findEpisode(userId, p.episode.id) : null;
    if (ep) setEpisodeFlag(userId, ep.id, { invalid_at: prev.invalid_at ?? null, expired_at: prev.expired_at ?? null }, meta);
  }
}
