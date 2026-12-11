// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 任务注册表只剩机制：registerLlmTasks / registerTasks 登记（重名即炸、整张不留半张、形状校验），getTask / listTasks / taskOwner 取回，
 * resolveRoute 的 env 覆盖，validateTaskOutput，parseJsonLoose，laneForTask 从定义读 lane，strictSchema 随任务登记。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  registerLlmTasks, registerTasks, getTask, listTasks, taskOwner, resolveRoute, validateTaskOutput, parseJsonLoose, isSovereignMode, _unregisterTasks,
} from '../../llm/tasks.mjs';
import { laneForTask } from '../../llm/lanes.mjs';
import { strictSchemaFor, hasStrictSchema, strict } from '../../llm/strict-schemas.mjs';

const EXTRACT = { type: 'object', required: ['extractions'], properties: { extractions: { type: 'array' } } };

test('登记 → 取回：对象表与数组两种写法；owner、冻结、listTasks、taskOwner', () => {
  const ids = registerLlmTasks('t_memory', {
    'memory.extract': { kind: 'perceive', description: 'x', route: ['cheap', 'primary', 'gedo'], options: { temperature: 0.3, json: true, maxTokens: 1400 }, outputSchema: EXTRACT, tier: 'free' },
    'memory.compress': { kind: 'perceive', route: ['cheap', 'primary', 'gedo'], options: { maxTokens: 400, noThink: true } },
  });
  assert.deepEqual(ids, ['memory.extract', 'memory.compress']);
  registerLlmTasks('t_chat', [
    { id: 'conversation.title', kind: 'render', route: ['cheap', 'primary', 'gedo'], options: { temperature: 0.3, maxTokens: 50, noThink: true } },
    { name: 'chat.companion', kind: 'render', route: ['primary'], legacy: 'chat.companion' },
  ]);
  const t = getTask('memory.extract');
  assert.equal(t.owner, 't_memory');
  assert.deepEqual(t.route, ['cheap', 'primary', 'gedo']);
  assert.ok(Object.isFrozen(t));
  assert.equal(taskOwner('conversation.title'), 't_chat');
  assert.equal(taskOwner('chat.companion'), 't_chat');
  assert.equal(taskOwner('nope'), null);
  assert.equal(getTask('nope'), null);
  const listed = listTasks().filter((x) => x.owner === 't_memory' || x.owner === 't_chat').map((x) => x.id);
  assert.deepEqual(listed, ['memory.extract', 'memory.compress', 'conversation.title', 'chat.companion']);
  _unregisterTasks('t_memory'); _unregisterTasks('t_chat');
  assert.equal(getTask('memory.extract'), null);
});

test('重名即炸：同一张表里两次、跨模块；一张表里有一条坏的整张不登记', () => {
  registerLlmTasks('t_a', { 'a.one': { kind: 'render' } });
  assert.throws(() => registerLlmTasks('t_b', { 'a.one': { kind: 'render' } }), /"a\.one" is already registered by t_a/);
  assert.throws(() => registerLlmTasks('t_b', [{ id: 'b.x', kind: 'render' }, { id: 'b.x', kind: 'reason' }]), /appears twice/);
  assert.throws(() => registerLlmTasks('t_b', { 'b.good': { kind: 'render' }, 'b.bad': { kind: 'nope' } }), /"b\.bad" needs kind/);
  assert.equal(getTask('b.good'), null, 'the good row must not be registered when the table has a bad one');
  _unregisterTasks('t_a');
});

test('形状校验：不认的键、json 没 schema、坏 lane、route 不是数组、schema 编不过、模块名', () => {
  const bad = (defs, re) => assert.throws(() => registerLlmTasks('t_shape', defs), re);
  bad({ 'x.a': { kind: 'render', maxTokens: 50 } }, /unknown key\(s\) maxTokens/);
  bad({ 'x.a': { kind: 'render', module: 'avatar', output: 'json' } }, /unknown key\(s\) module, output/);
  bad({ 'x.a': { kind: 'perceive', options: { json: true } } }, /asks for JSON but has no outputSchema/);
  bad({ 'x.a': { kind: 'render', lane: 'cheap' } }, /unknown lane "cheap"/);
  bad({ 'x.a': { kind: 'render', route: 'primary' } }, /route must be a non-empty array/);
  bad({ 'x.a': { kind: 'render', route: [] } }, /route must be a non-empty array/);
  bad({ 'x.a': { kind: 'perceive', options: { json: true }, outputSchema: { type: 'nonsense' } } }, /ajv cannot compile/);
  bad({ 'x.a': { kind: 'render', viaText: 'yes' } }, /viaText must be a boolean/);
  bad({ 'x.a': { kind: 'render', pinnedLanes: [] } }, /pinnedLanes must be a non-empty array/);
  bad({ 'x.a': 'not an object' }, /must be an object/);
  bad([{ kind: 'render' }], /needs an id/);
  assert.throws(() => registerLlmTasks('Bad Module', { 'x.a': { kind: 'render' } }), /bad module name/);
  assert.throws(() => registerLlmTasks('t_shape', 'nope'), /defs must be an object map/);
  assert.equal(getTask('x.a'), null);
});

test('validateTaskOutput 按登记的 outputSchema 校验；没登记的放行；resolveRoute 认 env 覆盖、没登记退到 primary', () => {
  registerLlmTasks('t_val', { 'val.extract': { kind: 'perceive', route: ['cheap', 'primary'], options: { json: true }, outputSchema: EXTRACT } });
  assert.deepEqual(validateTaskOutput('val.extract', { extractions: [] }), { ok: true });
  const r = validateTaskOutput('val.extract', { nope: 1 });
  assert.equal(r.ok, false);
  assert.match(r.errors, /required property 'extractions'/);
  assert.deepEqual(validateTaskOutput('not.registered', { anything: 1 }), { ok: true });
  assert.deepEqual(resolveRoute('val.extract'), ['cheap', 'primary']);
  assert.deepEqual(resolveRoute('not.registered'), ['primary']);
  const saved = process.env.TASK_ROUTE_VAL_EXTRACT;
  try {
    process.env.TASK_ROUTE_VAL_EXTRACT = ' gedo, primary ,';
    assert.deepEqual(resolveRoute('val.extract'), ['gedo', 'primary']);
  } finally {
    if (saved === undefined) delete process.env.TASK_ROUTE_VAL_EXTRACT; else process.env.TASK_ROUTE_VAL_EXTRACT = saved;
  }
  _unregisterTasks('t_val');
  assert.deepEqual(validateTaskOutput('val.extract', { nope: 1 }), { ok: true }, 'validator goes away with the task');
});

test('registerTasks（世界的命名空间入口）：id 必须落在 ns 下；pool / hand / batch 的三条规矩；owner 可指定', () => {
  assert.throws(() => registerTasks('world', { 'other.x': { kind: 'render' } }), /outside namespace "world\."/);
  assert.throws(() => registerTasks('World', {}), /bad namespace/);
  assert.throws(() => registerTasks('world', { 'world.x': { kind: 'render', pool: 'free' } }), /unknown pool/);
  assert.throws(() => registerTasks('world', { 'world.x': { kind: 'render', hand: true } }), /hand must be true and the task must answer JSON/);
  assert.throws(() => registerTasks('world', { 'world.x': { kind: 'render', batch: true, pool: 'ambient' } }), /batch must be true and only for the "you" pool/);
  registerTasks('world', { 'world.judge': { kind: 'perceive', options: { json: true }, outputSchema: { type: 'object' }, hand: true, pool: 'you', batch: true, lane: 'deep' } }, { owner: 'w_earth' });
  assert.equal(taskOwner('world.judge'), 'w_earth');
  assert.equal(getTask('world.judge').hand, true);
  _unregisterTasks('w_earth');
});

test('laneForTask 只从定义读：deep / fast 照给，standard 与没登记回 null（旧树钉死的四个深档任务名回到定义里）', () => {
  registerLlmTasks('t_lane', {
    'plan.goal': { kind: 'reason', route: ['primary'], lane: 'deep' },
    'ack.line': { kind: 'render', lane: 'fast' },
    'plain.one': { kind: 'render', lane: 'standard' },
  });
  assert.equal(laneForTask('plan.goal'), 'deep');
  assert.equal(laneForTask('ack.line'), 'fast');
  assert.equal(laneForTask('plain.one'), null);
  assert.equal(laneForTask('review.generate'), null, 'no business task names baked into the kernel any more');
  assert.equal(laneForTask(undefined), null);
  _unregisterTasks('t_lane');
});

test('strictSchema 随任务登记进严格 schema 注册表，撤任务连带撤 schema；同名已有 schema 则整张拒绝', () => {
  const schema = strict.obj({ order: strict.arr({ type: 'integer' }) });
  registerLlmTasks('t_strict', { 'rerank.one': { kind: 'perceive', options: { json: true }, outputSchema: { type: 'object' }, strictSchema: schema } });
  assert.equal(strictSchemaFor('rerank.one'), schema);
  assert.equal(getTask('rerank.one').strictSchema, undefined, 'the schema lives in strict-schemas, not on the task row');
  assert.throws(() => registerLlmTasks('t_strict2', { 'rerank.one': { kind: 'perceive', strictSchema: schema } }), /already registered/);
  _unregisterTasks('t_strict');
  assert.equal(hasStrictSchema('rerank.one'), false);
  // 另一个任务想用同一个名字登记 schema，但那个名字下已经有 schema：拒绝
  registerLlmTasks('t_strict3', { 'other.task': { kind: 'render', strictSchema: schema } });
  assert.throws(() => registerLlmTasks('t_strict4', { 'other.task2': { kind: 'render', strictSchema: { type: 'string' } } }), /must have type "object"/);
  _unregisterTasks('t_strict3');
});

test('parseJsonLoose：剥 think、剥围栏、取首尾花括号 / 方括号、空内容抛', () => {
  assert.deepEqual(parseJsonLoose('<think>hmm</think>```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonLoose('here: [1,2,3] done'), [1, 2, 3]);
  assert.deepEqual(parseJsonLoose('x {"a":{"b":2}} y'), { a: { b: 2 } });
  assert.throws(() => parseJsonLoose(''), /empty content/);
  assert.throws(() => parseJsonLoose('no json at all'), /no JSON value found/);
});

test('isSovereignMode 认 1 / true / on / yes', () => {
  const saved = process.env.GEDO_SOVEREIGN_MODE;
  try {
    delete process.env.GEDO_SOVEREIGN_MODE; assert.equal(isSovereignMode(), false);
    process.env.GEDO_SOVEREIGN_MODE = 'on'; assert.equal(isSovereignMode(), true);
    process.env.GEDO_SOVEREIGN_MODE = '0'; assert.equal(isSovereignMode(), false);
  } finally {
    if (saved === undefined) delete process.env.GEDO_SOVEREIGN_MODE; else process.env.GEDO_SOVEREIGN_MODE = saved;
  }
});
