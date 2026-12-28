// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 运行时配置（12-17，运营台开关页；core/kernel/platform/runtime-config.mjs）。
 *
 * 钉的是：
 *   · 登记表每一项都有类型、范围（数字 / 枚举）、双语说明，缺省取 `.env` 的同名变量；
 *   · 校验：类型不对、超出范围（回 min / max）、不在枚举里、名单过长、必填项清空都拒；
 *   · 读：运营台的值盖过 `.env`；删掉运营台的值回到 `.env`；快照最多缓存 RUNTIME_CONFIG_TTL_MS（≤ 60 秒），写完 invalidate 当场生效；
 *     读源出错沿用上一份快照；runtimeEnv() 是 process.env 的视图，没登记的变量原样透出；
 *   · 改：set / clear / revert（再点一次又回来）、和现在一样回 unchanged、没有上一个值回 no_previous；
 *   · 存：json 方法体按 key 覆盖、只收登记表认识的键；新树切片注册幂等；
 *   · 消费方：注册闸（requireInviteNow / openRegMaxUsersNow）、按主人开的分身电话名单、新壳名单，跟着运营台的值走。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-runtime-config-'));
process.env.GEDO_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.GEDO_DATA_DIR, { recursive: true });
const TOUCHED = ['REQUIRE_INVITE', 'OPEN_REG_MAX_USERS', 'SHELL_V3_USERS', 'FEATURE_SHELL_V3', 'PERSONA_CALL_USERS', 'FEATURE_PERSONA_CALL', 'PRIMARY_LLM', 'LLM_PROVIDER', 'TEST_MODE', 'TEST_RULES', 'TEST_RATE', 'TEST_ENDS_AT', 'TEST_REQUIRED_LIST'];
for (const k of TOUCHED) delete process.env[k];

const RC = await import('../../platform/runtime-config.mjs');
const Gate = await import('../../identity/registration-gate.mjs');
const Flags = await import('../../platform/flags.mjs');

// 业务项由用到它的一方登记（旧树 lib/ops-switches.mjs）；这里登记几条测试项把各种类型走一遍
const L = (zh, en) => ({ zh, en });
const T = { label: L('测试项', 'Test item'), help: L('只给测试用。', 'Test only.'), affects: L('没有人', 'No one') };
RC.registerRuntimeConfigItems('test', [
  { key: 'TEST_MODE', group: 'auto_ban', type: 'enum', values: ['off', 'dry_run', 'enforce'], default: 'dry_run', ...T },
  { key: 'TEST_RULES', group: 'auto_ban', type: 'enum_list', values: ['a', 'b', 'c'], default: '', ...T },
  { key: 'TEST_RATE', group: 'cost', type: 'number', min: 0, max: 1000, default: 0, ...T },
  { key: 'TEST_ENDS_AT', group: 'promo', type: 'datetime', default: '2026-12-31T23:59:59+08:00', ...T },
  { key: 'TEST_REQUIRED_LIST', group: 'rollout', type: 'list', default: 'beta', required: true, ...T },
]);

/** 一张内存表当读源（listRuntimeConfig 的形状）。 */
function memorySource() {
  const st = { runtimeConfig: [] };
  const methods = RC.runtimeConfigStoreMethods({ read: () => st, write: () => {} });
  let reads = 0;
  RC.bindRuntimeConfigSource(() => { reads += 1; return methods.listRuntimeConfig(); });
  const change = (key, action, value) => {
    const row = methods.listRuntimeConfig().find((r) => r.key === key) || null;
    const plan = RC.planRuntimeConfigChange(key, row, { action, value, reason: 'test', by: 'root' });
    if (!plan.ok) return plan;
    methods.putRuntimeConfig(plan.row);
    RC.invalidateRuntimeConfig();
    return plan;
  };
  return { st, methods, change, reads: () => reads };
}

test.afterEach(() => {
  RC.bindRuntimeConfigSource(null);
  for (const k of TOUCHED) delete process.env[k];
});

test('登记表：内核只登记自己读的几项；每一项有分组、类型、双语说明，键就是 .env 变量名', () => {
  assert.ok(RC.RUNTIME_CONFIG_TTL_MS <= 60_000, 'cache at most 60 s');
  const kernelKeys = ['REQUIRE_INVITE', 'OPEN_REG_MAX_USERS', 'SHELL_V3_USERS', 'PERSONA_CALL_USERS', 'PRIMARY_LLM', 'ANTHROPIC_MODEL', 'OPENAI_MODEL'];
  const keys = RC.runtimeConfigItems().map((i) => i.key);
  assert.deepEqual(keys.filter((k) => !k.startsWith('TEST_')), kernelKeys, 'kernel registers only what kernel code reads (no business items)');
  for (const item of RC.runtimeConfigItems()) {
    assert.equal(item.env, item.key);
    assert.ok(RC.RUNTIME_CONFIG_GROUPS.includes(item.group), `${item.key} group`);
    assert.ok(RC.RUNTIME_CONFIG_TYPES.includes(item.type), `${item.key} type`);
    for (const f of ['label', 'help', 'affects']) {
      assert.ok(item[f]?.zh && item[f]?.en, `${item.key} ${f} in both languages`);
      assert.ok(!/您|！/.test(item[f].zh), `${item.key} ${f}: 用「你」、不用感叹号`);
    }
    assert.ok(Object.isFrozen(item));
  }
});

test('登记：别的 owner 登记过的键即抛；同一 owner 再登记换成新定义；定义不合规矩即抛；登记作废快照', () => {
  assert.throws(() => RC.registerRuntimeConfigItems('intruder', [{ key: 'REQUIRE_INVITE', group: 'signup', type: 'bool', default: false, ...T }]), /already registered by kernel/);
  assert.throws(() => RC.registerRuntimeConfigItems('', [{ key: 'TEST_X', group: 'cost', type: 'bool', ...T }]), /owner required/);
  assert.throws(() => RC.registerRuntimeConfigItems('test', [{ key: 'bad-key', group: 'cost', type: 'bool', ...T }]), /bad key/);
  assert.throws(() => RC.registerRuntimeConfigItems('test', [{ key: 'TEST_X', group: 'nope', type: 'bool', ...T }]), /bad group/);
  assert.throws(() => RC.registerRuntimeConfigItems('test', [{ key: 'TEST_X', group: 'cost', type: 'int', ...T }]), /min \/ max/);
  assert.throws(() => RC.registerRuntimeConfigItems('test', [{ key: 'TEST_X', group: 'cost', type: 'enum', ...T }]), /values/);
  assert.throws(() => RC.registerRuntimeConfigItems('test', [{ key: 'TEST_X', group: 'cost', type: 'bool', label: L('x', ''), help: T.help, affects: T.affects }]), /label/);
  assert.throws(() => RC.registerRuntimeConfigItems('test', [{ key: 'TEST_X', group: 'cost', type: 'bool', ...T }, { key: 'TEST_X', group: 'cost', type: 'bool', ...T }]), /duplicate/);
  assert.equal(RC.runtimeConfigItem('TEST_X'), null, 'nothing registered from a rejected batch');
  // 先读到快照（键没登记），再登记：库里的值当场生效
  const st = { runtimeConfig: [{ key: 'TEST_LATE', active: true, value: true }] };
  RC.bindRuntimeConfigSource(() => RC.runtimeConfigStoreMethods({ read: () => st, write: () => {} }).listRuntimeConfig());
  assert.equal(RC.runtimeRaw('TEST_LATE'), undefined, 'unregistered key reads .env');
  RC.registerRuntimeConfigItems('test', [{ key: 'TEST_LATE', group: 'cost', type: 'bool', default: false, ...T }]);
  assert.equal(RC.runtimeRaw('TEST_LATE'), 'true');
  RC.registerRuntimeConfigItems('test', [{ key: 'TEST_LATE', group: 'cost', type: 'int', min: 0, max: 9, default: 0, ...T }]);
  assert.equal(RC.runtimeConfigItem('TEST_LATE').type, 'int', 'same owner re-registers');
});

test('校验：类型、范围、枚举、名单、必填', () => {
  assert.deepEqual(RC.validateRuntimeValue('REQUIRE_INVITE', true), { ok: true, value: true });
  assert.deepEqual(RC.validateRuntimeValue('REQUIRE_INVITE', 'false'), { ok: true, value: false });
  assert.equal(RC.validateRuntimeValue('REQUIRE_INVITE', 'maybe').error, 'bad_type');
  assert.deepEqual(RC.validateRuntimeValue('OPEN_REG_MAX_USERS', '250'), { ok: true, value: 250 });
  const over = RC.validateRuntimeValue('OPEN_REG_MAX_USERS', -1);
  assert.equal(over.error, 'out_of_range');
  assert.deepEqual([over.detail.min, over.detail.max], [RC.runtimeConfigItem('OPEN_REG_MAX_USERS').min, RC.runtimeConfigItem('OPEN_REG_MAX_USERS').max]);
  assert.equal(RC.validateRuntimeValue('OPEN_REG_MAX_USERS', '1.5').error, 'bad_type');
  assert.equal(RC.validateRuntimeValue('TEST_MODE', 'enforce').ok, true);
  assert.equal(RC.validateRuntimeValue('TEST_MODE', 'nuke').error, 'bad_value');
  assert.deepEqual(RC.validateRuntimeValue('TEST_RULES', 'c, a').value, 'c,a');
  assert.equal(RC.validateRuntimeValue('TEST_RULES', 'a,z').error, 'bad_value');
  assert.equal(RC.validateRuntimeValue('TEST_RATE', 1e9).error, 'out_of_range');
  assert.equal(RC.validateRuntimeValue('ANTHROPIC_MODEL', 'claude opus').error, 'bad_value');
  assert.equal(RC.validateRuntimeValue('TEST_ENDS_AT', '2026-12-31').ok, false, 'datetime needs a time zone');
  assert.equal(RC.validateRuntimeValue('TEST_ENDS_AT', '2026-12-31T23:59:59+08:00').ok, true);
  assert.deepEqual(RC.validateRuntimeValue('SHELL_V3_USERS', ' a@x.com, u1 ,, beta').value, 'a@x.com,u1,beta');
  assert.equal(RC.validateRuntimeValue('SHELL_V3_USERS', Array.from({ length: 600 }, (_, i) => `u${i}`).join(',')).error, 'too_long');
  assert.equal(RC.validateRuntimeValue('TEST_REQUIRED_LIST', '').error, 'required', 'a required list cannot be emptied');
  assert.equal(RC.validateRuntimeValue('NOPE', 1).error, 'unknown_key');
});

test('读：.env → 运营台盖过 → 删掉回到 .env；写完 invalidate 当场生效', () => {
  process.env.SHELL_V3_USERS = 'env-user';
  assert.equal(RC.runtimeRaw('SHELL_V3_USERS'), 'env-user');
  assert.equal(RC.runtimeSource('SHELL_V3_USERS'), 'env');
  const src = memorySource();
  assert.ok(src.change('SHELL_V3_USERS', 'set', 'console-user, beta').ok);
  assert.equal(RC.runtimeRaw('SHELL_V3_USERS'), 'console-user,beta');
  assert.equal(RC.runtimeSource('SHELL_V3_USERS'), 'console');
  assert.equal(RC.runtimeEnv().SHELL_V3_USERS, 'console-user,beta', 'env view sees the override');
  assert.equal(RC.runtimeEnv().PATH, process.env.PATH, 'unregistered variables pass through');
  assert.ok('SHELL_V3_USERS' in RC.runtimeEnv());
  assert.ok(src.change('SHELL_V3_USERS', 'clear').ok);
  assert.equal(RC.runtimeRaw('SHELL_V3_USERS'), 'env-user');
  assert.equal(RC.runtimeSource('SHELL_V3_USERS'), 'env');
  delete process.env.SHELL_V3_USERS;
  assert.equal(RC.runtimeSource('SHELL_V3_USERS'), 'default');
  assert.equal(RC.runtimeRaw('SHELL_V3_USERS'), undefined);
});

test('读：快照有 TTL，读源出错沿用上一份；没写进来的进程最多等一个 TTL', (t) => {
  const st = { runtimeConfig: [] };
  const methods = RC.runtimeConfigStoreMethods({ read: () => st, write: () => {} });
  let broken = false;
  let reads = 0;
  RC.bindRuntimeConfigSource(() => { reads += 1; if (broken) throw new Error('store down'); return methods.listRuntimeConfig(); });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  assert.equal(RC.runtimeRaw('TEST_MODE'), undefined);
  // 另一个进程写了（这里不 invalidate）：TTL 内还是旧的，过了 TTL 就是新的
  methods.putRuntimeConfig({ key: 'TEST_MODE', active: true, value: 'enforce', action: 'set' });
  now += 1_000;
  assert.equal(RC.runtimeRaw('TEST_MODE'), undefined);
  now += RC.RUNTIME_CONFIG_TTL_MS;
  assert.equal(RC.runtimeRaw('TEST_MODE'), 'enforce');
  const before = reads;
  RC.runtimeRaw('TEST_MODE'); RC.runtimeRaw('PRIMARY_LLM');
  assert.equal(reads, before, 'cached within TTL');
  broken = true;
  now += RC.RUNTIME_CONFIG_TTL_MS + 1;
  const warn = console.warn; console.warn = () => {};
  try { assert.equal(RC.runtimeRaw('TEST_MODE'), 'enforce', 'source error keeps the last snapshot'); } finally { console.warn = warn; }
  // 库里有坏值（类型不对）：当没设，回到 .env
  broken = false;
  st.runtimeConfig = [{ key: 'TEST_MODE', active: true, value: 'nuke' }];
  process.env.TEST_MODE = 'dry_run';
  RC.invalidateRuntimeConfig();
  assert.equal(RC.runtimeRaw('TEST_MODE'), 'dry_run');
});

test('改：set / clear / revert 往返，unchanged、no_previous', () => {
  process.env.OPEN_REG_MAX_USERS = '1000';
  const src = memorySource();
  assert.equal(src.change('OPEN_REG_MAX_USERS', 'revert').error, 'no_previous');
  assert.equal(src.change('OPEN_REG_MAX_USERS', 'clear').error, 'unchanged', 'nothing set yet');
  const a = src.change('OPEN_REG_MAX_USERS', 'set', '50');
  assert.deepEqual([a.from, a.to], [{ source: 'env', value: 1000, invalid: false }, { source: 'console', value: 50 }]);
  assert.equal(src.change('OPEN_REG_MAX_USERS', 'set', 50).error, 'unchanged');
  assert.equal(src.change('OPEN_REG_MAX_USERS', 'set', 5_000_000).error, 'out_of_range');
  src.change('OPEN_REG_MAX_USERS', 'set', '80');
  assert.equal(RC.runtimeValue('OPEN_REG_MAX_USERS'), 80);
  const back = src.change('OPEN_REG_MAX_USERS', 'revert');
  assert.deepEqual(back.to, { source: 'console', value: 50 });
  assert.equal(RC.runtimeValue('OPEN_REG_MAX_USERS'), 50);
  const again = src.change('OPEN_REG_MAX_USERS', 'revert');
  assert.deepEqual(again.to, { source: 'console', value: 80 }, 'revert twice = redo');
  src.change('OPEN_REG_MAX_USERS', 'clear');
  assert.equal(RC.runtimeSource('OPEN_REG_MAX_USERS'), 'env');
  const undo = src.change('OPEN_REG_MAX_USERS', 'revert');
  assert.deepEqual(undo.to, { source: 'console', value: 80 }, 'revert after clear brings the console value back');
  const row = src.methods.listRuntimeConfig().find((r) => r.key === 'OPEN_REG_MAX_USERS');
  assert.equal(row.set_by, 'root'); assert.equal(row.reason, 'test'); assert.equal(row.action, 'revert');
  assert.equal(RC.planRuntimeConfigChange('OPEN_REG_MAX_USERS', row, { action: 'wipe' }).error, 'bad_action');
});

test('一览：值、来源、.env 的值、运营台的值、上一个状态', () => {
  process.env.TEST_REQUIRED_LIST = 'beta';
  process.env.FEATURE_PERSONA_CALL = 'true';
  const st = { runtimeConfig: [] };
  const methods = RC.runtimeConfigStoreMethods({ read: () => st, write: () => {} });
  let rows = RC.describeRuntimeConfig({ rows: methods.listRuntimeConfig() });
  const world = rows.find((r) => r.key === 'TEST_REQUIRED_LIST');
  assert.deepEqual([world.value, world.source, world.env_value, world.env_set, world.previous], ['beta', 'env', 'beta', true, null]);
  const plan = RC.planRuntimeConfigChange('TEST_REQUIRED_LIST', null, { action: 'set', value: 'u1', by: 'root', reason: 'pilot' });
  methods.putRuntimeConfig(plan.row);
  rows = RC.describeRuntimeConfig({ rows: methods.listRuntimeConfig() });
  const w2 = rows.find((r) => r.key === 'TEST_REQUIRED_LIST');
  assert.deepEqual([w2.value, w2.source, w2.console_value, w2.set_by, w2.reason], ['u1', 'console', 'u1', 'root', 'pilot']);
  assert.deepEqual(w2.previous, { source: 'env', value: 'beta', invalid: false, active: false });
  const call = rows.find((r) => r.key === 'PERSONA_CALL_USERS');
  assert.equal(call.companion, 'FEATURE_PERSONA_CALL');
  assert.equal(call.companion_on, true, 'global flag on: the list has no effect');
  const inv = RC.describeRuntimeConfig({ rows: [], env: { TEST_MODE: 'nuke' } }).find((r) => r.key === 'TEST_MODE');
  assert.equal(inv.env_invalid, true);
});

test('存：json 方法体按 key 覆盖、不认识的键拒；新树切片注册幂等', () => {
  const st = {};
  const m = RC.runtimeConfigStoreMethods({ read: () => st, write: () => {} });
  m.putRuntimeConfig({ key: 'TEST_MODE', active: true, value: 'dry_run', action: 'set' });
  m.putRuntimeConfig({ key: 'TEST_MODE', active: true, value: 'enforce', previous: { active: true, value: 'dry_run', junk: 1 }, action: 'set' });
  assert.equal(st.runtimeConfig.length, 1);
  assert.deepEqual(st.runtimeConfig[0].previous, { active: true, value: 'dry_run' });
  assert.throws(() => m.putRuntimeConfig({ key: 'JWT_SECRET', active: true, value: 'x' }), /unknown key/);
  const slices = [];
  const engine = { registeredSlices: () => slices, registerStoreSlice: (name, def) => { slices.push(name); assert.deepEqual(def.collections, {}, 'collection belongs to ops'); assert.equal(def.raw, true); } };
  assert.equal(RC.registerRuntimeConfigStoreSlice(engine), true);
  assert.equal(RC.registerRuntimeConfigStoreSlice(engine), false);
});

test('消费方：注册闸、按主人开的分身电话、新壳名单跟着运营台的值走', () => {
  process.env.REQUIRE_INVITE = 'false';
  process.env.OPEN_REG_MAX_USERS = '1000';
  const src = memorySource();
  assert.equal(Gate.requireInviteNow(), false);
  assert.equal(Gate.openRegMaxUsersNow(), 1000);
  src.change('REQUIRE_INVITE', 'set', true);
  src.change('OPEN_REG_MAX_USERS', 'set', 10);
  assert.equal(Gate.requireInviteNow(), true);
  assert.equal(Gate.openRegMaxUsersNow(), 10);
  const gate = Gate.createInviteRequired({ store: { registrationStats: () => ({ consumed: 0 }), emailHoldsSpot: () => false } });
  assert.equal(gate('a@x.com'), true, 'invite-only switched on from the console');
  src.change('REQUIRE_INVITE', 'clear');
  assert.equal(Gate.requireInviteNow(), false);

  assert.equal(Flags.isEnabled('FEATURE_PERSONA_CALL', 'owner-1'), false);
  src.change('PERSONA_CALL_USERS', 'set', 'owner-1');
  assert.equal(Flags.isEnabled('FEATURE_PERSONA_CALL', 'owner-1'), true);
  assert.equal(Flags.isEnabled('FEATURE_PERSONA_CALL', 'owner-2'), false);
  assert.equal(Flags.isEnabled('FEATURE_PERSONA_CALL'), false, 'no user: list does not apply');
  // 全站开关 FEATURE_PERSONA_CALL 本身照旧起动时读一次（ENV_FLAGS），不在开关页；运营台只管按主人开的名单

  process.env.SHELL_V3_USERS = '';
  assert.equal(Flags.shellV3For({ id: 'u7' }), false);
  src.change('SHELL_V3_USERS', 'set', 'u7');
  assert.equal(Flags.shellV3For({ id: 'u7' }), true);
  src.change('SHELL_V3_USERS', 'clear');
  assert.equal(Flags.shellV3For({ id: 'u7' }), false);
});
