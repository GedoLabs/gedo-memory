// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 结构化输出用的严格 schema（evals/memory-bench/ASSESSMENT.md §9.3 E5）——只给声明 supportsStructuredOutput() 的车道用（今天只有 claude_fast）。
 *
 * 这里只有**机制**（方案 §2.2 ②「严格 schema 随任务定义自带」）：登记口、按任务名取、复杂度计数、ajv 校验、几个拼 schema 的小工具。
 * 业务 schema（旧树的 MEMORY_EXTRACT_STRICT / MEMORY_REVIEW_STRICT / *_V2 / MEMORY_RERANK_STRICT、STRUCTURED_SKIPPED 的那条说明）
 * 回到各模块的 llm-tasks.mjs：任务定义带 `strictSchema`（registerLlmTasks 顺手登记），或直接 `registerStrictSchema(name, schema)`。
 * 整理器 v2 那种「按开关换 schema」写成函数形式 `registerStrictSchema('memory.extract', () => v2 ? X : Y)`，router 每次调用时取。
 *
 * tasks.mjs 里的 `outputSchema` 只挡顶层形状（防碎 JSON / 跑题），字段级防御留给各服务的 normalize。
 * 结构化输出要的是另一种东西：**每个对象 `additionalProperties: false`，且必须把字段列全**——
 * 列漏一个，模型就**生成不出**那个字段，比今天（提示里要、模型照给、宽容解析收下）更糟，而且是静默的。
 * 所以业务侧要逐字段对着提示词里的 JSON 模板写，并用测试把模板里的每个键都对一遍。
 *
 * 只用 SDK 自己的转换器认得的关键字（@anthropic-ai/sdk lib/transform-json-schema）：type / anyOf / properties /
 * required / additionalProperties:false / items / description。enum、min/max、长度、pattern 都不放——
 * 转换器会把它们折进 description，等于不约束；取值范围写在 description 里给模型看，钳制仍由 normalize 做。
 * 登记时断言转换器对这份 schema 是不动点（转换前后一样），也就是说没有哪个关键字被悄悄丢掉。
 *
 * **API 的复杂度上限（10-21 对 claude-haiku-5-5 实测，第一版三份全被 400 打回）**：
 *   · 带 union（anyOf / type 数组）的参数 ≤ 16 ——「too many parameters with union types … (limit: 16)」
 *   · 可选参数（不在 required 里的）≤ 24 ——「too many optional parameters … (limit: 24)」
 *   · 两条都没超也可能被拒：17 个可选参数时「Schema is too complex」，复盘带上 goal / task 信号时
 *     「The compiled grammar is too large」。可选参数是语法编译的大头；实测 9 个可选能编译（首次 22 秒），
 *     4 个可选首次约 3–11 秒、之后约 2 秒（编译结果被缓存）。
 * 计数跨整份 schema（嵌套对象里的也算）。被 400 打回的 schema 会让这条车道上的**每一次**调用都静默掉到
 * 下一条车道，所以登记时按 STRICT_SCHEMA_LIMITS 硬挡（超了直接抛，不等线上 400）；STRICT_SCHEMA_BUDGET 是本仓自己守的
 * 预算（可选参数取实测能编译的最大值），业务侧的测试拿它钉自己的 schema。
 */

import Ajv from 'ajv/dist/2020.js';
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema.mjs';

/** API 明说的上限，与本仓自己守的预算（可选参数取实测能编译的最大值，见文件头）。 */
export const STRICT_SCHEMA_LIMITS = Object.freeze({ unions: 16, optional: 24 });
export const STRICT_SCHEMA_BUDGET = Object.freeze({ unions: 16, optional: 9 });

const str = (description) => (description ? { type: 'string', description } : { type: 'string' });
const num = (description) => (description ? { type: 'number', description } : { type: 'number' });
const bool = () => ({ type: 'boolean' });
const arr = (items) => ({ type: 'array', items });
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });

/** 拼严格 schema 的小工具（旧树各业务 schema 就是用这几个拼的）：obj 缺省全必填、additionalProperties:false。 */
export const strict = Object.freeze({ str, num, bool, arr, nullable, obj });

/**
 * 一份 schema 按 API 的口径数一遍：带 union 的参数几个、可选参数几个（嵌套的都算）。
 * @returns {{ unions: number, optional: number }}
 */
export function schemaComplexity(schema) {
  const out = { unions: 0, optional: 0 };
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.anyOf)) node.anyOf.forEach(walk);
    if (node.items) walk(node.items);
    if (node.type === 'object' && node.properties) {
      const required = new Set(node.required || []);
      for (const [key, prop] of Object.entries(node.properties)) {
        if (!required.has(key)) out.optional += 1;
        if (Array.isArray(prop.anyOf) || Array.isArray(prop.type)) out.unions += 1;
        walk(prop);
      }
    }
  };
  walk(schema);
  return out;
}

/** 键序无关的深比较（转换器会重建对象，键序不作数）。 */
function deepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  const ka = Object.keys(a); const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
}

/** 每个对象节点都要 additionalProperties:false（否则「列全字段」这条就守不住）；回第一个违规的路径。 */
function firstOpenObject(node, path = '$') {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'object' && node.properties) {
    if (node.additionalProperties !== false) return path;
    for (const [k, p] of Object.entries(node.properties)) { const hit = firstOpenObject(p, `${path}.${k}`); if (hit) return hit; }
  }
  if (node.items) { const hit = firstOpenObject(node.items, `${path}[]`); if (hit) return hit; }
  if (Array.isArray(node.anyOf)) for (const [i, p] of node.anyOf.entries()) { const hit = firstOpenObject(p, `${path}|${i}`); if (hit) return hit; }
  return null;
}

/**
 * 一份严格 schema 合不合格：顶层是对象、每个对象 additionalProperties:false、复杂度在 API 上限内、转换器不动点。
 * 不合格就抛（信息里带名字与原因）；合格原样返回。
 */
export function assertStrictSchema(schema, name = 'strict schema') {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error(`${name}: strict schema must be an object schema`);
  if (schema.type !== 'object') throw new Error(`${name}: strict schema must have type "object" at the top level`);
  const open = firstOpenObject(schema);
  if (open) throw new Error(`${name}: object at ${open} must set additionalProperties: false (structured output needs every field listed)`);
  const c = schemaComplexity(schema);
  if (c.unions > STRICT_SCHEMA_LIMITS.unions) throw new Error(`${name}: ${c.unions} parameters with union types exceed the API limit (${STRICT_SCHEMA_LIMITS.unions})`);
  if (c.optional > STRICT_SCHEMA_LIMITS.optional) throw new Error(`${name}: ${c.optional} optional parameters exceed the API limit (${STRICT_SCHEMA_LIMITS.optional})`);
  let transformed;
  try { transformed = transformJSONSchema(schema); } catch (e) { throw new Error(`${name}: the SDK schema transformer rejected it (${e?.message || e})`); }
  if (!deepEqual(transformed, schema)) throw new Error(`${name}: the SDK schema transformer would alter it (a keyword is being folded away — use only type / anyOf / properties / required / additionalProperties:false / items / description)`);
  return schema;
}

// ── 注册表 ────────────────────────────────────────────────────────────────────────────────────────
const REGISTERED = new Map();       // name → { schema: object | () => object, by }
const checked = new WeakSet();      // 函数形式给回的对象：验过一次就不再验
const ajv = new Ajv({ allErrors: true, strict: false });
const compiled = new WeakMap();     // schema 对象 → ajv 校验器

/**
 * 登记一份严格 schema。name 一般就是任务 id（router 按任务 id 取）；重名即抛，整表不留半张。
 * schema 可以是对象（当场校验）或 `() => object | null`（每次取时调用；回 null 表示这次不走结构化输出；给回的对象验一次）。
 */
export function registerStrictSchema(name, schema, { by = 'unknown' } = {}) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('registerStrictSchema: name must be a non-empty string');
  const prior = REGISTERED.get(name);
  if (prior) throw new Error(`registerStrictSchema: "${name}" is already registered by ${prior.by}`);
  if (typeof schema === 'function') {
    REGISTERED.set(name, { schema, by });
    return name;
  }
  assertStrictSchema(schema, `strict schema "${name}"`);
  checked.add(schema);
  REGISTERED.set(name, { schema, by });
  return name;
}

export function hasStrictSchema(name) { return REGISTERED.has(name); }
export function listStrictSchemas() { return Array.from(REGISTERED, ([name, v]) => ({ name, by: v.by })); }

/** 测试用：撤掉某个登记者的全部 schema。 */
export function _unregisterStrictSchemas(by) {
  for (const [name, v] of REGISTERED) if (v.by === by) REGISTERED.delete(name);
}

/** 任务 id → 严格 schema；没登记（或函数形式这次回 null）返回 null = 不走结构化输出。router 每次调用时取。 */
export function strictSchemaFor(name) {
  const entry = REGISTERED.get(name);
  if (!entry) return null;
  if (typeof entry.schema !== 'function') return entry.schema;
  const resolved = entry.schema();
  if (resolved == null) return null;
  if (!checked.has(resolved)) { assertStrictSchema(resolved, `strict schema "${name}"`); checked.add(resolved); }
  return resolved;
}

/** 同上，但没登记就报清楚的错（调用方明知这个任务该有严格 schema 时用）。 */
export function requireStrictSchema(name) {
  if (!REGISTERED.has(name)) throw new Error(`no strict schema registered for "${name}" (register it from the owning module's llm-tasks.mjs: task.strictSchema or registerStrictSchema)`);
  const s = strictSchemaFor(name);
  if (!s) throw new Error(`strict schema "${name}" resolved to null (its provider declined this call)`);
  return s;
}

/** 用已登记的严格 schema 校验一份输出（测试与调用方自检用）。没登记就抛。 */
export function validateStrictOutput(name, doc) {
  const schema = requireStrictSchema(name);
  let fn = compiled.get(schema);
  if (!fn) { fn = ajv.compile(schema); compiled.set(schema, fn); }
  if (fn(doc)) return { ok: true };
  return { ok: false, errors: (fn.errors || []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ') };
}

export default {
  strict, schemaComplexity, assertStrictSchema, registerStrictSchema, hasStrictSchema, listStrictSchemas, strictSchemaFor,
  requireStrictSchema, validateStrictOutput, STRICT_SCHEMA_LIMITS, STRICT_SCHEMA_BUDGET,
};
