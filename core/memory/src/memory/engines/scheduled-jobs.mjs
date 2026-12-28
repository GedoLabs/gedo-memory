// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Scheduled memory jobs (P3) — periodic consolidation + identity refresh.
 *
 * Closes diagnosis #8 ("compression never runs on a schedule"): the existing
 * consolidation engines used to fire only when the user clicked "一键梳理".
 * These run them per-user on a cadence, wired into server.mjs's node-cron
 * (registerScheduledJob), which runs in-process whenever backend-api runs — so
 * it works in the dev setup without the separate agent service.
 *
 *   nightly   → fold new episodes into semantic memory (cheap; skips if none)
 *   weekly    → weekly consolidation + recompute the dynamic identity model
 *   quarterly → re-summarize the period
 *   portrait  → every hour: rewrite the paragraph for people who said it is wrong, at night in their own timezone
 *
 * Best-effort per user: one user's failure never blocks the rest.
 */

import { Store, withStoreCache } from '../../lib/store.mjs';
import { consolidate, consolidateWeekly, consolidateQuarterly } from '../consolidation.service.mjs';
import { isMemoryPaused } from '../context-builder.mjs';
import { aiSharingDeclined } from '../../lib/ai-consent.mjs';
import { purgeDeletedNotes } from '../knowledge-store.mjs';
import * as SourceStore from '../source-store.mjs';
import { mindmapService } from '../mindmap.service.mjs';
import { computeIdentity, hasRemarks, rewriteDue } from './identity-engine.mjs';
import { computeDimensionAssessment } from './dimension-engine.mjs';
import { generateNarrative, NARRATIVE_WINDOWS } from './narrative-engine.mjs';
import { sweep as sweepEntitySummaries } from '../entity-summary.service.mjs';
import { reconcileAllVectors, DEFAULT_EMBED_BUDGET } from '../vector-janitor.mjs';
import { runReviewSweepForUser } from '../../services/review-extract.service.mjs';
import { backfillLastActive, listUsersForJob } from '../../lib/activity.mjs';
import { runOrganizeForUser } from '../organize.service.mjs';
import { runTierMaintenanceForUser, tierSweepEnabled } from '../tier-maintenance.mjs';
import { unlockedUsers } from '../../lib/vault-jobs.mjs';
import { accountTimezone, toWallClock } from '../../lib/timezone.mjs';
import { finalizeForgets } from '../forget-request.mjs';
import { scrubDeletedCapturesForUser } from '../capture.mjs';
import { collectDecisionCandidates } from '../inbox.service.mjs';
import { runGuessNight } from '../guess-night.mjs';
import { runAnnotationBackfill, annotateBackfillEnabled, DEFAULT_MAX_CALLS as ANNOTATE_MAX_CALLS } from '../annotation-backfill.mjs';
import { runRollups, rollupsEnabled, DEFAULT_MAX_CALLS as ROLLUP_MAX_CALLS } from '../rollups.mjs';
// 夜里替每个人跑的模型调用在路由出口记在那个人名下（只管记账，不以他的身份调；统计计划第 4 步）
import { withUsageUser } from '../../lib/usage-user.mjs';

const store = Store();

// Identity refinement uses the strong chat model; honour the global LLM switch.
const llmEnabled = () => process.env.ENABLE_LLM !== 'false';

// 对全体账号的同步循环（12-16）：一个 withStoreCache 里跑完、每人之间让出主线程。
// 不在请求里时 readStore() 每次都新建视图，碰到候选表就整张深拷贝（生产 1.4 万行 / 18 MB）——listCaptures 一次拷两遍，
// 对 490 个人循环就是上千遍，同步跑完前主线程一直占着：12-14～12-16 每天 03:00Z 起健康检查连续超时、接口全 504。
// 缓存里视图共用一份，读不再重拷（中途有写，下一次读按代际重拷，与请求里同一套语义）；每人之间让一下，请求和健康检查插得进来。
// 12-19：分级维护（每人 listCaptures 两遍）与整理批次也走这里——那两段当时还是裸 for，03:20Z 起主线程一卡四五十秒，
// 运营台「后端连通」每天 11:2x（北京时间）一封故障一封恢复。fn 可以是异步的：等它做完再到下一个人。
// 要钥匙的那一步（unlockedUsers）在进缓存之前做完：缓存的视图是要到钥匙之后拷的。
const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));
export async function forEachUserYielding(users, fn) {
  await withStoreCache(async () => {
    for (const u of users) { await fn(u); await yieldLoop(); }
  });
}

function activeUsers() {
  return (store.listAllUsers?.() ?? []).filter(u => u && u.id);
}

/** 每一趟的 track 不传时：不记。传进来的是 的 track，把一件活记在一个人名下，注销时要等它。*/
const untracked = (_userId, work) => work;

/**
 * 替一个人办一件要读他的记忆、交给模型的活。暂停了记忆的跳过，恢复以后下一趟照常。
 * 先记在他名下再动手：正在注销的不起，注销时已经在办的，分步的办完手上这一步就停。
 */
function forPerson(userId, track, fn) {
  if (isMemoryPaused(userId)) return undefined;
  const stop = new AbortController();
  return track(userId, Promise.resolve().then(() => (stop.signal.aborted ? undefined : withUsageUser(userId, () => fn(stop.signal)))), stop);
}

export async function runNightlyForAll({ track = untracked } = {}) {
  // 活跃度对账：排在最前，让当晚后续环节
  // 和次日的分桶读到的是最新值。进程若在两次 flush 之间重启过，这里补回来。
  try { backfillLastActive(); }
  catch (e) { console.error('[memory-cron] activity backfill:', e?.message); }

  // 闲时整理 E1+E2（MEMORY_ARCHITECTURE §11）：向量补嵌 + 孤儿清理。
  // 排在巩固之前——零 LLM 成本、纯本地计算，且补上的向量当晚就能被后续
  // 环节和次日检索用上。预算可用 VECTOR_JANITOR_BUDGET 调（0 = 关闭）。
  //
  // 刻意对**全体账号**跑（含 D 冷桶）：这是数据完整性对账，不是产品功能。
  // 冷账号的向量一致性烂掉，用户回来时检索就是坏的（方案 §5.1 + 红线 R1）。
  const allUsers = activeUsers();
  const budgetPerUser = Number.isFinite(Number(process.env.VECTOR_JANITOR_BUDGET))
    ? Number(process.env.VECTOR_JANITOR_BUDGET)
    : DEFAULT_EMBED_BUDGET;
  if (budgetPerUser > 0) {
    try {
      // vault 开着时只对**已经解锁着**的人补嵌（不为全体账号夜里批量要钥）；冷账号回来解锁后的那一晚补上
      const t = await reconcileAllVectors(await unlockedUsers(allUsers, 'dream', { jobId: 'vector-janitor', acquire: false }), { budgetPerUser });
      if (t.episodesEmbedded || t.chunksEmbedded || t.orphansPruned || t.pending) {
        console.log(`[memory-cron] vector-janitor: +${t.episodesEmbedded} episode vec, +${t.chunksEmbedded} chunk vec, -${t.orphansPruned} orphan, ${t.pending} pending, ${t.skipped} skipped`);
      }
    } catch (e) { console.error('[memory-cron] vector-janitor:', e?.message); }
  }

  // 对话里说「忘掉」的（B5）：撤销窗口过了的这时真删。不调模型，所以**每个人都跑**——不看 AI 处理同意、不按活跃度降频：
  // 挂在 memory-nightly 的名单上，没给同意或不活跃的人被忘掉的记忆就会永远只藏不删。排在复盘与巩固之前
  let forgotten = 0;
  await forEachUserYielding(allUsers, (u) => {
    try { forgotten += finalizeForgets(u.id).deleted; }
    catch (e) { console.error(`[memory-cron] forget-finalize ${u.id}:`, e?.message); }
  });
  if (forgotten) console.log(`[memory-cron] forget-finalize: ${forgotten} memory(ies) deleted`);

  // 删掉的记忆在候选表里的正文（12-15）：新删的当场就清，这里清以前留下的，并去掉过了 7 天的指纹。同样每个人都跑、不调模型
  let scrubbed = 0;
  await forEachUserYielding(allUsers, (u) => {
    try { scrubbed += scrubDeletedCapturesForUser({ store, userId: u.id }); }
    catch (e) { console.error(`[memory-cron] capture-scrub ${u.id}:`, e?.message); }
  });
  if (scrubbed) console.log(`[memory-cron] capture-scrub: ${scrubbed} capture(s) scrubbed`);

  // 删掉满 30 天的笔记真删（12-25）。同样每个人都跑、不调模型
  let notesGone = 0;
  await forEachUserYielding(allUsers, (u) => {
    try { notesGone += purgeDeletedNotes(u.id, { sourceStore: SourceStore, mindmapService }).deleted; }
    catch (e) { console.error(`[memory-cron] note-purge ${u.id}:`, e?.message); }
  });
  if (notesGone) console.log(`[memory-cron] note-purge: ${notesGone} note(s) deleted`);

  // 收拢决定（MEMORY_LIFE_REDESIGN_2026-11 §4.2 第 5 条，11-26）：类型为决定的碎片 → 待确认里的「决定」候选，收下才写。
  // 不调模型（不看 AI 处理同意）；要读正文，所以只给已经解锁着的人跑（同补嵌），上锁的人回来解锁后的那一晚补上
  let decisionsProposed = 0;
  await forEachUserYielding(await unlockedUsers(allUsers, 'dream', { jobId: 'decision-collect', acquire: false }), (u) => {
    try { decisionsProposed += collectDecisionCandidates(u.id).proposed; }
    catch (e) { console.error(`[memory-cron] decision-collect ${u.id}:`, e?.message); }
  });
  if (decisionsProposed) console.log(`[memory-cron] decision-collect: ${decisionsProposed} candidate(s)`);

  // 存量元数据回填（MEMORY_LIFE_REDESIGN_2026-11 §8 M2、§10 第 4 件）：没有性质的记忆补上性质、主语、地点，自动落、标「整理的」、可撤。
  // 开关 MEMORY_ANNOTATE_BACKFILL=on（对所有人，缺省关）或名单 MEMORY_ANNOTATE_BACKFILL_USERS（12-22）；要把正文交给模型，所以走 memory-nightly 的名单（拒绝 AI 共享的不在里面）、只给解锁着的人；
  // 一晚总共最多 MEMORY_ANNOTATE_MAX_CALLS 次调用（缺省 50），一个人一晚最多 5 批
  if (annotateBackfillEnabled()) {
    try {
      const raw = Number(process.env.MEMORY_ANNOTATE_MAX_CALLS);
      const maxCalls = Number.isFinite(raw) ? Math.max(0, raw) : ANNOTATE_MAX_CALLS;
      const who = await unlockedUsers(listUsersForJob('memory-nightly', { users: allUsers }), 'dream', { jobId: 'annotate-backfill', acquire: false });
      const r = await runAnnotationBackfill({ userIds: who.map((u) => u.id), maxCalls, track });
      if (r.calls) console.log(`[memory-cron] annotate-backfill: ${r.annotated} memory(ies) annotated (${r.calls} calls, ${r.users} users), ${r.remaining} left`);
    } catch (e) { console.error('[memory-cron] annotate-backfill:', e?.message); }
  }

  // 月度 / 年度概述（经历页聚合第二期，memory/rollups.mjs）：有新增、改动、删除的月重写一段 2–3 句的概述，月都齐了的年再写年度。
  // 开关 MEMORY_ROLLUP=on（缺省关）；要把正文交给模型，所以走 memory-nightly 的名单（拒绝 AI 共享的不在里面）、只给解锁着的人；
  // 一晚总共最多 MEMORY_ROLLUP_MAX_CALLS 次调用（缺省 60），一个人一晚最多 6 次，跑不完明晚接着来
  if (rollupsEnabled()) {
    try {
      const raw = Number(process.env.MEMORY_ROLLUP_MAX_CALLS);
      const maxCalls = Number.isFinite(raw) ? Math.max(0, raw) : ROLLUP_MAX_CALLS;
      const who = await unlockedUsers(listUsersForJob('memory-nightly', { users: allUsers }), 'dream', { jobId: 'rollups', acquire: false });
      const r = await runRollups({ userIds: who.map((u) => u.id), maxCalls, track });
      if (r.calls) console.log(`[memory-cron] rollups: ${r.months} month(s) + ${r.years} year(s) written (${r.calls} calls, ${r.users} users), ${r.remaining} left`);
    } catch (e) { console.error('[memory-cron] rollups:', e?.message); }
  }

  // 闲时整理 E9：
  // 读会话原文，抽「跨多轮才成形」的东西。排在巩固**之前** —— 当晚产出的新碎片
  // 正好被随后的 consolidate 折进语义层，晚一步就要多等一天。
  // 与巩固一样不扣智能额度（系统成本），每人每晚有块预算，跑不完明晚从游标续。
  // 人不在场读内容之前先要钥匙（lib/vault-jobs.mjs）；拿不到的这一轮跳过，明晚从游标续
  const reviewUsers = await unlockedUsers(listUsersForJob('review-extract', { users: allUsers }), 'dream', { jobId: 'review-extract' });
  let reviewed = { segments: 0, windows: 0, candidates: 0, saved: 0 };
  for (const u of reviewUsers) {
    try {
      const t = await forPerson(u.id, track, () => runReviewSweepForUser(u.id));
      if (t) reviewed = {
        segments: reviewed.segments + t.segments, windows: reviewed.windows + t.windows,
        candidates: reviewed.candidates + t.candidates, saved: reviewed.saved + t.saved,
      };
    } catch (e) { console.error(`[memory-cron] review-extract ${u.id}:`, e?.message); }
  }
  if (reviewed.candidates || reviewed.segments || reviewed.windows) {
    console.log(`[memory-cron] review-extract: ${reviewed.segments} segment(s) + ${reviewed.windows} window(s) → ${reviewed.candidates} candidate(s), ${reviewed.saved} auto-saved`);
  }

  // LLM 档才按活跃度降频：A/B 每晚、C 仅每月 1 号、D 完全跳过。
  const users = await unlockedUsers(listUsersForJob('memory-nightly', { users: allUsers }), 'dream', { jobId: 'memory-nightly' });
  console.log(`[memory-cron] nightly: ${users.length}/${allUsers.length} user(s)`);

  for (const u of users) {
    try { await forPerson(u.id, track, () => consolidate(u.id, { level: 'nightly' })); }
    catch (e) { console.error(`[memory-cron] nightly ${u.id}:`, e?.message); }
    // 图鉴卡面 AI 总结兜底补齐（指纹未变的卡零成本跳过）
    try { await forPerson(u.id, track, (signal) => sweepEntitySummaries(u.id, { signal })); }
    catch (e) { console.error(`[memory-cron] entity-summary ${u.id}:`, e?.message); }
  }

  // 分级维护（记忆模块优化方案 2026-10 §4.5，MEMORY_TIER_SWEEP）：排在整理批次之前——
  // 层与显著度先重算、用则确认先转正，整理批次（冷层老化的归档提议）看的就是今晚的新分级。
  if (tierSweepEnabled()) {
    let tiered = { users: 0, promoted: 0, changed: 0 };
    const tierUsers = await unlockedUsers(listUsersForJob('memory-tiers', { users: allUsers }), 'dream', { jobId: 'memory-tiers' });
    await forEachUserYielding(tierUsers, async (u) => {
      try {
        const r = await runTierMaintenanceForUser(u.id);
        if (r.writes) tiered = { users: tiered.users + 1, promoted: tiered.promoted + (r.promoted || 0), changed: tiered.changed + (r.tier_changed || 0) };
      } catch (e) { console.error(`[memory-cron] tiers ${u.id}:`, e?.message); }
    });
    if (tiered.users) console.log(`[memory-cron] tiers: ${tiered.promoted} use-confirmed, ${tiered.changed} re-tiered for ${tiered.users} user(s)`);
  }

  // 整理批次：排在巩固之后——当晚新折进来的
  // 也一起看。零成本档（不调模型），只写待确认候选，不直改记忆；节律见 JOB_POLICY 'memory-organize'。
  let organized = { users: 0, items: 0 };
  const organizeUsers = await unlockedUsers(listUsersForJob('memory-organize', { users: allUsers }), 'dream', { jobId: 'memory-organize' });
  await forEachUserYielding(organizeUsers, (u) => {
    try {
      const r = runOrganizeForUser(u.id);
      if (r.created) organized = { users: organized.users + 1, items: organized.items + r.created };
    } catch (e) { console.error(`[memory-cron] organize ${u.id}:`, e?.message); }
  });
  if (organized.items) console.log(`[memory-cron] organize: ${organized.items} suggestion(s) for ${organized.users} user(s)`);

  // 夜里读懂·导入后的第一晚（MEMORY_UNDERSTANDING_LOOP §4.5，P1b）：上一次读懂以后导入完的资料，今晚读那几包；
  // 同一趟里关了「让 Gedo 推测」的人把存下的推测删掉（11-27 定）。开关 MEMORY_GUESS 不是 on 时只做删的那一半。
  // 暂停了记忆的也走进去：删照删，读它自己会拦
  let understood = { users: 0, calls: 0 };
  for (const u of users) {
    const r = await track(u.id, withUsageUser(u.id, () => runGuessNight(u.id, { trigger: 'import' })));
    if (r.ran && r.calls) understood = { users: understood.users + 1, calls: understood.calls + r.calls };
  }
  if (understood.users) console.log(`[memory-cron] understand (import): ${understood.calls} call(s) for ${understood.users} user(s)`);

  await runCatchupForReturners(track);
}

/**
 * 回归补跑（方案 §7）：C/D 桶睡醒的账号，identity/narrative 快照可能已是
 * 几个月前的。当晚补一次周级整理，用户不至于回来看到过期的自己。
 * 标记由 lib/activity.mjs 的 flush 打，跑完即清——失败、暂停着记忆的不清，明晚再试。
 * 拒绝过把数据交给 AI 的不补：名单不是 listUsersForJob 给的，那一道要自己滤；标记也留着。
 */
async function runCatchupForReturners(track) {
  let pending = [];
  try { pending = (store.listNeedsCatchup?.() ?? []).filter((u) => !aiSharingDeclined(u.id)); }
  catch (e) { console.error('[memory-cron] catchup list:', e?.message); return; }
  if (!pending.length) return;

  console.log(`[memory-cron] catch-up: ${pending.length} returning account(s)`);
  const done = [];
  // 拿不到钥匙的人标记不清，明晚再试
  for (const u of await unlockedUsers(pending, 'dream', { jobId: 'memory-catchup' })) {
    try {
      if (await forPerson(u.id, track, (signal) => runWeeklyForUser(u.id, 'catchup', signal))) done.push(u.id);
    } catch (e) { console.error(`[memory-cron] catchup ${u.id}:`, e?.message); }
  }
  if (done.length) {
    try { store.setNeedsCatchup(done, false); }
    catch (e) { console.error('[memory-cron] catchup clear:', e?.message); }
  }
}

/**
 * 单用户的周级整理主体（weekly cron 与回归补跑共用）。一步一步来：他注销了、中途暂停了记忆，就停在这一步。
 * @returns {Promise<boolean>} 走完了没有
 */
async function runWeeklyForUser(userId, trigger, signal) {
  const steps = [
    () => consolidateWeekly(userId),
    () => computeIdentity(userId, { useLLM: llmEnabled(), trigger }),
    // 生命之花八维评估：排在 consolidateWeekly（写维度 summary）之后读取
    () => computeDimensionAssessment(userId, { useLLM: llmEnabled(), trigger }),
    // 夜里读懂·每周那一晚（P1b）：上一次以后的新记录；开关 MEMORY_GUESS 不是 on、不让推测、暂停记忆都不调模型。不抛
    () => runGuessNight(userId, { trigger: 'weekly' }),
    ...NARRATIVE_WINDOWS.map((w) => () => generateNarrative(userId, w, { useLLM: llmEnabled(), trigger })),
  ];
  for (const step of steps) {
    if (signal.aborted || isMemoryPaused(userId)) return false;
    await step();
  }
  return true;
}

export async function runWeeklyForAll({ track = untracked } = {}) {
  // 全批任务里最重的一项：每用户 ≈5 次强模型调用（consolidateWeekly +
  // identity + 八维 + 3 个 narrative 窗口）。降频收益主要来自这里。
  const users = await unlockedUsers(listUsersForJob('memory-weekly'), 'dream', { jobId: 'memory-weekly' });
  console.log(`[memory-cron] weekly: ${users.length} user(s)`);
  for (const u of users) {
    try { await forPerson(u.id, track, (signal) => runWeeklyForUser(u.id, 'weekly', signal)); }
    catch (e) { console.error(`[memory-cron] weekly ${u.id}:`, e?.message); }
  }
}

export async function runQuarterlyForAll({ track = untracked } = {}) {
  const users = await unlockedUsers(listUsersForJob('memory-quarterly'), 'dream', { jobId: 'memory-quarterly' });
  console.log(`[memory-cron] quarterly: ${users.length} user(s)`);
  for (const u of users) {
    try { await forPerson(u.id, track, () => consolidateQuarterly(u.id)); }
    catch (e) { console.error(`[memory-cron] quarterly ${u.id}:`, e?.message); }
  }
}

/** 他那边是不是夜里 3 点到 6 点。 */
function isNightFor(userId, now) {
  const hour = Number(toWallClock(accountTimezone(store.getSettings(userId)), now).slice(11, 13));
  return hour >= 3 && hour < 6;
}

/**
 * 画像那段话：他说过哪里不对的，当晚照着重写。每个钟点一趟，只轮到自己那边正是夜里的人——按 UTC 走的那几趟，在中国是上午。
 * 没写成的下一个钟点再试，这一夜都没成就等下一夜。
 */
export async function runPortraitForAll({ now = new Date(), track = untracked } = {}) {
  if (!llmEnabled()) return;
  const due = activeUsers().filter((u) => hasRemarks(u.id) && isNightFor(u.id, now));
  if (!due.length) return;
  const users = await unlockedUsers(listUsersForJob('memory-portrait', { users: due }), 'dream', { jobId: 'memory-portrait' });
  let written = 0;
  for (const u of users) {
    try {
      // 都写进去了、说的那句后来删了，或者这会儿写不了，就不叫模型
      if (rewriteDue(u.id) && await track(u.id, withUsageUser(u.id, () => computeIdentity(u.id, { useLLM: true, trigger: 'said' })))) written += 1;
    } catch (e) { console.error(`[memory-cron] portrait ${u.id}:`, e?.message); }
  }
  if (written) console.log(`[memory-cron] portrait: ${written} rewritten`);
}

export default { runNightlyForAll, runWeeklyForAll, runQuarterlyForAll, runPortraitForAll };
