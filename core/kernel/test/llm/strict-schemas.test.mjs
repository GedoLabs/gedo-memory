// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 严格 schema 注册表（只有机制）：登记 / 取回 / 重名即炸 / 没登记报清楚；登记时按 API 上限与 SDK 转换器不动点硬挡；
 * 登记后用 ajv 校验输出通过 / 不过；函数形式按开关换 schema。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  strict, schemaComplexity, assertStrictSchema, registerStrictSchema, hasStrictSchema, listStrictSchemas, strictSchemaFor,
  requireStrictSchema, validateStrictOutput, _unregisterStrictSchemas, STRICT_SCHEMA_LIMITS, STRICT_SCHEMA_BUDGET,
} from '../../llm/strict-schemas.mjs';

const { str, num, bool, arr, nullable, obj } = strict;

const RERANK = obj({ order: arr({ type: 'integer' }) });
const ITEM = obj({
  kind: str('memory|todo'), content: str(), confidence: num('0.0-1.0'), done: bool(),
  due_date: nullable(str('YYYY-MM-DD')), tags: arr(str()),
  entity_name: str('仅 kind=entity_fact'),
}, ['kind', 'content', 'confidence', 'done', 'due_date', 'tags']);
const EXTRACT = obj({ should_extract: bool(), extractions: arr(ITEM) });

test('schemaComplexity 按 API 口径数：union 参数与可选参数（嵌套都算）', () => {
  assert.deepEqual(schemaComplexity(RERANK), { unions: 0, optional: 0 });
  assert.deepEqual(schemaComplexity(EXTRACT), { unions: 1, optional: 1 });
  assert.ok(STRICT_SCHEMA_BUDGET.optional <= STRICT_SCHEMA_LIMITS.optional);
});

test('登记 → 取回 → 校验输出通过 / 不过；列表带登记者', () => {
  registerStrictSchema('t.rerank', RERANK, { by: 'memory' });
  assert.equal(hasStrictSchema('t.rerank'), true);
  assert.equal(strictSchemaFor('t.rerank'), RERANK);
  assert.equal(requireStrictSchema('t.rerank'), RERANK);
  assert.deepEqual(listStrictSchemas().filter((x) => x.name === 't.rerank'), [{ name: 't.rerank', by: 'memory' }]);
  assert.deepEqual(validateStrictOutput('t.rerank', { order: [2, 0, 1] }), { ok: true });
  const bad = validateStrictOutput('t.rerank', { order: ['a'], extra: 1 });
  assert.equal(bad.ok, false);
  assert.match(bad.errors, /must be integer/);
  assert.match(bad.errors, /must NOT have additional properties/);
  _unregisterStrictSchemas('memory');
  assert.equal(hasStrictSchema('t.rerank'), false);
});

test('重名即炸（报出先前的登记者）；没登记：strictSchemaFor 回 null、requireStrictSchema / validateStrictOutput 报清楚的错', () => {
  registerStrictSchema('t.dup', RERANK, { by: 'a' });
  assert.throws(() => registerStrictSchema('t.dup', EXTRACT, { by: 'b' }), /"t\.dup" is already registered by a/);
  assert.equal(strictSchemaFor('t.dup'), RERANK, 'the first registration stays');
  _unregisterStrictSchemas('a');
  assert.equal(strictSchemaFor('t.missing'), null);
  assert.throws(() => requireStrictSchema('t.missing'), /no strict schema registered for "t\.missing".*llm-tasks\.mjs/);
  assert.throws(() => validateStrictOutput('t.missing', {}), /no strict schema registered/);
  assert.throws(() => registerStrictSchema('', RERANK), /non-empty string/);
});

test('登记时硬挡：顶层不是对象、对象没关 additionalProperties、超 API 上限、SDK 转换器会折掉关键字', () => {
  assert.throws(() => assertStrictSchema({ type: 'string' }, 'x'), /type "object" at the top level/);
  assert.throws(() => assertStrictSchema(arr(str()), 'x'), /type "object"/);
  assert.throws(() => assertStrictSchema({ type: 'object', properties: { a: str() }, required: ['a'] }, 'x'), /object at \$ must set additionalProperties: false/);
  assert.throws(() => assertStrictSchema(obj({ inner: { type: 'object', properties: { b: str() }, required: ['b'] } }), 'x'), /object at \$\.inner must set additionalProperties/);
  const manyOptional = obj(Object.fromEntries(Array.from({ length: STRICT_SCHEMA_LIMITS.optional + 1 }, (_, i) => [`k${i}`, str()])), []);
  assert.throws(() => assertStrictSchema(manyOptional, 'x'), /optional parameters exceed the API limit \(24\)/);
  const manyUnions = obj(Object.fromEntries(Array.from({ length: STRICT_SCHEMA_LIMITS.unions + 1 }, (_, i) => [`k${i}`, nullable(str())])));
  assert.throws(() => assertStrictSchema(manyUnions, 'x'), /union types exceed the API limit \(16\)/);
  // minimum 会被转换器折进 description → 不是不动点 → 拒
  assert.throws(() => registerStrictSchema('t.min', obj({ a: { type: 'integer', minimum: 1 } }), { by: 'z' }), /transformer would alter it/);
  // 没有 type 的 enum：转换器直接拒
  assert.throws(() => registerStrictSchema('t.enum', obj({ w: { enum: ['A', 'B'] } }), { by: 'z' }), /transformer rejected it/);
  assert.equal(hasStrictSchema('t.min'), false);
  // 只用认得的关键字：不动点，登记成功
  assert.equal(assertStrictSchema(EXTRACT, 'x'), EXTRACT);
});

test('函数形式：每次取时调用，按开关换 schema；回 null = 这次不走结构化输出；给回的对象也要过检', () => {
  let v2 = false;
  const V1 = obj({ a: str() });
  const V2 = obj({ a: str(), b: str() });
  let declined = false;
  registerStrictSchema('t.toggle', () => (declined ? null : (v2 ? V2 : V1)), { by: 'toggle' });
  assert.equal(strictSchemaFor('t.toggle'), V1);
  v2 = true;
  assert.equal(strictSchemaFor('t.toggle'), V2);
  assert.deepEqual(validateStrictOutput('t.toggle', { a: 'x', b: 'y' }), { ok: true });
  assert.equal(validateStrictOutput('t.toggle', { a: 'x' }).ok, false);
  declined = true;
  assert.equal(strictSchemaFor('t.toggle'), null);
  assert.throws(() => requireStrictSchema('t.toggle'), /resolved to null/);
  registerStrictSchema('t.badfn', () => ({ type: 'string' }), { by: 'toggle' });
  assert.throws(() => strictSchemaFor('t.badfn'), /type "object" at the top level/);
  _unregisterStrictSchemas('toggle');
});
