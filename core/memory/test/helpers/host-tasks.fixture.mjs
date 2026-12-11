// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** serve.mjs --tasks 的样例（test/service-v1.test.mjs 用）：宿主自己的模型任务，形状照 core/kernel/llm/tasks.mjs。 */
export const llmTasks = {
  demo: {
    'demo.summarize': { kind: 'render', description: '把一段对话压成一句话（样例）', options: { temperature: 0.2, maxTokens: 200 } },
  },
};
