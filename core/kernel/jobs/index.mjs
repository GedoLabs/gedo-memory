// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/kernel/jobs 的公开面：按 core/kernel/contract/public.json 原名导出（实测别的模块今天拿走的符号）。
 * 子模块内部文件可以互相 import；别的模块只许从这里拿。要加导出先加进 public.json 的口径。
 */
export { createRecurringScheduler, schedulerEnabled } from './recurring.mjs';
export { createJobBinder, createDefaultScheduler, jobScheduleKind, JOB_BOUND_MODES } from './binder.mjs';
export { isValidCron, nextCronOccurrence, nextRunAt } from './cron-schedule.mjs';
export { cancelJobsBySource, deferJob, enqueueJob, getJob, getQueuePosition, initJobQueue, registerJobHandler, sweepFinishedJobs } from './job-queue.mjs';
// pg-boss 封装：11-03 手加。public.json 的 jobs 口径只统计旧树
// backend-api 的符号、还没有这六个——重生成 index 前先把它们加进口径，否则会被刷掉。createBoss（另起一个真实例）不进公开面。
export { getQueueMode, getBoss, scheduleRecurring, work, sendOnce, stopBoss } from './boss.mjs';
