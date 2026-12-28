// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 找原因的证据：入库之后单独一趟，判一批记忆是清单里哪几条原因的证据（世界开发方案 G10；判法与清单在 engines/reason-evidence.mjs）。
 * 11-26 在选项里定：单独一趟、不并进每轮抽取；同一份代码顺手补过去 52 周（存量没有另起的回填）。
 *
 * 谁判：开关 MEMORY_REASONS=on（缺省关）且这个人有世界开着、能进（cloud hook `worlds.notificationsOpen`，就是世界加载器的
 *       「有世界开着且这个人能进」；开源构建、世界没装时取不到＝不判）。证据只给世界用，没有世界的人不必花这份钱（算进门的成本，不向你算）。
 *       明确拒绝过 AI 共享的人不判（lib/ai-consent，与别的批任务在 listUsersForJob 里滤的是同一道）：这一趟要把正文交给模型。
 *       暂停了记忆的也不判，恢复以后下一轮接着来。
 * 判哪些：没判过的、不是「不让 AI 碰」的、正文不是占位（钥匙不在）的、不是还在待确认的（收下以后下一轮再判）；
 *        52 周内的（没有发生时间按记下的时间），或者是大事（不设窗）。
 *        新到旧，一批 20 条。
 * 两种跑法（同共享标签）：每 15 分钟一轮（`memory-reason-sweep` / 新树 memory.reason_sweep），按模型调用次数封顶
 *       （MEMORY_REASONS_MAX_CALLS，缺省 20，0＝关），一个账号一轮最多 5 批——新写的很快判上，存量一轮一轮补完。
 *
 * 判的模型只看这一批记忆的正文（截到 400 字）和原因清单，零工具、只出清单里的编号；与共享标签同一档（cheap → primary → gedo），不出 Gedo。
 * 模型不可用、回的不是列表：这批留着下一轮再来（不写空，免得一次坏输出把整批永久判成「不沾」）。
 */
import { getLLMRouter } from '../llm/router.mjs';
import { Store } from '../lib/store.mjs';
import { getCloudHook } from '../lib/cloud-hooks.mjs';
import { aiSharingDeclined } from '../lib/ai-consent.mjs';
import { isMemoryPaused } from './context-builder.mjs';
import { listEpisodes, setEpisodeReasons } from './memory-file.service.mjs';
import { unlockedUsers } from '../lib/vault-jobs.mjs';
import { isSealedPlaceholder } from '../lib/vault-codec.mjs';
import { REASON_BATCH, reasonMessages, normalizeReasons, isReasonJudged, inReasonWindow } from './engines/reason-evidence.mjs';

const store = Store();

const PER_USER_BATCHES = 5;
export const DEFAULT_MAX_CALLS = 20;

const envOn = (v) => ['on', '1', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());
/** 开关：MEMORY_REASONS=on 才判（缺省关）。 */
export const reasonsEnabled = (env = process.env) => envOn(env.MEMORY_REASONS);

/** 这个人有世界开着、能进（世界的加载器经 cloud hook 给；取不到或出错＝没有）。 */
export function worldOpenFor(userId) {
  try { return getCloudHook('worlds.notificationsOpen')?.(userId) === true; } catch { return false; }
}

/** 这个人还要判的：没判过、在窗里、能交给模型的。新到旧。 */
export function pendingForReasons(userId, { now = new Date() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  return (listEpisodes(userId, { limit: 100000 }) || [])
    .filter((ep) => ep && !isReasonJudged(ep) && ep.ai_excluded !== true && ep.status !== 'provisional' && !isSealedPlaceholder(ep.content_raw)
      && String(ep.content_raw || '').trim() && inReasonWindow(ep, nowMs))
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

/** 跑一批：模型不可用或出错 → null（这批留着，下一轮再来）。 */
async function judgeBatch(episodes, { runTaskFn } = {}) {
  const run = runTaskFn || (async (messages) => {
    let router;
    try { router = getLLMRouter(); } catch { return null; }
    if (!router?.isAvailable?.()) return null;
    return (await router.runTask('memory.reasons.judge', messages))?.json ?? null;
  });
  try {
    const raw = await run(reasonMessages(episodes));
    if (!raw || !Array.isArray(raw.items)) return null;
    return normalizeReasons(raw, episodes.length);
  } catch (e) {
    console.warn('[reason-sweep] batch failed:', e?.message || e);
    return null;
  }
}

/**
 * 给一个账号判一轮：最多 `maxBatches` 批。
 * @returns {Promise<{ calls: number, judged: number, remaining: number }>}
 */
export async function judgeUser(userId, { maxBatches = PER_USER_BATCHES, runTaskFn, now = new Date() } = {}) {
  const pending = pendingForReasons(userId, { now });
  let calls = 0;
  let judged = 0;
  for (let i = 0; i < pending.length && calls < maxBatches; i += REASON_BATCH) {
    const batch = pending.slice(i, i + REASON_BATCH);
    calls += 1;
    const lists = await judgeBatch(batch, { runTaskFn });
    if (!lists) break; // 模型不可用：这一轮到此为止
    const at = new Date().toISOString();
    judged += setEpisodeReasons(userId, batch.map((ep, k) => ({ id: ep.id, reasons: lists[k], reasons_at: at })));
  }
  return { calls, judged, remaining: Math.max(0, pending.length - judged) };
}

/**
 * 一轮：开关开着时，有世界的账号挨个来，总调用数到 `maxCalls` 就停。track：每个人的那一段记在他名下，注销时要等它。
 * @returns {Promise<{ users: number, calls: number, judged: number, remaining: number }>}
 */
export async function runReasonSweep({ maxCalls = DEFAULT_MAX_CALLS, perUserBatches = PER_USER_BATCHES, userIds = null, runTaskFn, now = new Date(), isOpen = worldOpenFor, env = process.env, track = (_userId, work) => work } = {}) {
  const total = { users: 0, calls: 0, judged: 0, remaining: 0 };
  if (!reasonsEnabled(env) || !(maxCalls > 0)) return total;
  const all = userIds || (store.listAllUsers?.() || []).map((u) => u?.id).filter(Boolean);
  // vault 开着时只给已经解锁着的人判（同共享标签：上锁的人读到的情节是占位）
  const ids = (await unlockedUsers(all.map((id) => ({ id })), 'dream', { jobId: 'memory-reason-sweep', acquire: false })).map((u) => u.id);
  for (const userId of ids) {
    if (total.calls >= maxCalls) break;
    if (!isOpen(userId)) continue;
    if (aiSharingDeclined(userId) || isMemoryPaused(userId)) continue;
    const r = await track(userId, judgeUser(userId, { maxBatches: Math.min(perUserBatches, maxCalls - total.calls), runTaskFn, now }));
    if (r.calls) total.users += 1;
    total.calls += r.calls;
    total.judged += r.judged;
    total.remaining += r.remaining;
  }
  return total;
}
