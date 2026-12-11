// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * K4 任务注册表——**只剩机制**。
 *
 * 旧树在这里静态写着 67 条任务定义；内核不认识业务，它们回到各模块的 llm-tasks.mjs，组合根起动时
 * `registerLlmTasks(module, defs)` 逐个登记（重名即炸；一张表里有一条坏的，整张不登记、不留半张）。
 * router.runTask / streamTask 按任务名查这里：
 *
 *   route          端点偏好序（左→右即降级链）：'primary'（既有主/备链，anthropic↔openai 互切）| 'cheap' | 'claude_fast' |
 *                  'gedo'（自有端点，L1）| 'twin' | 'anthropic' | 'openai' | 'bailian'。没给 = ['primary']。
 *                  环境变量可覆盖单个任务（绞杀者模式的开关，改配置即回滚）：
 *                    TASK_ROUTE_MEMORY_EXTRACT=gedo,primary   （任务 id 大写、非字母数字转 _）
 *   options        交给 provider 的缺省（temperature / json / maxTokens / noThink / thinking …）；调用方 opts.options 可覆盖
 *   outputSchema   顶层形状的 ajv 校验（options.json 为真时必填：router 只在有 schema 时才填 res.json）；
 *                  perceive 任务失败同端点重试 1 次 → 降级下一端点
 *   strictSchema   结构化输出用的严格 schema（随任务登记进 strict-schemas 注册表；对象或 () => 对象，详见那边文件头）
 *   lane           模型档位 fast | standard | deep（lanes.laneForTask 读它；旧树钉在 lanes.mjs 里的四个深档任务名回到定义里）
 *   viaText / requiresVision / pinnedLanes / openWeightsOnly   router 认的四个开关（语义见 router.mjs _taskRoute / _runTaskInner）
 *   kind           perceive（NL→结构化）| reason（结构化推理）| render（结构化→NL）——白皮书附录 A 的分类，只作记录
 *   description / tier / legacy   只作记录
 *   pool / hand / batch   Gedo 世界的花销池与出牌（registerTasks 那条命名空间入口沿用的校验，见下）
 *
 * 不认的键直接抛：旧树靠「没登记的 id 静默退到 primary、没 schema 就不填 json」吃过亏（llm-task-registry.test 的由来），
 * 写错键名同样静默——`maxTokens` 写在顶层而不是 options 里，任务就按 provider 缺省跑。
 *
 *   GEDO_SOVEREIGN_MODE=1 → 全部任务只允许本地端点（断供演习 / 自托管模式）
 */

import Ajv from 'ajv/dist/2020.js';
import { assertStrictSchema, hasStrictSchema, registerStrictSchema, _unregisterStrictSchemas } from './strict-schemas.mjs';

const ajv = new Ajv({ allErrors: true, strict: false });

const KINDS = Object.freeze(['perceive', 'reason', 'render']);
const LANES = Object.freeze(['fast', 'standard', 'deep']);
const ALLOWED_KEYS = Object.freeze([
  'kind', 'description', 'route', 'options', 'outputSchema', 'strictSchema', 'lane',
  'viaText', 'requiresVision', 'pinnedLanes', 'openWeightsOnly', 'tier', 'legacy',
  'pool', 'hand', 'batch',
  'gate',   // Gedo 世界经 registerTasks 登记的任务带的闸（world/engine/src/earth/tasks.mjs）；内核不读它，只放行
  'own_model',   // Gedo 世界：这个任务可以用你自己的模型跑；内核不读它，只放行
]);
const MODULE_RE = /^[a-z][a-z0-9_-]*$/;
const NS_RE = /^[a-z][a-z0-9_]*$/;

const REGISTERED = new Map();   // id → Object.freeze({ ...def, owner })
const validators = {};          // id → ajv 校验器（登记时编好：登记了却没编等于没登记）

/** defs 两种写法都收：对象表 { id: def } 或数组 [{ id | name, ...def }]。回 [id, def] 列表。 */
function entriesOf(defs, where) {
  if (Array.isArray(defs)) {
    return defs.map((item, i) => {
      if (!item || typeof item !== 'object') throw new Error(`${where}: defs[${i}] must be an object`);
      const { id, name, ...def } = item;
      const key = id ?? name;
      if (typeof key !== 'string' || !key.trim()) throw new Error(`${where}: defs[${i}] needs an id`);
      return [key, def];
    });
  }
  if (!defs || typeof defs !== 'object') throw new Error(`${where}: defs must be an object map { id: def } or an array`);
  return Object.entries(defs);
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isStringList = (v) => Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && s.trim());

/** 一条定义的形状校验（不写注册表）。 */
function validateDef(id, task, where, extraKeys = []) {
  const bad = (msg) => new Error(`${where}: "${id}" ${msg}`);
  if (typeof id !== 'string' || !id.trim()) throw new Error(`${where}: task id must be a non-empty string`);
  if (!isPlainObject(task)) throw bad('must be an object');
  const allowed = extraKeys.length ? [...ALLOWED_KEYS, ...extraKeys] : ALLOWED_KEYS;
  const unknown = Object.keys(task).filter((k) => !allowed.includes(k));
  if (unknown.length) throw bad(`has unknown key(s) ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
  if (!KINDS.includes(task.kind)) throw bad('needs kind perceive | reason | render');
  if (task.route != null && !isStringList(task.route)) throw bad('route must be a non-empty array of lane names');
  if (task.options != null && !isPlainObject(task.options)) throw bad('options must be an object');
  if (task.options?.json === true && !task.outputSchema) throw bad('asks for JSON but has no outputSchema');
  if (task.outputSchema != null) {
    if (!isPlainObject(task.outputSchema)) throw bad('outputSchema must be a JSON schema object');
    try { ajv.compile(task.outputSchema); } catch (e) { throw bad(`has an outputSchema ajv cannot compile (${e?.message || e})`); }
  }
  if (task.strictSchema != null) {
    if (typeof task.strictSchema !== 'function') assertStrictSchema(task.strictSchema, `${where}: "${id}" strictSchema`);
    if (hasStrictSchema(id)) throw bad('already has a strict schema registered under its name');
  }
  if (task.lane != null && !LANES.includes(task.lane)) throw bad(`has unknown lane "${task.lane}"`);
  if (task.pinnedLanes != null && !isStringList(task.pinnedLanes)) throw bad('pinnedLanes must be a non-empty array of lane names');
  for (const k of ['viaText', 'requiresVision', 'openWeightsOnly']) {
    if (task[k] != null && typeof task[k] !== 'boolean') throw bad(`${k} must be a boolean`);
  }
  for (const k of ['description', 'tier', 'legacy']) {
    if (task[k] != null && typeof task[k] !== 'string') throw bad(`${k} must be a string`);
  }
  // 花销池（Gedo 分身世界的两个保险丝）：you＝你点的事，ambient＝没人点也在花的日常；缺省 you
  if (task.pool != null && task.pool !== 'you' && task.pool !== 'ambient') throw bad(`has unknown pool "${task.pool}"`);
  // 路口出牌（hand: true）：host.llm 给它的输出盖戳，判官只认盖过戳的牌；只有出 JSON 的任务才盖得了
  if (task.hand != null && (task.hand !== true || task.options?.json !== true)) throw bad('hand must be true and the task must answer JSON');
  // 走得了 Batch（batch: true）：没人等着的活。只给「你点的」池：日常池顶到要按梯子降级，那套不认「交了还没回来」
  if (task.batch != null && (task.batch !== true || task.pool === 'ambient')) throw bad('batch must be true and only for the "you" pool');
}

/** 全部校验过再写：一张表里有一条坏的，整张不登记。 */
function commit(entries, owner, where, extraKeys = []) {
  const seen = new Set();
  for (const [id, task] of entries) {
    if (seen.has(id)) throw new Error(`${where}: "${id}" appears twice in the same table`);
    seen.add(id);
    if (REGISTERED.has(id)) throw new Error(`${where}: "${id}" is already registered by ${REGISTERED.get(id).owner}`);
    validateDef(id, task, where, extraKeys);
  }
  for (const [id, task] of entries) {
    const { strictSchema, ...rest } = task;
    if (task.outputSchema) validators[id] = ajv.compile(task.outputSchema);
    if (strictSchema != null) registerStrictSchema(id, strictSchema, { by: owner });
    REGISTERED.set(id, Object.freeze({ ...rest, owner }));
  }
  return entries.map(([id]) => id);
}

/**
 * 各模块 llm-tasks.mjs 的登记口（组合根起动时按 manifest.llmTasks 调）。
 * @param {string} module 模块名（owner）
 * @param {object|Array} defs 任务定义：{ id: def } 或 [{ id, ...def }]
 * @returns {string[]} 登记进去的 id
 */
export function registerLlmTasks(module, defs) {
  const where = 'registerLlmTasks';
  if (!MODULE_RE.test(String(module || ''))) throw new Error(`${where}: bad module name "${module}"`);
  return commit(entriesOf(defs, where), module, where);
}

/**
 * 命名空间登记（Gedo 分身世界 W0p-H，方案 §17.2 第 6 面）：世界任务与 schema 由 cloud 在启动时登记，
 * id 必须落在 `${ns}.` 下，owner 缺省 ns（loader 传 world_id，host.llm 只放行本世界登记过的任务）。
 * extraKeys：调用方自己认得、内核不解释的附加键（世界装载器在测试里给夹具假模型的 fixture_* 键）；
 * 只开在这个命名空间口上，模块口 registerLlmTasks 不放任何未知键。
 */
export function registerTasks(ns, tasks, { owner = ns, extraKeys = [] } = {}) {
  const where = 'registerTasks';
  if (!NS_RE.test(String(ns || ''))) throw new Error(`${where}: bad namespace "${ns}"`);
  if (!tasks || typeof tasks !== 'object') throw new Error(`${where}: tasks must be an object`);
  if (!Array.isArray(extraKeys) || extraKeys.some((k) => typeof k !== 'string' || !k.trim())) throw new Error(`${where}: extraKeys must be an array of key names`);
  const entries = entriesOf(tasks, where);
  for (const [id] of entries) {
    if (!id.startsWith(`${ns}.`)) throw new Error(`${where}: "${id}" is outside namespace "${ns}."`);
  }
  return commit(entries, owner, where, extraKeys);
}

/** 这个任务是谁登记的（没登记回 null）。host.llm 用它把世界关在自己的任务里。 */
export function taskOwner(taskId) {
  return REGISTERED.get(taskId)?.owner ?? null;
}

/** 测试用：撤掉某个 owner 登记的全部任务（连带它们的严格 schema）。 */
export function _unregisterTasks(owner) {
  for (const [id, task] of REGISTERED) {
    if (task.owner === owner) { REGISTERED.delete(id); delete validators[id]; }
  }
  _unregisterStrictSchemas(owner);
}

export function getTask(taskId) {
  return REGISTERED.get(taskId) ?? null;
}

/** 全部已登记的任务（带 id 与 owner），按登记顺序。 */
export function listTasks() {
  return Array.from(REGISTERED, ([id, task]) => ({ id, ...task }));
}

/** 任务路由解析：env 覆盖 > 注册表 > primary */
export function resolveRoute(taskId) {
  const envKey = `TASK_ROUTE_${taskId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
  const fromEnv = process.env[envKey];
  if (fromEnv) return fromEnv.split(',').map(s => s.trim()).filter(Boolean);
  return getTask(taskId)?.route || ['primary'];
}

export function validateTaskOutput(taskId, doc) {
  const fn = validators[taskId];
  if (!fn) return { ok: true };
  if (fn(doc)) return { ok: true };
  return {
    ok: false,
    errors: (fn.errors || []).map(e => `${e.instancePath || '/'} ${e.message}`).join('; '),
  };
}

/** 宽容 JSON 解析：剥 think 段 / 剥代码围栏 / 退而取首尾大括号子串 */
export function parseJsonLoose(text) {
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

/** 断供演习 / 自托管模式：只允许本地端点 */
export function isSovereignMode() {
  return ['1', 'true', 'on', 'yes'].includes(
    String(process.env.GEDO_SOVEREIGN_MODE || '').toLowerCase(),
  );
}

export default { getTask, listTasks, registerLlmTasks, registerTasks, taskOwner, resolveRoute, validateTaskOutput, parseJsonLoose, isSovereignMode };
