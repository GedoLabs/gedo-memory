#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 起 `gedo-memory` 独立服务（bootstrap-service.mjs）：真内核 + 记忆 + 单机宿主。
 *
 *   GEDO_DATA_DIR=/srv/gedo-memory GEDO_MEMORY_ADMIN_TOKEN=… node core/memory/scripts/serve.mjs [--port 8790] [--host 127.0.0.1]
 *       [--config memory.json] [--tasks host-tasks.mjs] [--jobs]
 *
 * 账号与令牌（v1）：起动后经管理口建（POST /admin/users、POST /admin/users/:id/tokens，口令＝GEDO_MEMORY_ADMIN_TOKEN，≥16 字符；
 *   也可以用 GEDO_MEMORY_ADMIN_TOKEN_FILE 指一个文件）。数据（账号、令牌哈希、设置、连接偏好、外部会话、记忆）都在 GEDO_DATA_DIR 下，重启后还在。
 * --config memory.json（可选，也可用 GEDO_MEMORY_CONFIG）：v0 的写法照旧认——{ "users": [...], "tokens": [{ "token", "userId", "kind", "scopes" }] }
 *   （形状见 host/standalone-ports.mjs）；配置里的令牌只在内存里、不能经管理口吊销。
 * --tasks host-tasks.mjs（可选）：宿主自己的模型任务，模块导出 llmTasks＝{ <owner>: { '<owner>.<任务>': def } }（或 default 导出同形）。
 * --jobs（或 GEDO_MEMORY_JOBS=on）：挂上记忆的定时任务与队列（来源入库要它；node-cron 那条路由内核的 recurring 管）。
 * 端口与地址也可用 GEDO_MEMORY_PORT / GEDO_MEMORY_HOST。模型的钥匙与开关照内核读环境变量（ANTHROPIC_API_KEY、OPENAI_API_KEY、
 *   GEDO_LLM_BASE_URL、EMBEDDING_PROVIDER …）；一个都没配＝不建任何模型提供方、不出网，记忆退回规则版与关键词检索。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startMemoryService } from '../bootstrap-service.mjs';
import { nextCronOccurrence } from '../../kernel/jobs/index.mjs';

/** 进程内的 cron（没有 DATABASE_URL 时 recurring 走这条）：按内核的 nextCronOccurrence 一次排一个定时器，跑完排下一次。 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
function registerNodeCron(name, cron, runner, { timezone } = {}) {
  let timer = null; let stopped = false;
  const arm = () => {
    if (stopped) return;
    const next = nextCronOccurrence(cron, new Date(), timezone || undefined);
    if (!next) { console.warn(`[gedo-memory] ${name}: bad cron ${cron}`); return; }
    wait(Date.parse(next));
  };
  // setTimeout 只认到 2^31-1 毫秒（约 24.8 天）：再长的（季度任务）分段等，到点才跑
  const wait = (at) => {
    const left = at - Date.now();
    timer = setTimeout(async () => {
      if (Date.now() < at - 500) return wait(at);
      try { await runner(); } catch (e) { console.error(`[gedo-memory] ${name} failed:`, e?.message || e); }
      arm();
    }, Math.min(MAX_TIMEOUT_MS, Math.max(1000, left)));
    timer.unref?.();
  };
  arm();
  return { stop: () => { stopped = true; clearTimeout(timer); } };
}

const USAGE = '用法：serve.mjs [--port 8790] [--host 127.0.0.1] [--config memory.json] [--tasks host-tasks.mjs] [--jobs]';
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? (args[i + 1] ?? true) : null; };
const fail = (msg) => { console.error(`[gedo-memory] ${msg}`); console.error(USAGE); process.exit(2); };
if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); process.exit(0); }

const configPath = flag('--config') ?? process.env.GEDO_MEMORY_CONFIG ?? null;
if (configPath === true) fail('--config 后面要跟文件路径');
const standalone = configPath ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};

const tasksPath = flag('--tasks') ?? process.env.GEDO_MEMORY_TASKS ?? null;
if (tasksPath === true) fail('--tasks 后面要跟模块路径');
let llmTasks = null;
if (tasksPath) {
  const mod = await import(pathToFileURL(path.resolve(String(tasksPath))).href);
  llmTasks = mod.llmTasks ?? mod.default?.llmTasks ?? mod.default ?? null;
  if (!llmTasks || typeof llmTasks !== 'object') fail(`${tasksPath} 没有导出 llmTasks（{ <owner>: { "<owner>.<task>": def } }）`);
}

const adminFile = process.env.GEDO_MEMORY_ADMIN_TOKEN_FILE;
const adminToken = adminFile ? fs.readFileSync(adminFile, 'utf8').trim() : (process.env.GEDO_MEMORY_ADMIN_TOKEN || null);
const port = Number(flag('--port') ?? process.env.GEDO_MEMORY_PORT ?? 8790);
if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`端口不对：${port}`);
const hostname = String(flag('--host') ?? process.env.GEDO_MEMORY_HOST ?? '127.0.0.1');

const svc = await startMemoryService({ standalone, llmTasks, adminToken, port, hostname });
const accounts = svc.service.standalone?.users.list().length ?? 0;
console.log(`[gedo-memory] listening on ${svc.url}（${svc.service.routes.length} 条路由，${accounts} 个账号，管理口${adminToken ? '开' : '关（没配 GEDO_MEMORY_ADMIN_TOKEN）'}）`);
if (llmTasks) console.log(`[gedo-memory] host llm tasks: ${Object.values(llmTasks).flatMap((d) => (Array.isArray(d) ? d.map((x) => x.id ?? x.name) : Object.keys(d))).join(', ')}`);

const jobsOn = args.includes('--jobs') || /^(1|on|true)$/i.test(String(process.env.GEDO_MEMORY_JOBS || ''));
let recurring = null;
if (jobsOn) {
  const k = svc.service.kernel;
  recurring = k.jobs.recurring.create({ registerNodeCron, getBoss: k.jobs.boss.getBoss, getQueueMode: k.jobs.boss.getQueueMode });
  for (const j of svc.service.jobs) {
    if (typeof j.schedule === 'string') recurring.register(j.name, j.schedule, () => j.run(), { timezone: j.timezone });
    else if (j.schedule?.atBoot) setTimeout(() => { j.run(); }, j.schedule.delayMs ?? 0).unref?.();
    else if (j.schedule?.queue) k.jobs.registerHandler(j.name, (job) => j.run({ payload: job }), { onFail: j.onFail });
  }
  k.jobs.init?.();
  console.log(`[gedo-memory] jobs: ${svc.service.jobs.map((j) => j.name).join(', ')}`);
}

let stopping = false;
const stop = async (signal) => {
  if (stopping) return;
  stopping = true;
  console.log(`[gedo-memory] ${signal}: stopping`);
  try { recurring?.stopAll?.(); } catch { /* 调度器没有 stopAll 的版本 */ }
  await svc.close();
  try { await svc.service.kernel.store.flush?.(); } catch (e) { console.error('[gedo-memory] flush failed:', e?.message || e); }
  process.exit(0);
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
