// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆登记进内核的后台任务（manifest 装载器 jobs；形状 [{ name, schedule, run(ctx) }]，core/kernel/contract/host.mjs JOB_KEYS）。
 * 旧树 里归记忆的那几处 recurring.register / setTimeout / registerJobHandler 换成这里，cron 与环境变量名照旧：
 *
 *   memory.nightly           MEMORY_NIGHTLY_CRON   缺省 '0 3 * * *'          整理 / 巩固 / 画像刷新（旧 memory-nightly → runNightlyForAll）
 *   memory.weekly            MEMORY_WEEKLY_CRON    缺省 '0 4 * * 1'          周巩固（旧 memory-weekly）
 *   memory.quarterly         MEMORY_QUARTERLY_CRON 缺省 '0 5 1 1,4,7,10 *'   季度回顾（旧 memory-quarterly）
 *   memory.portrait          MEMORY_PORTRAIT_CRON  缺省 '20 * * * *'         画像那段话：他说过哪里不对的，他自己那边的夜里照着重写（memory-portrait → runPortraitForAll）
 *   memory.import_janitor    IMPORT_JANITOR_CRON   缺省 '30 3 * * *'         导入候选 90 天兜底过期（旧 import-janitor 的后半；
 *                                                                           前半 sweepFinishedJobs 清的是队列的任务文件，队列归内核）
 *   memory.share_tag_sweep   MEMORY_SHARE_TAG_CRON 缺省 '*\/15 * * * *'      共享范围标签补打（旧 memory-share-tag-sweep，MEMORY_SHARE_TAG_MAX_CALLS 封顶，0＝关）
 *   memory.reason_sweep      MEMORY_REASONS_CRON   缺省 '*\/15 * * * *'      找原因的证据（G10；旧 memory-reason-sweep，MEMORY_REASONS=on 才判，MEMORY_REASONS_MAX_CALLS 封顶，0＝关）
 *   memory.source_ingest     { queue: true }       来源导入管线（旧 registerJobHandler('source_ingest', …, { onFail })）：
 *                                                  引擎经 kernel.jobs.enqueue('memory.source_ingest', 任务行) 排进来，内核按名字调 run({ payload })；
 *                                                  onFail 是旧的崩溃熔断回调（任务不经 handler 就判失败时内核调）
 *   memory.boot.*            { atBoot: true, delayMs, role }  进程起来跑一次（旧 server.mjs 的几个错峰 setTimeout）：
 *       session_batches      T+5s   role 'api'   外部会话写入：账本里没做完的批次重新排上（recoverUnfinished）
 *       stranded_sources     T+5s   role 'all'   停在「处理中」却没有活任务的来源：重新排队或按结局收尾
 *       entity_summaries     T+30s  role 'jobs'  图鉴 AI 总结存量补跑（指纹没变零成本）
 *       embed_backlog        T+45s  role 'api'   档案块补嵌续跑（带外队列在内存里，一次部署就丢）
 *
 * cron 任务带 timezone（旧树每条都传 SCHEDULER_TZ）；{ queue } / { atBoot } 与 delayMs / role / onFail 要组合根的 jobs 绑上
 */
import { bindHost } from './src/_host/binding.mjs';
import { Store } from './src/lib/store.mjs';
import { runQueuedJob, getJob, enqueueJob, queueName } from './src/lib/job-queue.mjs';
import * as MemoryJobs from './src/memory/engines/scheduled-jobs.mjs';
import * as ShareTags from './src/memory/share-tags.mjs';
import * as ReasonSweep from './src/memory/reason-sweep.mjs';
import * as EntitySummary from './src/memory/entity-summary.service.mjs';
import { resumePendingEmbeds } from './src/memory/embed-backlog.mjs';
import { recoverUnfinished as recoverSessionBatches } from './src/services/session-ingest.service.mjs';
import { runSourceIngest, onSourceJobFailed, recoverStrandedSources } from './src/services/source-pipeline.service.mjs';

const env = (name, fallback) => process.env[name] || fallback;
const tz = () => process.env.SCHEDULER_TZ || undefined;

export function createJobs(host) {
  if (!host) throw new TypeError('memory createJobs(host): host is required');
  bindHost(host);
  const log = host.kernel?.log ?? console;
  const cron = (name, envName, fallback, run) => ({ name, schedule: env(envName, fallback), timezone: tz(), run });
  // 起动那边接上以后，读记忆的几趟（nightly、weekly、quarterly、portrait、share_tag_sweep、reason_sweep、boot.entity_summaries）都要传
  // { track: turns.track }：每个人的那一段记在他名下，注销时等它收完尾。这一层够不着 runtime。现在生产走旧 server.mjs，那边传了
  // （收下导入的一批以后补的那两趟不是到点跑的：一样由起动那边叫一次 inbox.service 的 setWorkTracker(turns.track)）
  return [
    cron('memory.nightly', 'MEMORY_NIGHTLY_CRON', '0 3 * * *', () => MemoryJobs.runNightlyForAll()),
    cron('memory.weekly', 'MEMORY_WEEKLY_CRON', '0 4 * * 1', () => MemoryJobs.runWeeklyForAll()),
    cron('memory.quarterly', 'MEMORY_QUARTERLY_CRON', '0 5 1 1,4,7,10 *', () => MemoryJobs.runQuarterlyForAll()),
    cron('memory.portrait', 'MEMORY_PORTRAIT_CRON', '20 * * * *', () => MemoryJobs.runPortraitForAll()),
    cron('memory.import_janitor', 'IMPORT_JANITOR_CRON', '30 3 * * *', () => {
      const captures = Store().expireImportCaptures(90);
      if (captures) log.info?.(`[import-janitor] expired ${captures} stale import captures`);
      return { captures };
    }),
    cron('memory.share_tag_sweep', 'MEMORY_SHARE_TAG_CRON', '*/15 * * * *', async () => {
      const raw = Number(process.env.MEMORY_SHARE_TAG_MAX_CALLS);
      const maxCalls = Number.isFinite(raw) ? Math.max(0, raw) : ShareTags.DEFAULT_MAX_CALLS;
      if (!maxCalls) return null;
      const r = await ShareTags.runTagSweep({ maxCalls });
      if (r.calls) log.info?.(`[memory-share-tag-sweep] 打上 ${r.tagged} 条（${r.calls} 次调用，${r.users} 个账号），还剩 ${r.remaining} 条`);
      return r;
    }),
    cron('memory.reason_sweep', 'MEMORY_REASONS_CRON', '*/15 * * * *', async () => {
      const raw = Number(process.env.MEMORY_REASONS_MAX_CALLS);
      const maxCalls = Number.isFinite(raw) ? Math.max(0, raw) : ReasonSweep.DEFAULT_MAX_CALLS;
      if (!maxCalls || !ReasonSweep.reasonsEnabled()) return null;
      const r = await ReasonSweep.runReasonSweep({ maxCalls });
      if (r.calls) log.info?.(`[memory-reason-sweep] 判了 ${r.judged} 条（${r.calls} 次调用，${r.users} 个账号），还剩 ${r.remaining} 条`);
      return r;
    }),
    {
      name: queueName('source_ingest'),
      schedule: { queue: true },
      run: ({ payload } = {}) => runQueuedJob(payload, runSourceIngest),
      onFail: (payload, reason) => onSourceJobFailed(payload, reason),
    },
    ...createBootJobs(host),
  ];
}

/** 进程起来跑一次的四件（旧 server.mjs 的错峰 setTimeout）。失败只记日志，不挡起动。 */
function createBootJobs(host) {
  const log = host.kernel?.log ?? console;
  const once = (name, delayMs, role, fn) => ({
    name: `memory.boot.${name}`,
    schedule: { atBoot: true, delayMs, role },
    run: async () => {
      try { return await fn(); } catch (e) { log.warn?.(`[memory] boot ${name} failed:`, e?.message || e); return null; }
    },
  });
  return [
    once('session_batches', 5_000, 'api', () => recoverSessionBatches()),
    once('stranded_sources', 5_000, 'all', () => {
      const r = recoverStrandedSources(Store().listAllUsers(), { getJob, enqueueJob });
      if (r.requeued || r.failed) log.info?.(`[source-pipeline] stranded sources: requeued ${r.requeued}, failed ${r.failed}`);
      return r;
    }),
    once('entity_summaries', 30_000, 'jobs', () => EntitySummary.sweepAll()),
    once('embed_backlog', 45_000, 'api', () => {
      const queued = resumePendingEmbeds(Store().listAllUsers());
      if (queued) log.info?.(`[embed-backlog] resumed ${queued} source(s) pending index`);
      return queued;
    }),
  ];
}

export default { createJobs };
