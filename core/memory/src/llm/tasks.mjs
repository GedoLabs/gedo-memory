// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：只给 getTask(id)，查的是记忆自己的任务表 ../../llm-tasks.mjs（llmTasks 与 borrowedTasks，条目与旧 TASKS 逐字相同、多一个 id），纯查表、不碰宿主。copied from kernel llm/tasks.mjs; switch to a re-export of @gedo/kernel/llm when that package has real exports（届时跨模块的任务也从内核注册表查）。*/
import { llmTasks, borrowedTasks } from '../../llm-tasks.mjs';

const BY_ID = new Map([...llmTasks, ...borrowedTasks].map((t) => [t.id, t]));

/** 与旧 getTask 同：认得的任务给定义（extract.service 读 .options.maxTokens），不认得的给 null。 */
export function getTask(taskId) {
  return BY_ID.get(taskId) || null;
}
