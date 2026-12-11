// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:ingest-hooks — 旧树：会话级复盘抽取（夜窗补扫、会话收尾复盘、每用户块预算）归 tasks 模块，这里转给 host.ports.plugins.ingestHooks[] 的 nightly / afterSession / budget；没人登记＝不复盘（合计全 0、{ ran: false }）、预算 0*/
/**
 * 引擎的调用点：
 *   memory/engines/scheduled-jobs.mjs     runReviewSweepForUser(userId) → { segments, windows, candidates, saved, … }（读这四个数累加）
 *   services/session-ingest.service.mjs   reviewConversationWindow({ userId, conversationId, now, trigger: 'session', budget: reviewBudgetForUser(userId), adoptAssistant })
 *                                         → 读 r?.ran
 * 对到钩子（按登记顺序，一个钩子抛错只记日志、接着叫下一个——旧调用点本来就把错吞成一行日志）：
 *   reviewBudgetForUser(userId)        各钩子 budget(userId) 的数相加，做成旧实现同形的预算对象 { left, take(n) }（块预算，多个钩子共用一份）。
 *                                      与旧实现同一条规矩「预算读失败不该让复盘整个停摆」：某个钩子的 budget 抛错 / 回的不是 ≥ 0 的数，
 *                                      那一份按旧常量算（REVIEW_CHUNK_BUDGET，缺省 6）；有复盘钩子却没人报预算，也按旧常量。
 *                                      一个复盘钩子（afterSession / nightly）都没有＝0（没人花这份预算）。
 *   reviewConversationWindow(o)        afterSession(o.userId, o)，o 补上旧默认值（budget 旧常量的新预算、trigger 'nightly'、now null、adoptAssistant true）；
 *                                      只有一个钩子时它的返回值原样交回，几个时 { ran: 任一 ran, hooks: [各自的返回] }
 *   runReviewSweepForUser(userId, o)   nightly(userId, { now, budget })，budget 没给时与旧实现一样取 reviewBudgetForUser(userId)；
 *                                      各钩子返回的计数逐项相加
 */
import { plugins, kernel } from '../_host/binding.mjs';

/** 复盘钩子失败记一笔：有宿主用 host.kernel.log，没有就落回 console（旧实现在这里是 console.error）。 */
function logError(...args) {
  let log = null;
  try { log = kernel()?.log ?? null; } catch { /* 没绑宿主 */ }
  if (typeof log?.error === 'function') log.error(...args);
  else console.error(...args);
}

/** 旧函数解构默认值的语义：只有 undefined 才换成缺省。 */
const orDefault = (v, d) => (v === undefined ? d : v);

function hooks(method) {
  return plugins('ingestHooks').filter((h) => h && typeof h[method] === 'function');
}

/**
 * 旧 REVIEW_CHUNK_BUDGET：`REVIEW_CHUNK_BUDGET` 环境变量可整体调（自建部署的机器小得多），缺省 6。
 * 旧实现在装载时读一次；适配器装载时不碰任何东西，所以调到时才读。
 */
function defaultChunkBudget() {
  const raw = Number(process.env.REVIEW_CHUNK_BUDGET);
  return Number.isFinite(raw) && raw >= 0 ? raw : 6;
}

/**
 * 块预算（旧 createReviewBudget 原样）。夜窗一轮跑多条会话时共享同一个，跑到零就停下。
 */
function createReviewBudget(maxChunks = defaultChunkBudget()) {
  let left = Math.max(0, Number(maxChunks) || 0);
  return {
    get left() { return left; },
    take(n) { const got = Math.max(0, Math.min(n, left)); left -= got; return got; },
  };
}

/** 这个账号今晚的块预算：各钩子报的数相加；读不到的那份按旧常量；一个复盘钩子都没有＝0。 */
export function reviewBudgetForUser(userId) {
  if (!hooks('afterSession').length && !hooks('nightly').length) return createReviewBudget(0);
  const list = hooks('budget');
  if (!list.length) return createReviewBudget();
  let n = 0;
  for (const h of list) {
    let v = NaN;
    try {
      v = Number(h.budget(userId));
    } catch (e) {
      logError('[ReviewExtract] budget lookup failed:', e?.message || e);
    }
    n += Number.isFinite(v) && v >= 0 ? v : defaultChunkBudget();
  }
  return createReviewBudget(n);
}

/**
 * 游标窗触发（会话静默 / 会话收尾）。
 * @param {{ userId: string, conversationId: string, budget?: object, trigger?: string, now?: number|string|Date|null, adoptAssistant?: boolean }} o
 */
export async function reviewConversationWindow(o = {}) {
  const list = hooks('afterSession');
  if (!list.length) return { ran: false, skipped: 'no_review_hook' };
  const window = {
    ...o,
    budget: o.budget === undefined ? createReviewBudget() : o.budget,
    trigger: orDefault(o.trigger, 'nightly'),
    now: orDefault(o.now, null),
    adoptAssistant: orDefault(o.adoptAssistant, true),
  };
  const results = [];
  for (const h of list) {
    try {
      results.push((await h.afterSession(window.userId, window)) ?? { ran: false });
    } catch (e) {
      logError('[ReviewExtract] afterSession hook error:', e?.message || e);
      results.push({ ran: false, error: String(e?.message || e) });
    }
  }
  if (results.length === 1) return results[0];
  return { ran: results.some((r) => r?.ran === true), hooks: results };
}

/** 一个账号的夜窗补扫。返回与旧实现同形的合计。 */
export async function runReviewSweepForUser(userId, opts = {}) {
  const total = {
    segments: 0, windows: 0, candidates: 0, saved: 0, pending: 0, dropped_dup: 0, deferred: 0,
  };
  const list = hooks('nightly');
  if (!list.length) return total;
  const o = { ...(opts ?? {}) };
  o.now = orDefault(o.now, new Date());
  o.budget = o.budget || reviewBudgetForUser(userId);
  for (const h of list) {
    try {
      const r = await h.nightly(userId, o);
      if (!r || typeof r !== 'object') continue;
      for (const k of Object.keys(total)) {
        const v = Number(r[k]);
        if (Number.isFinite(v)) total[k] += v;
      }
    } catch (e) {
      logError('[ReviewExtract] nightly hook error:', e?.message || e);
    }
  }
  return total;
}
