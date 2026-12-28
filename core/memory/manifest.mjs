// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/memory 的 manifest。
 * 装载器：集合切片、api、路由（routes.mjs，旧树原样的 115 条）、后台任务（jobs.mjs）、运行时的工具（tools.mjs）、上下文块（context.mjs）与回合后钩子（after-turn.mjs）、LLM 任务。
 */
import { PUBLISHED, SUBSCRIBED } from './contract/events.mjs';
import { collections, fileTracks, purposes } from './store.slice.mjs';

export default {
  name: 'memory',
  layer: 2,
  contract: 1,
  deps: ['kernel'],
  events: [...PUBLISHED],
  subscribes: [...SUBSCRIBED],
  collections: Object.fromEntries(Object.entries(collections).map(([name, { default: _d, ...spec }]) => [name, { ...spec, ...(spec.sealed ? { sealed: [...spec.sealed] } : {}) }])),
  // 文件轨照 sovereignty 的声明口径给全：pattern / tier / unit（line 逐字段 · lines 整行 · file 整份）/ fields（unit 为 line 时）
  fileTracks: fileTracks.map((t) => ({ pattern: t.pattern, tier: t.tier, unit: t.unit, ...(t.fields ? { fields: [...t.fields] } : {}), ...(t.note ? { note: t.note } : {}) })),
  purposes: [...purposes],
  store: () => import('./store.slice.mjs'),
  /** 不在 store 里的、引擎自己的存储（§3.6）。 */
  ownStorage: {
    files: 'data/memories/{userId}/ —— profile.json · working.json · episodes/*.jsonl · embeddings.json · sources/ · knowledge/ · mind-tree.json',
    vectors: 'pg memory_episode_embeddings（MEMORY_STORE=pgvector）',
  },
  /** 宿主要给的端口（host/ports.mjs）；嵌入装法下由 account / connect / tasks / records / chat 的 ports.mjs 提供，commons（可选）由家里的公共数据模块给。 */
  // 宿主要给的端口名（kernel assertManifest 认这个形状）；别的模块用 providePorts 装载器提供，组合根收齐注入 host.ports
  ports: ['identity', 'consent', 'quota', 'metering', 'principal', 'syncConnections', 'users', 'context', 'conversations', 'commons'],
  // 上层模块可以往引擎里登记的插件点（同样经 providePorts 给出 memory.plugins.<点>）
  pluginPoints: ['records', 'extractSlots', 'ingestHooks', 'sourcePipeline', 'inboundMail', 'peopleLists'],
  api: () => import('./api.mjs'),
  routes: () => import('./routes.mjs'),
  jobs: () => import('./jobs.mjs'),
  afterTurn: () => import('./after-turn.mjs'),
  tools: () => import('./tools.mjs'),
  context: () => import('./context.mjs'),
  llmTasks: () => import('./llm-tasks.mjs'),
  // 删号时引擎自己的存储（记忆目录、向量行、旧知识库目录）；7 个集合由内核按 ownerKey 删
  wipe: () => import('./wipe.mjs'),
  // 给下层 account 的端口：额度摘要里的记忆条数、活跃账夜间推导的三路投影（ports.mjs）
  providePorts: () => import('./ports.mjs'),
};
