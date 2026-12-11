// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * store 引擎（json 后端）：切片登记、句柄、装配、批写、缓存、灾备、wipe。
 * DATA_DIR 在 import 期定死，所以先设 GEDO_DATA_DIR 再动态 import。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-store-'));
process.env.GEDO_DATA_DIR = tmp;
process.env.STORE_BACKEND = 'json';
const E = await import('../../store/engine.mjs');
const Metrics = await import('../../platform/metrics.mjs');
const { registerStoreSlice, resetStoreEngine, Store, STORE_FILE, withStoreBatch, withStoreCache, readStore, initStore, ownerFieldOf, defaultStoreShape, registeredCollections } = E;

function fresh() {
  resetStoreEngine();
  fs.rmSync(STORE_FILE, { force: true });
  fs.rmSync(path.join(tmp, 'ledgers'), { recursive: true, force: true });
  fs.rmSync(path.join(tmp, 'backups'), { recursive: true, force: true });   // 上一条测试的小时快照会被灾备恢复捡回来
}
const readFile = () => JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));

test('登记：doc 集合要 ownerKey 或 shared；集合与切片重名即抛；账本要 partition', () => {
  fresh();
  assert.throws(() => registerStoreSlice('a', { collections: { things: {} } }), /needs ownerKey/);
  registerStoreSlice('a', { collections: { things: { ownerKey: 'user_id' }, globals: { shared: true, why: '全局表' } } });
  assert.throws(() => registerStoreSlice('b', { collections: { things: { ownerKey: 'user_id' } } }), /owned by both a and b/);
  assert.throws(() => registerStoreSlice('a', {}), /already registered/);
  assert.throws(() => registerStoreSlice('c', { collections: { log: { storage: 'ledger' } } }), /needs partition/);
  assert.throws(() => registerStoreSlice('Bad Name', {}), /bad slice name/);
  assert.equal(ownerFieldOf('things'), 'user_id');
  assert.equal(ownerFieldOf('globals'), null);
  assert.equal(ownerFieldOf('nope'), null);
  assert.deepEqual(defaultStoreShape(), { things: [], globals: [] });
  assert.deepEqual(registeredCollections().map((c) => c.name), ['globals', 'things']);
});

test('句柄：insert / get / all / update / remove / count，返回副本，落在 store.json 里', () => {
  fresh();
  let handle;
  registerStoreSlice('tasks', { collections: { tasks: { ownerKey: 'user_id' } }, methods: (s) => { handle = s.col('tasks'); return { listTasks: (u) => s.col('tasks').all({ user_id: u }) }; } });
  const api = Store();
  const a = handle.insert({ user_id: 'u1', title: 'a' });
  const b = handle.insert({ id: 'fixed', user_id: 'u1', title: 'b' });
  handle.insert({ user_id: 'u2', title: 'c' });
  assert.ok(a.id);
  assert.equal(b.id, 'fixed');
  assert.throws(() => handle.insert({ id: 'fixed', user_id: 'u1' }), /duplicate id/);
  assert.equal(handle.count(), 3);
  assert.equal(handle.count({ user_id: 'u1' }), 2);
  assert.equal(handle.count((r) => r.title > 'a'), 2);
  assert.deepEqual(api.listTasks('u1').map((r) => r.title), ['a', 'b']);
  const got = handle.get('fixed');
  got.title = 'mutated copy';
  assert.equal(handle.get('fixed').title, 'b', 'get 回副本');
  assert.deepEqual(handle.update('fixed', { title: 'b2', id: 'hijack' }), { id: 'fixed', user_id: 'u1', title: 'b2' });
  assert.equal(handle.update('nope', { x: 1 }), null);
  assert.equal(handle.remove('fixed'), true);
  assert.equal(handle.remove('fixed'), false);
  assert.equal(readFile().tasks.length, 2, '落盘');
});

test('越界：别的切片碰不到我的集合；账本与文档句柄不混用；方法重名起动即炸；引擎自己的方法名受保护', async () => {
  fresh();
  registerStoreSlice('a', { collections: { arows: { ownerKey: 'user_id' }, alog: { storage: 'ledger', partition: ['user_id'] } }, methods: (s) => ({ shared: () => 1, bad: () => s.col('brows') }) });
  registerStoreSlice('b', { collections: { brows: { ownerKey: 'user_id' } }, methods: (s) => ({ shared: () => 2 }) });
  assert.throws(() => Store(), /method "shared" defined by both a and b/);
  resetStoreEngine();
  registerStoreSlice('a', { collections: { arows: { ownerKey: 'user_id' }, alog: { storage: 'ledger', partition: ['user_id'] } }, methods: (s) => ({
    peek: () => s.col('brows'), wrongKind: () => s.col('alog'), wrongKind2: () => s.ledger('arows'),
  }) });
  registerStoreSlice('b', { collections: { brows: { ownerKey: 'user_id' } } });
  const api = Store();
  assert.throws(() => api.peek(), /store-cross-slice: a may not touch collection "brows" \(owner: b\)/);
  assert.throws(() => api.wrongKind(), /is a ledger/);
  assert.throws(() => api.wrongKind2(), /is a doc collection/);
  resetStoreEngine();
  registerStoreSlice('c', { collections: { c1: { ownerKey: 'user_id' } }, methods: () => ({ mutate: () => 'nope' }) });
  assert.throws(() => Store(), /is the engine's/);
  resetStoreEngine();
  registerStoreSlice('legacy', { raw: true, collections: { l1: { ownerKey: 'user_id' } }, methods: (s) => ({ mutate: () => 'ignored', rawCount: () => (s.read().l1 || []).length }) });
  const legacy = Store();
  assert.equal(typeof legacy.rawCount, 'function', 'raw 切片拿得到整库读写');
  assert.equal(legacy.rawCount(), 0);
  assert.notEqual(legacy.mutate(() => 'engine'), 'ignored', 'raw 切片的同名引擎方法被跳过，不覆盖');
  resetStoreEngine();
  registerStoreSlice('legacy', { raw: true, override: true, collections: { l2: { ownerKey: 'user_id' } }, methods: () => ({ wipeUser: async () => 'legacy-wipe', collections: () => 'nope' }) });
  const over = Store();
  assert.equal(await over.wipeUser('u'), 'legacy-wipe', 'override 的 legacy 切片顶掉引擎的 wipeUser');
  assert.notEqual(over.collections(), 'nope', 'collections 不许顶');
});

test('批写：fn 里多次写只落盘一次；抛错回滚一字不写；fn 不许异步', () => {
  fresh();
  let h;
  registerStoreSlice('t', { collections: { t: { ownerKey: 'user_id' } }, methods: (s) => { h = s.col('t'); return {}; } });
  Store();
  const before = Metrics.getCounter('store_write_total');
  withStoreBatch(() => { h.insert({ user_id: 'u', n: 1 }); h.insert({ user_id: 'u', n: 2 }); h.insert({ user_id: 'u', n: 3 }); });
  assert.equal(Metrics.getCounter('store_write_total') - before, 1, '三次 insert 一次落盘');
  assert.equal(readFile().t.length, 3);
  assert.throws(() => withStoreBatch(() => { h.insert({ user_id: 'u', n: 4 }); throw new Error('boom'); }), /boom/);
  assert.equal(readFile().t.length, 3, '回滚');
  assert.equal(h.count(), 3);
  assert.throws(() => withStoreBatch(async () => {}), /必须是同步函数/);
});

test('嵌套批写：内层并进外层这一批——内层没写不会吞掉外层已写的（11-10 account 切片车道查出）、内层写了也不提前落盘、内层抛错整批回滚', () => {
  fresh();
  let h;
  registerStoreSlice('t', { collections: { t: { ownerKey: 'user_id' } }, methods: (s) => { h = s.col('t'); return {}; } });
  Store();
  // ① 外层写一条、内层什么都不写：修之前内层把 dirty 清零，外层结束时不落盘，这一条丢了
  withStoreBatch(() => { h.insert({ user_id: 'u', n: 1 }); withStoreBatch(() => { h.count(); }); });
  assert.equal(readFile().t.length, 1, '外层那一条落盘了');
  // ② 内层也写：整批一次落盘（不在内层结束时提前写）
  const before = Metrics.getCounter('store_write_total');
  withStoreBatch(() => { h.insert({ user_id: 'u', n: 2 }); withStoreBatch(() => { h.insert({ user_id: 'u', n: 3 }); }); h.insert({ user_id: 'u', n: 4 }); });
  assert.equal(Metrics.getCounter('store_write_total') - before, 1, '嵌套的一批也只落盘一次');
  assert.equal(readFile().t.length, 4);
  // ③ 内层抛错、外层没接住：整批回滚，外层先写的那条也不落盘
  assert.throws(() => withStoreBatch(() => { h.insert({ user_id: 'u', n: 5 }); withStoreBatch(() => { throw new Error('inner boom'); }); }), /inner boom/);
  assert.equal(readFile().t.length, 4, '回滚');
  // ④ 内层给的是 async：照旧拒
  assert.throws(() => withStoreBatch(() => withStoreBatch(async () => {})), /必须是同步函数/);
});

test('请求级缓存：同一上下文里第二次读命中缓存；外部改文件后失效重读', () => {
  fresh();
  let h;
  registerStoreSlice('t', { collections: { t: { ownerKey: 'user_id' } }, methods: (s) => { h = s.col('t'); return {}; } });
  Store();
  h.insert({ user_id: 'u', n: 1 });
  withStoreCache(() => {
    const hits = Metrics.getCounter('store_cache_hit_total');
    h.count(); h.count();
    assert.ok(Metrics.getCounter('store_cache_hit_total') > hits, '命中');
    // 外部进程直写（mtime / size 变）→ 下一次读重新 parse
    const raw = readFile(); raw.t.push({ id: 'ext', user_id: 'u', n: 99 });
    fs.writeFileSync(STORE_FILE, JSON.stringify(raw, null, 2));
    assert.equal(h.count(), 2, '看见外部写');
  });
});

test('灾备：store.json 损坏 → 隔离原文件、以空库起服（无快照时）', () => {
  fresh();
  registerStoreSlice('t', { collections: { t: { ownerKey: 'user_id' } } });
  Store();
  fs.writeFileSync(STORE_FILE, '{ this is not json');
  const s = readStore();
  assert.deepEqual(s, { t: [] });
  assert.ok(fs.readdirSync(tmp).some((n) => n.startsWith('store.json.corrupt-')), '损坏文件被隔离');
});

test('老文件缺新集合：读之前补上缺省形状', () => {
  fresh();
  fs.writeFileSync(STORE_FILE, JSON.stringify({ old: [{ id: 1 }] }));
  registerStoreSlice('t', { collections: { t: { ownerKey: 'user_id' }, cfg: { shared: true, why: 'x', default: { on: true } } } });
  Store();
  const s = readStore();
  assert.deepEqual(s.t, []);
  assert.deepEqual(s.cfg, { on: true });
  assert.deepEqual(s.old, [{ id: 1 }], '不认识的键原样保留');
});

test('initStore（json）：建骨架并报告登记统计', async () => {
  fresh();
  registerStoreSlice('t', { collections: { t: { ownerKey: 'user_id' } } });
  const r = await initStore();
  assert.equal(r.backend, 'json');
  assert.equal(r.slices, 1);
  assert.equal(r.collections, 1);
  assert.ok(fs.existsSync(STORE_FILE));
});

test('wipeUser：逐模块 wipe → 登记的清理 → 按 ownerKey 删行 → 删账本分区；别人的行不动', async () => {
  fresh();
  const calls = [];
  let a, b, log;
  registerStoreSlice('a', {
    collections: { arows: { ownerKey: 'user_id' }, alog: { storage: 'ledger', partition: ['user_id', 'day'] } },
    methods: (s) => { a = s.col('arows'); log = s.ledger('alog'); return {}; },
    wipe: async (userId) => { calls.push(`a:${userId}`); return { revoked: 2 }; },
  });
  registerStoreSlice('b', { collections: { brows: { ownerKey: 'owner' }, users: { ownerKey: 'id' } }, methods: (s) => { b = { rows: s.col('brows'), users: s.col('users') }; return {}; } });
  const { registerUserDataPurger, _resetUserDataRegistry } = await import('../../store/user-data-registry.mjs');
  _resetUserDataRegistry();
  registerUserDataPurger('outside', (userId) => { calls.push(`purge:${userId}`); return 1; });
  const api = Store();
  a.insert({ user_id: 'u1', x: 1 }); a.insert({ user_id: 'u1', x: 2 }); a.insert({ user_id: 'u2', x: 3 });
  b.rows.insert({ owner: 'u1' }); b.rows.insert({ owner: 'u2' });
  b.users.insert({ id: 'u1', email: 'a@x' }); b.users.insert({ id: 'u2', email: 'b@x' });
  log.append(['u1', '2026-11-03'], { n: 1 }); log.append(['u1', '2026-11-04'], { n: 2 }); log.append(['u2', '2026-11-03'], { n: 3 });
  const removed = await api.wipeUser('u1');
  assert.deepEqual(calls, ['a:u1', 'purge:u1'], '模块 wipe 与登记清理在删行之前');
  assert.deepEqual(removed.modules, { a: { revoked: 2 } });
  assert.equal(removed.purgers.outside.ok, true);
  assert.equal(removed.arows, 2);
  assert.equal(removed.brows, 1);
  assert.equal(removed.users, 1);
  assert.equal(removed.alog, 2);
  assert.equal(a.count(), 1);
  assert.equal(b.rows.count(), 1);
  assert.deepEqual(b.users.all().map((u) => u.id), ['u2']);
  assert.deepEqual(log.listPartitions('u1'), []);
  assert.deepEqual(log.listPartitions('u2'), [['u2', '2026-11-03']]);
  _resetUserDataRegistry();
});

test('tx：同一事务里跑 fn(s)，抛错回滚', () => {
  fresh();
  let s0;
  registerStoreSlice('t', { collections: { t: { ownerKey: 'user_id' } }, methods: (s) => { s0 = s; return {}; } });
  Store();
  s0.tx((s) => { s.col('t').insert({ user_id: 'u', n: 1 }); s.col('t').insert({ user_id: 'u', n: 2 }); });
  assert.equal(s0.col('t').count(), 2);
  assert.throws(() => s0.tx((s) => { s.col('t').insert({ user_id: 'u', n: 3 }); throw new Error('no'); }), /no/);
  assert.equal(s0.col('t').count(), 2);
});

test('scoped：与假内核同形的入口——没登记过的模块顺手登记集合，再要一次给同一作用域；别的集合即抛', () => {
  fresh();
  const s1 = E.scoped('avatar', { personas: { ownerKey: 'user_id' } });
  s1.col('personas').insert({ user_id: 'u', name: 'me' });
  const s2 = E.scoped('avatar', { personas: { ownerKey: 'user_id' } });
  assert.equal(s2.col('personas').count(), 1);
  assert.throws(() => E.scoped('avatar', { others: { ownerKey: 'user_id' } }), /did not register/);
  assert.throws(() => E.scoped('tasks', { personas: { ownerKey: 'user_id' } }), /owned by both avatar and tasks/);
  assert.deepEqual(E.registeredSlices(), ['avatar']);
});

test('句柄的 flush / stats（11-16 memory 点名）：json 后端 flush 立刻回空账；stats().writes 计真落盘，批内多写只算一次', async () => {
  fresh();
  registerStoreSlice('w', { collections: { notes: { ownerKey: 'user_id' } } });
  const s = E.scoped('w', { notes: { ownerKey: 'user_id' } });
  assert.deepEqual(await s.flush(), { pending: 0, lastError: null });
  const before = s.stats().writes;
  s.col('notes').insert({ user_id: 'u1', text: 'a' });
  assert.equal(s.stats().writes - before, 1);
  const mid = s.stats().writes;
  await s.tx(() => { s.col('notes').insert({ user_id: 'u1', text: 'b' }); s.col('notes').insert({ user_id: 'u1', text: 'c' }); });
  assert.equal(s.stats().writes - mid, 1, '批内两次写，收口落一次');
});
