// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 每个用户一条先进先出的承诺链，全局再限一个并发数（记忆即服务方案 §3.2）。
 *
 * 为什么要它：`_postProcessTurn` 对同一个人**不能并发**——读历史与已知条目、等一次模型、再写结果，
 * 两轮交错时后一轮看不见前一轮刚写的东西（重复候选、取代链断、复盘游标错位）。自家对话靠「人一次
 * 只发一句」天然串行；外部会话写入是机器在推，一个连接几秒能推十几批，必须显式排队。
 *
 * 为什么不用 job-queue.mjs：那条队列全局并发 1（保护本机 Ollama 给导入用）、按会员档老化重排
 * ——重排会打乱同一个人的批次顺序，而这里的硬要求恰恰是同一个人按到达顺序处理。
 *
 * 只在进程内：重启后由调用方（session-ingest 的 recoverUnfinished）按账本把没做完的重新排上。
 */

const DEFAULT_CONCURRENCY = 4;

/** userId → 这个人链尾的承诺 */
const tails = new Map();
/** 等全局名额的 resolve 回调 */
const waiting = [];
let running = 0;

function limit() {
  const n = Number(process.env.SESSION_INGEST_CONCURRENCY);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_CONCURRENCY;
}

function acquire() {
  if (running < limit()) { running += 1; return Promise.resolve(); }
  return new Promise((resolve) => waiting.push(resolve));
}

function release() {
  const next = waiting.shift();
  if (next) next(); // 名额直接交给下一个，running 不变
  else running = Math.max(0, running - 1);
}

/**
 * 把 fn 排到这个人的链尾。同一个人的任务严格按调用顺序一个接一个跑；不同的人之间并行（受全局名额限制）。
 * 前一个任务失败不影响后一个（失败只回给它自己的调用方）。
 * @template T
 * @param {string} userId
 * @param {() => Promise<T>|T} fn
 * @returns {Promise<T>}
 */
export function runSerial(userId, fn) {
  const key = String(userId || '');
  const prev = tails.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    await acquire();
    try { return await fn(); } finally { release(); }
  });
  // 链尾只记「跑完了」，不带结果也不带错误——否则一个失败会让后面所有人的 prev.catch 之前多一层未处理拒绝
  const tail = run.then(() => {}, () => {});
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}

/** 这个人现在有没有排着或在跑的任务。 */
export function isBusy(userId) {
  return tails.has(String(userId || ''));
}

/** 测试用：清空状态（不等在跑的任务）。 */
export function _resetUserSerial() {
  tails.clear();
  waiting.length = 0;
  running = 0;
}

/** 测试用。 */
export function _stats() {
  return { users: tails.size, running, waiting: waiting.length };
}
