// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel（有状态，host.kernel.llm）— 旧树：createLLMProvider() 不再按 LLM_PROVIDER 挑 Ollama / DeepSeek / OpenAI 直连，给一个同形状的 provider（chat / embed / embedBatch / rerank / supportsVision），全部落到 ./router.mjs 的同一个路由器（内核 llm）；memory.service 的嵌入、rerank 与 FEATURE_HYBRID_V2 检索用它*/
/**
 * 形状对着旧的 OllamaProvider（旧缺省）：
 *   chat(messages, options)  → { content, … }（路由器的 chat：记忆自己的 memory.chat 任务）
 *   embed(text)              → number[]
 *   embedBatch(texts)        → number[][]
 *   rerank(query, documents) → [{ index, score }]，按分数降序；旧 Ollama 版的「嵌入 + 余弦」原样照抄，出错退回原顺序
 *   supportsVision()         → false（旧缺省模型 qwen2.5:7b-instruct 不认图；引擎里没人问）
 * 故意没有 runTask：memory/retrieval/compress.mjs 见到 runTask 才改走 memory.compress，旧 provider 没有，这里也不给，行为不变。
 * 工厂在 import 时（MemoryService 构造时）就被调，所以这里不碰宿主，方法被调到时路由器才找。
 */
import { getLLMRouter } from './router.mjs';

export function createLLMProvider(_type, _config = {}) {
  const router = getLLMRouter();
  const provider = {
    supportsVision() {
      return false;
    },
    chat(messages, options = {}) {
      return router.chat(messages, options);
    },
    embed(text) {
      return router.embed(text);
    },
    embedBatch(texts) {
      return router.embedBatch(texts);
    },
    async rerank(query, documents) {
      // 旧 OllamaProvider.rerank 原样：没有原生 rerank，按嵌入相似度排
      try {
        const queryEmbed = await provider.embed(query);
        const docEmbeds = await provider.embedBatch(documents);

        const scores = docEmbeds.map((docEmbed, index) => ({
          index,
          score: cosineSimilarity(queryEmbed, docEmbed),
        }));

        return scores.sort((a, b) => b.score - a.score);
      } catch (error) {
        console.error('[OllamaProvider] rerank error:', error);
        // 降级：返回原始顺序
        return documents.map((_, index) => ({ index, score: 1 - index * 0.01 }));
      }
    },
  };
  return provider;
}

// 辅助函数：余弦相似度（旧文件原样）
function cosineSimilarity(a, b) {
  if (a.length !== b.length) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}
