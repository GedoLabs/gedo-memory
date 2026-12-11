// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * store 引擎：从旧 lib/store.mjs（11,637 行）提纯出来的机制半边——
 * 切片登记与装配、json 文件 / PG 两种后端的读写、请求级缓存、同步批写、灾备快照与损坏恢复、wipe 驱动、ownerKey 登记与启动自检。
 * 11.6k 行里的方法体一行不搬：归各模块的 store.slice.mjs（registerStoreSlice），启动期装成**同一个** Store() 对象，调用方零改动；
 * 集合重名或方法重名启动期即抛（listUsers 事故的根治）。旧树换装时把它余下的方法整体登记成 'legacy' 切片（raw: true，拿得到整库读写）。
 *
 * 旧树的 DEFAULT_STORE（111 个集合的缺省形状）与 USER_SCOPED_COLLECTIONS（集合 → 持有者字段）不再是两张手写表：
 * 两者都从切片声明里算出来（collections[name].default / ownerKey），新集合不声明归属就登记不进来——漏删在上线前被拦下。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeJsonAtomic, cleanupTempFiles } from './fs-atomic.mjs';
import { DATA_DIR, assertDataDirConfigured } from './data-dir.mjs';
import * as Metrics from '../platform/metrics.mjs';
import * as StorePg from './store-pg.mjs';
import { purgeRegisteredUserData } from './user-data-registry.mjs';
import { createLedger } from './ledger.mjs';

export const STORE_FILE = path.join(DATA_DIR, 'store.json');
const MODULE_RE = /^[a-z][a-z0-9-]{0,30}$/;
const COLLECTION_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const ENGINE_METHODS = Object.freeze(['mutate', 'wipeUser', 'collections']);

// ── 切片登记 ───────────────────────────────────────────────────────────────
const slices = new Map();        // module → { collections, methods, wipe, raw }
const collections = new Map();   // name → { module, ownerKey, storage, partition, default, shared, why, spec }
const methodOwner = new Map();   // method → module
let assembled = null;

/**
 * 登记一个模块的切片：{ collections, methods(s), wipe?(userId), raw? }。
 *   collections[name] = { ownerKey?, storage?: 'doc' | 'ledger', partition?, default?, shared?: true, why?, …（密封声明等多余键放行）}
 *     doc 集合必须给 ownerKey（按人存）或 shared: true（全局表，写明 why）——这是 wipe 覆盖自检（旧 assertWipeCoverage）。
 *   methods(s)：s 是本模块作用域的句柄 { col, ledger, tx }（host.mjs STORE_HANDLE）；raw: true 的切片另有 s.read / s.write（旧方法体用）；
 *   raw + override: true 的切片可以顶掉引擎的 mutate / wipeUser（换装期的 legacy 切片）。
 *   wipe(userId)：删号前要做的、按 ownerKey 删行做不到的事（撤授权、删外部数据）；引擎在删行之前逐模块调。
 * 集合重名 / 模块重名即抛；登记之后下一次 Store() 重新装配。
 */
export function registerStoreSlice(module, { collections: cols = {}, methods = null, wipe = null, raw = false, override = false, migrate = null } = {}) {
  if (!MODULE_RE.test(String(module ?? ''))) throw new Error(`store: bad slice name "${module}"`);
  if (slices.has(module)) throw new Error(`store: slice "${module}" already registered`);
  if (methods !== null && typeof methods !== 'function') throw new Error(`store: slice "${module}": methods must be a function (s) => ({ … })`);
  if (wipe !== null && typeof wipe !== 'function') throw new Error(`store: slice "${module}": wipe must be a function`);
  if (migrate !== null && typeof migrate !== 'function') throw new Error(`store: slice "${module}": migrate must be a function (raw) => changed`);
  const staged = [];
  for (const [name, spec] of Object.entries(cols ?? {})) {
    if (!COLLECTION_RE.test(name)) throw new Error(`store: bad collection name "${name}"`);
    if (!spec || typeof spec !== 'object') throw new Error(`store: collections.${name} must be an object`);
    const other = collections.get(name)?.module;
    if (other) throw new Error(`store: collection "${name}" owned by both ${other} and ${module}`);
    const storage = spec.storage ?? 'doc';
    if (storage !== 'doc' && storage !== 'ledger') throw new Error(`store: collections.${name}.storage must be 'doc' or 'ledger'`);
    if (storage === 'ledger' && (!Array.isArray(spec.partition) || !spec.partition.length)) throw new Error(`store: ledger collection ${name} needs partition: [fields]`);
    if (storage === 'doc' && !spec.ownerKey && spec.shared !== true) {
      throw new Error(`store: collection "${name}" (${module}) needs ownerKey (按人存，删号按它删行) or shared: true + why (全局表) — wipe 覆盖自检`);
    }
    const def = spec.default !== undefined ? spec.default : (storage === 'doc' ? [] : null);
    staged.push([name, { module, ownerKey: spec.ownerKey ?? null, storage, partition: spec.partition ?? null, default: def, shared: spec.shared === true, why: spec.why ?? null, spec }]);
  }
  for (const [name, c] of staged) collections.set(name, c);
  // override：raw 切片可以顶掉引擎自己的 mutate / wipeUser（换装期旧树的 legacy 切片：旧 wipeUser 带着各模块还没搬走的删号特例）
  // migrate(raw) → true＝改了：切片自带的文件迁移（换装期 legacy 切片把旧 ensureStore 的业务迁移带着；模块归位后各自带自己的）
  slices.set(module, { collections: cols ?? {}, methods, wipe, raw: raw === true, override: raw === true && override === true, migrate });
  assembled = null;
  return { module, collections: staged.map(([n]) => n) };
}

/** 测试用：清掉全部切片与装配结果（文件不动）。 */
export function resetStoreEngine() {
  slices.clear(); collections.clear(); methodOwner.clear(); assembled = null;
  _shapeVerified = null;
}

/** 集合 → 持有者字段（旧 ownerFieldOf）；不是按人存的回 null。 */
export function ownerFieldOf(collection) {
  return collections.get(collection)?.ownerKey ?? null;
}
export function collectionSpec(collection) {
  const c = collections.get(collection);
  return c ? { name: collection, module: c.module, ownerKey: c.ownerKey, storage: c.storage, partition: c.partition, shared: c.shared, why: c.why } : null;
}
export function registeredCollections() {
  return [...collections.keys()].sort().map((n) => collectionSpec(n));
}
export function registeredSlices() {
  return [...slices.keys()];
}
/** 旧 DEFAULT_STORE：全部 doc 集合的缺省形状（账本不在 store.json 里）。 */
export function defaultStoreShape() {
  const out = {};
  for (const [name, c] of collections) if (c.storage === 'doc') out[name] = structuredClone(c.default);
  return out;
}

// ── json 后端：文件、形状自检、灾备 ───────────────────────────────────────────
let _tempSweepDone = false;
let _shapeVerified = null;

function statStoreFile() {
  try { const st = fs.statSync(STORE_FILE); return { mtimeMs: st.mtimeMs, size: st.size }; } catch { return null; }
}

function fillDefaults(raw) {
  for (const [key, def] of Object.entries(defaultStoreShape())) {
    if (Array.isArray(def)) { if (!Array.isArray(raw[key])) raw[key] = []; }
    else if (def && typeof def === 'object') { if (!raw[key] || typeof raw[key] !== 'object' || Array.isArray(raw[key])) raw[key] = structuredClone(def); }
  }
  return raw;
}

function ensureStore() {
  if (StorePg.usePgStore()) return;   // 权威在 PG，本地不需要 store.json 骨架
  assertDataDirConfigured('store');   // 没配数据根不落一个字节（data-dir.mjs 规则 3）
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!_tempSweepDone) { _tempSweepDone = true; cleanupTempFiles(DATA_DIR); }
  const st = statStoreFile();
  if (!st) { writeJsonAtomic(STORE_FILE, defaultStoreShape()); return; }
  // 文件自上次核过之后没动过（mtime+size 与 readStore 缓存同一判据）→ 不用再核：没有这道闸，请求级缓存每次命中都暗中多 parse 一遍整库。
  if (_shapeVerified && st.mtimeMs === _shapeVerified.mtimeMs && st.size === _shapeVerified.size) return;
  try {
    Metrics.incr('store_shape_check_total');
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    // 老文件缺新集合就补上（旧树的 shape migration），否则后面的读写会在 undefined.push 上崩
    let dirty = false;
    for (const [key, def] of Object.entries(defaultStoreShape())) {
      if (Array.isArray(def)) { if (!Array.isArray(raw[key])) { raw[key] = []; dirty = true; } }
      else if (def && typeof def === 'object') { if (!raw[key] || typeof raw[key] !== 'object' || Array.isArray(raw[key])) { raw[key] = structuredClone(def); dirty = true; } }
    }
    // 记的是读之前那次 stat：读的途中文件若被换掉，记下的旧值对不上新文件，下次照常再核。迁移写回了也不记。
    for (const [name, slice] of slices) {
      if (!slice.migrate) continue;
      try { if (slice.migrate(raw) === true) dirty = true; } catch (e) { console.warn(`[store] slice "${name}" migrate failed:`, e?.message || e); }
    }
    if (dirty) writeJsonAtomic(STORE_FILE, raw); else _shapeVerified = st;
  } catch { /* 文件坏了：留给 readStore 的恢复路径 */ }
}

// 灾备（旧 P0-A3）：每小时滚动快照（写路径顺带触发，保最近 24 份）；store.json 损坏时隔离原文件 → 依次尝试最近快照恢复 → 全部失败才以空库起服。
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_INTERVAL_MS = 60 * 60_000;
const BACKUP_KEEP = 24;
let _lastBackupAt = 0;

function maybeSnapshotStore() {
  const now = Date.now();
  if (now - _lastBackupAt < BACKUP_INTERVAL_MS) return;
  _lastBackupAt = now;
  try {
    if (!fs.existsSync(STORE_FILE)) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(STORE_FILE, path.join(BACKUP_DIR, `store-${stamp}.json`));
    const names = fs.readdirSync(BACKUP_DIR).filter((n) => n.startsWith('store-') && n.endsWith('.json')).sort();
    for (const name of names.slice(0, Math.max(0, names.length - BACKUP_KEEP))) { try { fs.unlinkSync(path.join(BACKUP_DIR, name)); } catch { /* best effort */ } }
  } catch (e) { console.warn('[store] snapshot failed:', e?.message); }
}

function recoverCorruptStore(err) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantine = `${STORE_FILE}.corrupt-${stamp}`;
  try { fs.renameSync(STORE_FILE, quarantine); } catch { /* rename 失败则直接覆盖写 */ }
  console.error(`[store] store.json 损坏(${err?.message})，已隔离到 ${path.basename(quarantine)}`);
  let candidates = [];
  try { candidates = fs.readdirSync(BACKUP_DIR).filter((n) => n.startsWith('store-') && n.endsWith('.json')).sort().reverse(); } catch { /* 无备份目录 */ }
  for (const name of candidates) {
    try {
      const data = fillDefaults(JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, name), 'utf8')));
      writeJsonAtomic(STORE_FILE, data);
      console.error(`[store] 已从快照 ${name} 恢复`);
      return data;
    } catch { /* 快照也坏，尝试更早一份 */ }
  }
  console.error('[store] 无可用快照，以空库起服（损坏文件保留在隔离名下，可人工修复后换回）');
  const empty = defaultStoreShape();
  writeJsonAtomic(STORE_FILE, empty);
  return empty;
}

// ── 请求级缓存与同步批写（旧 P1-1.2）────────────────────────────────────────
const storeCacheALS = new AsyncLocalStorage();
const STORE_CACHE_ENABLED = process.env.GEDO_STORE_CACHE !== 'off';

/** 在一个 store 缓存上下文里执行 fn（server 按请求包裹；sweep 按 tick 包裹）。 */
export function withStoreCache(fn) {
  if (!STORE_CACHE_ENABLED) return fn();
  return storeCacheALS.run({ data: null, mtimeMs: 0, size: 0 }, fn);
}

/** 丢掉本请求缓存的整库视图（批写进行中不丢）：这个人刚在请求中途解锁时用。 */
export function dropRequestStoreCache() {
  const cache = STORE_CACHE_ENABLED ? storeCacheALS.getStore() : null;
  if (cache && !cache.batch && !cache.dirty) cache.data = null;
}

/** 整库级维护入口：拿到可写的整库对象跑一次同步 fn，再整体落库（运维修数、迁移脚本、测试钉时间戳用；两个后端行为一致）。 */
export function withRawStore(fn) {
  const s = readStore();
  const result = fn(s);
  if (result && typeof result.then === 'function') throw new Error('[store] withRawStore 的 fn 必须是同步函数');
  writeStore(s);
  return result;
}

/** fn 内所有 store 方法照常调用，但写只推进内存快照，fn 正常返回后一次性落盘；抛错则一字不写。fn 必须同步。 */
export function withStoreBatch(fn) {
  if (!STORE_CACHE_ENABLED) return fn();
  const run = () => {
    const cache = storeCacheALS.getStore();
    // 嵌套（模块的 s.tx 里又调了别的 s.tx / withStoreBatch）：并进外层这一批——不重置 dirty、不提前落盘，抛错由外层回滚。
    // 修之前内层一进来就把 dirty 清零：内层什么都没写时，外层已写的改动在外层结束时不落盘，静默丢了（11-10 account 切片车道查出）
    if (cache.batch) {
      const inner = fn();
      if (inner && typeof inner.then === 'function') throw new Error('[store] withStoreBatch 的 fn 必须是同步函数（跨 await 持有批写状态会覆盖并发写入）');
      return inner;
    }
    cache.batch = true; cache.dirty = false;
    let result;
    try {
      result = fn();
      if (result && typeof result.then === 'function') throw new Error('[store] withStoreBatch 的 fn 必须是同步函数（跨 await 持有批写状态会覆盖并发写入）');
    } catch (err) {
      cache.batch = false; cache.dirty = false; cache.data = null;
      throw err;
    }
    cache.batch = false;
    if (cache.dirty) { cache.dirty = false; writeStore(cache.data); }
    return result;
  };
  return storeCacheALS.getStore() ? run() : storeCacheALS.run({ data: null, mtimeMs: 0, size: 0 }, run);
}

// ── 读写（json 文件 / PG 快照）───────────────────────────────────────────────
function readStorePg() {
  const cache = STORE_CACHE_ENABLED ? storeCacheALS.getStore() : null;
  if (cache && cache.data) { Metrics.incr('store_cache_hit_total'); return cache.data; }
  const done = Metrics.startTimer();
  const view = StorePg.createStoreView();
  Metrics.incr('store_read_total'); Metrics.observeNamed('store_read', done());
  if (cache) cache.data = view;
  return view;
}

// 观察窗期间的 JSON 镜像：读侧不碰它，写侧顺手落一份（回滚物料）；STORE_PG_MIRROR_JSON=off 关掉。
const MIRROR_JSON = String(process.env.STORE_PG_MIRROR_JSON || 'on').toLowerCase() !== 'off';

function writeStorePg(store, cache) {
  const done = Metrics.startTimer();
  StorePg.persistStore(store);
  Metrics.incr('store_write_total'); Metrics.observeNamed('store_write', done());
  if (MIRROR_JSON) {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      writeJsonAtomic(STORE_FILE, StorePg.authoritySnapshot());
      Metrics.incr('store_pg_mirror_total');
    } catch (e) { Metrics.incr('store_pg_mirror_error_total'); console.warn('[store] JSON 镜像写入失败:', e && e.message); }
  }
  if (cache) cache.data = null;
}

export function readStore() {
  if (StorePg.usePgStore()) return readStorePg();
  ensureStore();
  const cache = STORE_CACHE_ENABLED ? storeCacheALS.getStore() : null;
  if (cache?.data) {
    if (cache.dirty) return cache.data;
    const st = statStoreFile();
    if (st && st.mtimeMs === cache.mtimeMs && st.size === cache.size) { Metrics.incr('store_cache_hit_total'); return cache.data; }
    cache.data = null;
  }
  const done = Metrics.startTimer();
  try {
    const stBefore = statStoreFile();
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const data = JSON.parse(raw);
    Metrics.incr('store_read_total'); Metrics.observeNamed('store_read', done()); Metrics.setGauge('store_bytes', raw.length);
    if (cache && stBefore) {
      const stAfter = statStoreFile();
      if (stAfter && stAfter.mtimeMs === stBefore.mtimeMs && stAfter.size === stBefore.size) { cache.data = data; cache.mtimeMs = stAfter.mtimeMs; cache.size = stAfter.size; }
    }
    return data;
  } catch (err) {
    return recoverCorruptStore(err);
  }
}

/** 进程内 store 真落盘的次数（json 写文件 / PG 交落库链各算一次；批内的写不算）：句柄的 stats().writes。 */
let _storeWrites = 0;
export function storeWriteCount() { return _storeWrites; }

export function writeStore(store) {
  const batchCache = STORE_CACHE_ENABLED ? storeCacheALS.getStore() : null;
  if (batchCache?.batch) { batchCache.data = store; batchCache.dirty = true; Metrics.incr('store_write_batched_total'); return; }
  _storeWrites += 1;
  if (StorePg.usePgStore()) return writeStorePg(store, batchCache);
  ensureStore();
  maybeSnapshotStore();
  const done = Metrics.startTimer();
  writeJsonAtomic(STORE_FILE, store);
  Metrics.incr('store_write_total'); Metrics.observeNamed('store_write', done());
  const cache = STORE_CACHE_ENABLED ? storeCacheALS.getStore() : null;
  if (cache) { const st = statStoreFile(); if (st) { cache.data = store; cache.mtimeMs = st.mtimeMs; cache.size = st.size; } }
}

/** 起动：PG 后端水化（告诉它每行该用谁的钥匙封）；json 后端建骨架。返回后端名与登记统计。 */
export async function initStore() {
  if (!StorePg.usePgStore()) assertDataDirConfigured('initStore');
  if (StorePg.usePgStore()) {
    StorePg.configureVault({ ownerFieldOf });
    await StorePg.loadStore(defaultStoreShape());
    const stats = StorePg.pgStoreStats();
    console.log(`[store] backend=postgres 已水化：${stats.collections} 个集合 / ${stats.rows} 行`);
    return { backend: 'postgres', slices: slices.size, collections: collections.size, ...stats };
  }
  ensureStore();
  return { backend: 'json', slices: slices.size, collections: collections.size, file: STORE_FILE };
}

// ── 集合句柄（host.mjs COLLECTION_HANDLE）────────────────────────────────────
const clone = (v) => (v === undefined ? v : structuredClone(v));
const newId = () => crypto.randomUUID();
function matcher(filter) {
  if (!filter) return () => true;
  if (typeof filter === 'function') return (r) => !!filter(r);
  const entries = Object.entries(filter);
  return (r) => entries.every(([k, v]) => r?.[k] === v);
}

function docHandle(name) {
  const rows = (s) => { if (!Array.isArray(s[name])) s[name] = []; return s[name]; };
  const mutateRows = (fn) => { const s = readStore(); const r = fn(rows(s)); writeStore(s); return r; };
  return {
    all: (filter) => rows(readStore()).filter(matcher(filter)).map(clone),
    get: (id) => { const r = rows(readStore()).find((x) => x?.id === id); return r ? clone(r) : null; },
    insert: (row) => mutateRows((arr) => {
      const r = clone(row) ?? {}; r.id ??= newId();
      if (arr.some((x) => x?.id === r.id)) throw new Error(`store: duplicate id ${r.id} in ${name}`);
      arr.push(r); return clone(r);
    }),
    update: (id, patch) => mutateRows((arr) => {
      const i = arr.findIndex((x) => x?.id === id); if (i < 0) return null;
      arr[i] = { ...arr[i], ...clone(patch), id }; return clone(arr[i]);
    }),
    remove: (id) => mutateRows((arr) => { const i = arr.findIndex((x) => x?.id === id); if (i < 0) return false; arr.splice(i, 1); return true; }),
    count: (filter) => rows(readStore()).filter(matcher(filter)).length,
  };
}

/** 句柄的钟（s.now）：缺省墙钟；createKernel 把内核的钟交进来（setStoreClock），与 platform.clock.now 同一个。 */
let storeNow = () => Date.now();
export function setStoreClock(fn) { storeNow = typeof fn === 'function' ? fn : () => Date.now(); }

function primitivesFor(module, raw) {
  const own = (name) => {
    const c = collections.get(name);
    if (!c || c.module !== module) throw new Error(`store-cross-slice: ${module} may not touch collection "${name}" (owner: ${c?.module ?? 'nobody'})`);
    return c;
  };
  const s = {
    col(name) { const c = own(name); if (c.storage !== 'doc') throw new Error(`store: "${name}" is a ledger, use s.ledger()`); return docHandle(name); },
    ledger(name) { const c = own(name); if (c.storage !== 'ledger') throw new Error(`store: "${name}" is a doc collection, use s.col()`); return createLedger(name, c); },
    tx(fn) { return withStoreBatch(() => fn(s)); },
    // 丢掉本请求的整库视图（解锁 / 密封状态变了要重读；sovereignty 的 kernel-link 认 dropRequestCache / dropRequestStoreCache 两个名）
    dropRequestCache: () => dropRequestStoreCache(),
    now: () => Number(storeNow()),
    // 11-16（memory 点名）：等在途落库排空；进程内真落盘次数
    flush: () => StorePg.flushStore(),
    stats: () => ({ writes: _storeWrites }),
  };
  if (raw) Object.assign(s, { read: readStore, write: writeStore, mutate: (fn) => { const st = readStore(); const r = fn(st); writeStore(st); return r; } });
  return s;
}

// ── 装配与 wipe 驱动 ──────────────────────────────────────────────────────────
/** 删号：① 逐模块 wipe（撤授权、外部数据）② store 外登记的清理 ③ 按 ownerKey 删每个 doc 集合的行 ④ 删这个人的账本分区。 */
async function wipeUser(userId) {
  if (!userId) throw new Error('store.wipeUser: userId required');
  const removed = { modules: {}, purgers: {} };
  for (const [module, slice] of slices) {
    if (typeof slice.wipe !== 'function') continue;
    try { removed.modules[module] = (await slice.wipe(userId)) ?? true; }
    catch (e) { removed.modules[module] = { error: e?.message || String(e) }; console.error(`[store] wipe ${module} failed for`, userId, e?.message || e); }
  }
  removed.purgers = await purgeRegisteredUserData(userId);
  const s = readStore();
  for (const [name, c] of collections) {
    if (c.storage !== 'doc' || !c.ownerKey || !Array.isArray(s[name])) continue;
    const before = s[name].length;
    s[name] = s[name].filter((row) => row?.[c.ownerKey] !== userId);
    removed[name] = before - s[name].length;
  }
  writeStore(s);
  for (const [name, c] of collections) {
    if (c.storage !== 'ledger') continue;
    const l = createLedger(name, c);
    let n = 0;
    for (const p of l.listPartitions(userId)) if (l.dropPartition(p)) n += 1;
    if (n) removed[name] = n;
  }
  return removed;
}

function assemble() {
  methodOwner.clear();
  const api = {
    mutate(fn) { const s = readStore(); const result = fn(s); writeStore(s); return result; },
    wipeUser,
    collections: () => registeredCollections(),
  };
  for (const [module, slice] of slices) {
    if (typeof slice.methods !== 'function') continue;
    const m = slice.methods(primitivesFor(module, slice.raw));
    for (const [k, fn] of Object.entries(m ?? {})) {
      if (typeof fn !== 'function') continue;
      if (ENGINE_METHODS.includes(k)) {
        if (!slice.raw) throw new Error(`store: method "${k}" is the engine's (slice ${module})`);
        if (slice.override && k !== 'collections') { api[k] = fn; methodOwner.set(k, module); }
        continue;
      }
      if (k in api) throw new Error(`store: method "${k}" defined by both ${methodOwner.get(k)} and ${module} — 旧 Store() 里同名方法静默覆盖过（listUsers 事故），这里起动即炸`);
      api[k] = fn; methodOwner.set(k, module);
    }
  }
  return api;
}

/**
 * 装配好的 store（所有切片的方法 + 引擎原语）。回的是一个**稳定的门面对象**：方法按名现查装配结果，登记变了下一次查就是新的——
 * 旧树里有模块在 import 期就 `const store = Store()` 攥着（循环 import 里甚至在切片登记之前），门面让它们攥着的那份永远是最新装配。
 */
const facade = new Proxy(Object.create(null), {
  get(_t, key) { if (key === Symbol.toStringTag) return 'Store'; if (typeof key !== 'string') return undefined; const a = assembled ?? (assembled = assemble()); return a[key]; },
  set(_t, key, value) { const a = assembled ?? (assembled = assemble()); a[key] = value; return true; },
  has(_t, key) { const a = assembled ?? (assembled = assemble()); return key in a; },
  ownKeys() { const a = assembled ?? (assembled = assemble()); return Reflect.ownKeys(a); },
  getOwnPropertyDescriptor(_t, key) { const a = assembled ?? (assembled = assemble()); return key in a ? { value: a[key], writable: true, enumerable: true, configurable: true } : undefined; },
  deleteProperty(_t, key) { const a = assembled ?? (assembled = assemble()); delete a[key]; return true; },
  // vi.spyOn / Object.defineProperty 走这里：定义到装配结果上，get 才看得见（旧树测试大量 spyOn(store, 'xxx')）
  defineProperty(_t, key, desc) { const a = assembled ?? (assembled = assemble()); Object.defineProperty(a, key, desc); return true; },
});
export function Store() {
  assembled ??= assemble();   // 现装：重名这类装配错误在调用处就抛，不等到第一次取方法
  return facade;
}

/**
 * 给一个模块它作用域的句柄 { col, ledger, tx }（与 core/testkit/fake-kernel.mjs 的 store.scoped 同形，假宿主与真宿主可互换）：
 * 没登记过的模块顺手把 collections 登记成只有集合、没有方法的切片；登记过的直接给句柄（collections 须一致，多给的集合即抛）。
 */
export function scoped(module, cols = {}) {
  if (!slices.has(module)) registerStoreSlice(module, { collections: cols });
  else for (const name of Object.keys(cols ?? {})) if (collections.get(name)?.module !== module) throw new Error(`store: ${module} re-scoped with collection "${name}" it did not register`);
  return primitivesFor(module, slices.get(module).raw);
}
