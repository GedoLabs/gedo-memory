// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel（有状态，host.kernel.llm）— 旧树：getLLMRouter() 给一个进程内单例，方法被调到时才找宿主；runTask / chat / chatToText 走 kernel().llm.complete(任务名, { messages }, opts)（任务名照传，内核按登记路由、计量、过 AI 同意闸与自带密钥），embed / embedBatch 走 kernel().llm.embed(texts)；返回形状（content / json / provenance / stopReason）、JSON 宽容解析与 schema 校验、报错措辞与旧路由器同*/
/**
 * 旧路由器里留在内核那边的（这里不再做）：选车道与降级链、主备互切、断供模式、开源权重滤、视觉滤、重试、
 * 自带密钥（own-keys）、出站同意闸（guardOutbound）、度量。内核拿任务名在登记表里查到这些（../../llm-tasks.mjs）。
 *
 * 留在这里的：引擎读的那几样形状。
 *   · runTask(taskId, messages, opts) → { content, json?, provenance, …内核给的其余字段（usage、stopReason …） }
 *     有 outputSchema 的任务一定带 json（内核没给就从 content 宽容解析），且过了 schema；
 *     解析不了 / 不过 schema 抛 `[runTask <id>] all routes failed: …`（撞 maxTokens 的写明 truncated，与旧树一字不差）。
 *     opts（maxTokens / options / onlyLanes / excludeLanes / structured）原样交给内核。
 *   · chat(messages, options) → { content, … }；chatToText(messages, options) → { content } 或 { content, stopReason }。
 *     旧树这两个不带任务名（直走主 / 备链）；这里用记忆自己登记的 MEMORY_CHAT_TASK / MEMORY_CHAT_TEXT_TASK，options 放在 opts.options。
 *   · isAvailable()：绑了宿主、内核有 llm.complete、且没关（config().enableLlm === false 或 ENABLE_LLM=false 都算关）。
 *     关着的时候 runTask / chat / chatToText 抛旧树的「No LLM provider available」。
 *   · embed(text) → 向量；embedBatch(texts) → 向量数组。不看 ENABLE_LLM（旧树的嵌入也不看）。
 * 内核自己抛的错（同意闸的 ai_consent_required、全部车道失败 …）原样往上抛，不包一层——调用方认 err.code。
 */
import Ajv from 'ajv/dist/2020.js';
import { config, isBound, kernel } from '../_host/binding.mjs';
import { getTask } from './tasks.mjs';
import { MEMORY_CHAT_TASK, MEMORY_CHAT_TEXT_TASK } from '../../llm-tasks.mjs';

// ── 旧 lib/log-snippet.mjs 的 sanitizeJsonErrorMessage（原样）：JSON.parse 的报错里引用着一截模型输出，进报错前抹掉 ──
const LOG_SNIPPET_MAX = 200;
function sanitizeJsonErrorMessage(message) {
  const s = String(message || '');
  return s.replace(/"[\s\S]*"/, '"…"').replace(/'[^']*'/g, "'…'").slice(0, LOG_SNIPPET_MAX);
}

// ── 旧 llm/tasks.mjs 的 parseJsonLoose（原样）──
/** 宽容 JSON 解析：剥 think 段 / 剥代码围栏 / 退而取首尾大括号子串 */
function parseJsonLoose(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('empty content');
  let t = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  try {
    return JSON.parse(t);
  } catch {
    // 对象与数组两种顶层形态都兜（谁先出现取谁）
    const objStart = t.indexOf('{');
    const arrStart = t.indexOf('[');
    const useArr = arrStart >= 0 && (objStart < 0 || arrStart < objStart);
    const start = useArr ? arrStart : objStart;
    const end = useArr ? t.lastIndexOf(']') : t.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
    throw new Error('no JSON value found in output');
  }
}

// ── 旧 llm/tasks.mjs 的 validateTaskOutput：校验器按任务名第一次用到时才编（旧树在模块加载时一次编完）──
let ajv = null;
const validators = new Map();
function validateTaskOutput(taskId, schema, doc) {
  let fn = validators.get(taskId);
  if (!fn) {
    ajv ??= new Ajv({ allErrors: true, strict: false });
    fn = ajv.compile(schema);
    validators.set(taskId, fn);
  }
  if (fn(doc)) return { ok: true };
  return {
    ok: false,
    errors: (fn.errors || []).map(e => `${e.instancePath || '/'} ${e.message}`).join('; '),
  };
}

function llmDisabled() {
  return config().enableLlm === false || process.env.ENABLE_LLM === 'false';
}

/** 出站口：没绑宿主抛 MemoryHostUnbound；关着或内核没有 llm 抛旧树的那句。 */
function completer() {
  const llm = kernel()?.llm;
  if (llmDisabled() || typeof llm?.complete !== 'function') throw new Error('No LLM provider available');
  return llm;
}

function embedder() {
  const llm = kernel()?.llm;
  if (typeof llm?.embed !== 'function') throw new Error('No embedding provider available (need OpenAI)');
  return llm;
}

/**
 * 内核回的 → 旧 provider.chat() 的形状：正文在 content（内核可能叫 text），停止原因在 stopReason（也认 stop_reason），
 * 其余字段原样带上。json 为空就不带这个键（旧树只在有 outputSchema 时才填）。
 */
function asChatResult(res) {
  if (typeof res === 'string') return { content: res };
  const { text, task: _task, json, stop_reason: stopReasonSnake, ...rest } = res && typeof res === 'object' ? res : {};
  let content = typeof rest.content === 'string' ? rest.content : (typeof text === 'string' ? text : '');
  // 只回了 json 的 json 模式调用（tree.service 拿 content 去 JSON.parse）：把它写回 content
  if (!content && json != null) content = JSON.stringify(json);
  const out = { ...rest, content };
  if (out.stopReason == null && stopReasonSnake != null) out.stopReason = stopReasonSnake;
  if (out.stopReason == null) delete out.stopReason;
  if (json != null) out.json = json;
  return out;
}

function provenanceOf(taskId, res) {
  if (res?.provenance && typeof res.provenance === 'object') return res.provenance;
  return { task: taskId, provider: res?.provider || 'kernel', model: res?.model || 'unknown', ts: new Date().toISOString() };
}

/** 报错里写的 maxTokens：与旧树同一个优先序（调用方 opts.maxTokens > opts.options.maxTokens > 注册表）。 */
function maxTokensOf(task, opts) {
  const override = Math.floor(Number(opts?.maxTokens));
  if (Number.isFinite(override) && override > 0) return override;
  return opts?.options?.maxTokens ?? task?.options?.maxTokens;
}

async function runTask(taskId, messages, opts = {}) {
  const llm = completer();
  const task = getTask(taskId) || {};
  const res = asChatResult(await llm.complete(taskId, { messages }, opts ?? {}));
  const provenance = provenanceOf(taskId, res);
  const fail = (msg) => new Error(`[runTask ${taskId}] all routes failed: kernel#1: ${msg}`);
  if (task.outputSchema) {
    let json = res.json;
    if (json === undefined) {
      try {
        json = parseJsonLoose(res.content);
      } catch (parseError) {
        // 撞了 maxTokens：解析报的是截断点上的「Expected ',' or '}'」或 empty content，写清真正的原因（旧树 2026-10-19）
        const parseMsg = sanitizeJsonErrorMessage(parseError.message);
        if (res.stopReason === 'length' || res.stopReason === 'max_tokens') {
          throw fail(`truncated at maxTokens=${maxTokensOf(task, opts) ?? 'default'} (${parseMsg})`);
        }
        throw fail(parseMsg);
      }
    }
    const check = validateTaskOutput(taskId, task.outputSchema, json);
    if (!check.ok) throw fail(`schema invalid: ${check.errors}`);
    return { ...res, json, provenance };
  }
  return { ...res, provenance };
}

async function chat(messages, options = {}) {
  const llm = completer();
  return asChatResult(await llm.complete(MEMORY_CHAT_TASK, { messages }, { options: options ?? {} }));
}

async function chatToText(messages, options = {}) {
  const llm = completer();
  const { content, stopReason } = asChatResult(await llm.complete(MEMORY_CHAT_TEXT_TASK, { messages }, { options: options ?? {} }));
  // 停止原因与 chat() 同名同位（stopReason）：有才带
  return stopReason ? { content, stopReason } : { content };
}

function isAvailable() {
  if (!isBound() || llmDisabled()) return false;
  return typeof kernel()?.llm?.complete === 'function';
}

async function embed(text) {
  const vectors = await embedder().embed([text]);
  return Array.isArray(vectors) ? (vectors[0] ?? null) : null;
}

async function embedBatch(texts) {
  const list = Array.from(texts ?? []);
  if (list.length === 0) return [];
  return embedder().embed(list);
}

const ROUTER = Object.freeze({ runTask, chat, chatToText, isAvailable, embed, embedBatch });

/** 与旧树同名同调法：getLLMRouter() 拿单例；旧树的 config 参数（换一份 provider 配置）在这里没有意义，忽略。 */
export function getLLMRouter(_config) {
  return ROUTER;
}
