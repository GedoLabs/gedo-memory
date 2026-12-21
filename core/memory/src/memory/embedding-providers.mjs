// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Embedding Provider Abstraction (P1)
 *
 * Local-first by default: Ollama + qwen3-embedding:0.6b (1024-dim). Keeps
 * sensitive long-term memory (goals, behaviour, identity) on-device, costs
 * nothing for frequent backfill/debug, and is solid multilingual (zh/en/ja).
 *
 * Provider is selected by env so cloud/higher-quality models can be added or
 * swapped later WITHOUT touching call sites. NOTE: switching the model/dim
 * requires a re-compute — vectors from different models must never be compared,
 * even at the same dim (bge-m3 → qwen3-embedding:0.6b are both 1024). Every
 * read side checks `isActiveEmbeddingModel(model)` on top of the dim guard, and
 * the janitor / backfill treat foreign-model vectors as missing.
 *
 *   EMBEDDING_PROVIDER = ollama (default) | openai | qwen3-embedding (Alibaba Cloud Singapore) | openai-compatible
 *   EMBEDDING_MODEL    = qwen3-embedding:0.6b (default)
 *   EMBEDDING_DIM      = 1024 (default)
 *   OLLAMA_BASE_URL    = http://localhost:11434
 *   EMBEDDING_BASE_URL / EMBEDDING_API_KEY   (override for cloud/openai-compatible)
 *
 * Each provider exposes: { id, provider, model, dim, isAvailable(), embed(text), embedBatch(texts) }.
 * embed() and embedBatch() may throw; the embedding engine catches and falls
 * back to keyword recall so the chat path is never blocked.
 *
 * Cost ledger (12-18): every successful embed() / embedBatch() call writes ONE
 * cost row via meterEmbedding (../lib/usage-user.mjs → kernel llm ledger) — a
 * batch is one row, not one per text; when embed() delegates to embedBatch()
 * (or a batch falls back to one-by-one) only the outer call is metered. Usage
 * comes from the provider response when it reports one, otherwise the kernel
 * estimates it from the text. Cost only, never credits. Ollama rows are marked
 * local (self-hosted). These providers never call the kernel LLM router, and the
 * router's own embed() meters separately, so one embedding is counted once.
 */

import { meterEmbedding } from '../lib/usage-user.mjs';

const DEFAULTS = {
  provider: 'ollama',
  model: 'qwen3-embedding:0.6b',
  dim: 1024,
  ollamaBaseUrl: 'http://localhost:11434',
};

/** 2026-10 之前唯一用过的模型；没打模型标记的旧向量（档案块）都出自它。 */
export const LEGACY_EMBED_MODEL = 'bge-m3';

/**
 * 这条向量能不能跟当前模型产出的查询向量比。没有标记的放行（测试夹具、早期记录），
 * 有标记且不是当前模型的一律不比——同维度的不同模型算出来的余弦没有意义。
 * @param {string|null|undefined} model
 */
export function isActiveEmbeddingModel(model) {
  if (!model) return true;
  try { return model === getEmbeddingProvider().model; } catch { return true; }
}

/**
 * 查询端的输入。Qwen3-Embedding 是指令感知的：查询带任务指令、文档不带，
 * 不加会掉几个点；其他模型原样返回。
 */
export function formatEmbeddingQuery(text, model) {
  if (/^qwen3-embedding/i.test(model || '')) {
    return `Instruct: Given a user message, retrieve the personal memories and notes most relevant to it\nQuery: ${text}`;
  }
  return text;
}

// Known OpenAI-compatible cloud providers (future upgrade options, not default).
// 11-24：数据不进中国大陆——qwen3-embedding 改指百炼新加坡（那里的模型 ID 是 text-embedding-v4，用它要设
// EMBEDDING_MODEL=text-embedding-v4，Key 要新加坡地域的）；原来的 siliconflow 预设（api.siliconflow.cn）撤掉，
// 设了它会按「不认得的 provider」退回本机 Ollama 并告警。
const COMPAT_PRESETS = {
  openai: { baseUrl: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY' },
  'qwen3-embedding': { baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', keyEnv: 'DASHSCOPE_API_KEY' },
};

class OllamaEmbeddingProvider {
  constructor({ model, dim, baseUrl }) {
    this.provider = 'ollama';
    this.model = model;
    this.dim = dim;
    this.baseUrl = (baseUrl || DEFAULTS.ollamaBaseUrl).replace(/\/+$/, '');
    this.id = `ollama/${model}`;
  }
  // Local server assumed reachable; embed() surfaces failures (→ keyword fallback).
  isAvailable() { return true; }
  async embed(text) {
    const vec = await this._embedOne(text);
    this._meter([text], null);
    return vec;
  }
  _meter(texts, usage) {
    meterEmbedding({ provider: this.provider, model: this.model, texts, usage, local: true });
  }
  /** One `/api/embeddings` request, not metered (callers meter once per public call). */
  async _embedOne(text) {
    const res = await fetch(`${this.baseUrl}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // keep_alive: -1 pins the embed model in memory. Ollama's 5m default makes almost
      // every embed a cold load on a low-traffic host (measured: 6.4s cold vs
      // 0.18s warm), and a fallback LLM loading alongside can otherwise evict
      // the one model that sits in the user request path.
      body: JSON.stringify({ model: this.model, prompt: text, keep_alive: -1 }),
    });
    if (!res.ok) throw new Error(`ollama embed ${res.status}`);
    const data = await res.json();
    return Array.isArray(data.embedding) ? data.embedding : null;
  }
  /**
   * 批量走 `/api/embed`（ASSESSMENT §8.2 P14）：一次请求带一组 input。原文层让嵌入量翻倍（每轮用户 + 助手
   * 两段、长消息再切块），逐条 `/api/embeddings` 串行是写入侧的瓶颈；本机实测三条 141ms → 38ms。
   *
   * 先探测：第一次批量调用的结果记在实例上。404 / 405（Ollama 0.1.x 之前没有这个端点）→ 记为不支持，
   * 以后直接逐条；其余 HTTP 错误或形状不对 → 这一次退回逐条，不记（可能只是这一批有问题）；连不上照常抛
   * （逐条也连不上，别对着死服务再打 N 次）。两个端点出来的向量方向一致（/api/embed 做了归一化，
   * 余弦不受影响，本机实测 cos=1.000000），新旧向量可以混着比。
   */
  async embedBatch(texts) {
    const list = Array.isArray(texts) ? texts : [];
    if (!list.length) return [];
    if (this._batchSupported !== false) {
      const res = await fetch(`${this.baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: list, keep_alive: -1 }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (Array.isArray(data?.embeddings) && data.embeddings.length === list.length) {
          this._batchSupported = true;
          this._meter(list, { prompt_eval_count: data.prompt_eval_count });
          return data.embeddings.map((v) => (Array.isArray(v) && v.length ? v : null));
        }
      } else if (res.status === 404 || res.status === 405) {
        this._batchSupported = false;
      }
    }
    const out = [];
    for (const t of list) out.push(await this._embedOne(t));
    this._meter(list, null);
    return out;
  }
}

class OpenAICompatibleEmbeddingProvider {
  // Covers openai / qwen3-embedding — all expose POST /embeddings.
  constructor({ provider, model, dim, baseUrl, apiKey }) {
    this.provider = provider;
    this.model = model;
    this.dim = dim;
    this.baseUrl = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.apiKey = apiKey || '';
    this.id = `${provider}/${model}`;
  }
  isAvailable() { return !!this.apiKey; }
  async embed(text) {
    // embedBatch meters this request (one row); embed itself does not
    const [v] = await this.embedBatch([text]);
    return v || null;
  }
  async embedBatch(texts) {
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ model: this.model, input: texts }),
    });
    if (!res.ok) throw new Error(`${this.provider} embed ${res.status}`);
    const data = await res.json();
    meterEmbedding({ provider: this.provider, model: this.model, texts, usage: data.usage });
    return (data.data || []).map(d => d.embedding);
  }
}

let _instance = null;

export function getEmbeddingProvider() {
  if (_instance) return _instance;
  const provider = (process.env.EMBEDDING_PROVIDER || DEFAULTS.provider).toLowerCase();
  const model = process.env.EMBEDDING_MODEL || DEFAULTS.model;
  const dim = parseInt(process.env.EMBEDDING_DIM || String(DEFAULTS.dim), 10) || DEFAULTS.dim;

  if (provider === 'ollama') {
    _instance = new OllamaEmbeddingProvider({ model, dim, baseUrl: process.env.OLLAMA_BASE_URL });
  } else if (provider === 'openai-compatible' || provider in COMPAT_PRESETS) {
    const preset = COMPAT_PRESETS[provider] || {};
    _instance = new OpenAICompatibleEmbeddingProvider({
      provider,
      model,
      dim,
      baseUrl: process.env.EMBEDDING_BASE_URL || preset.baseUrl,
      apiKey: process.env.EMBEDDING_API_KEY || (preset.keyEnv ? process.env[preset.keyEnv] : ''),
    });
  } else {
    console.warn(`[embedding] unknown EMBEDDING_PROVIDER="${provider}" — falling back to ollama/${DEFAULTS.model}`);
    _instance = new OllamaEmbeddingProvider({ model: DEFAULTS.model, dim: DEFAULTS.dim, baseUrl: process.env.OLLAMA_BASE_URL });
  }
  console.log(`[embedding] provider=${_instance.id} dim=${_instance.dim} available=${_instance.isAvailable()}`);
  return _instance;
}

/** Test/diagnostics helper: reset the singleton (e.g. after changing env). */
export function _resetEmbeddingProvider() { _instance = null; }

export default { getEmbeddingProvider, _resetEmbeddingProvider, isActiveEmbeddingModel, formatEmbeddingQuery, LEGACY_EMBED_MODEL };
