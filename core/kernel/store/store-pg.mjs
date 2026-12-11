// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * store.json 的 PostgreSQL 后端。
 *
 * ── 为什么是「文档表 + 进程内权威快照」而不是 52 张业务表 ──────────────────
 * store.mjs 的 287 个方法全部是**同步**的，调用点 239 处 readStore / 144 处
 * writeStore 散落在 server.mjs、services/*、memory/*、admin-console。拆成业务表
 * 意味着这些全改 async —— records 域只迁了一张表就已经拉出一条长长的 async 波及
 * 链。这里换个接法：把 PG 放在
 * readStore/writeStore 这唯一的接缝背后，业务代码一行不动。
 *
 * 权威在 PG，进程内持有一份**同步可读的快照**：
 *   · 读 = 内存取值 + 按需深拷贝（0.02ms～1ms），不再有每次 3.5MB 的 JSON.parse
 *   · 写 = 与快照 diff 出变更行 → 一个事务里 upsert/delete → 推进快照
 * 多写者（架构升级方案 v2 D-1，2026-09-03）：快照不再假设自己是唯一副本。三样东西让多个
 * 进程（第二个 API 实例、拆出去的 worker、admin-console）各持一份快照也能安全：
 *   ① 集合级代际戳 _gen：权威被替换/重载即 +1；视图按代际校验，陈旧副本**读时重拷、写时跳过**
 *      —— 这同时修掉了单进程内「读了集合 → await → 别的请求写了 → 收尾按旧副本 diff 幻删」的窗口
 *      （json 后端靠 mtime 失效躲过了它，pg 后端此前没有对应机制）；
 *   ② 库侧 NOTIFY（每次 COMMIT 对触碰过的集合各发一条，带发送进程 id）→ 其他进程按集合重载，
 *      重载走 _chain 串行队列，绝不与 flush 交错；
 *   ③ 集合版本表 store_collection_versions：监听连接断过再连上时按版本对账，补回错过的通知。
 * 行级并发写仍是 last-writer-wins（与 json 后端同级），不做 CAS：业务方法同步跑完就返回了，冲突
 * 也没有可重放的东西。/healthz.writer_model 报告当前是哪一档。
 *
 * ── 降级契约（与 Redis 线相反，同 PgRecordsStore）─────────────────────────
 * 这里是数据权威，不是缓存。启动连不上 = 进程退出，**绝不**回落 file 后端：
 * 一半写进 JSON 一半写进 PG 是最难收拾的一种坏。运行期写失败也不吞：diff 基线
 * 退回已落库的形状，下一次写/重试自然把这批算回来（自愈），同时计数进 /metrics。
 */

import os from 'node:os';
import { getPool as defaultGetPool } from '../db/connection.mjs';
// 连接池可注入：旧树换装期把它自己那份 db/connection.mjs（测试会按旧路径 mock 它）递进来
let getPool = defaultGetPool;
export function configureDb(db) { if (typeof db?.getPool === 'function') getPool = db.getPool; }
import * as Metrics from '../platform/metrics.mjs';
import { vaultPort } from '../contract/vault-port.mjs';

// ── 密封机制在 sovereignty：这里只认门面 ─────────────────
// 没登记门面就按 off（VAULT_MODE 不是 off 而没登记，起动闸 assertVaultReady 会拒起，走不到这里）。
function vp() { try { return vaultPort(); } catch { return null; } }
const vaultMode = () => vp()?.seal.mode() ?? 'off';
const isSealedCollection = (collection) => vp()?.seal.isSealedCollection(collection) ?? false;
const sealRow = (args) => vp().seal.sealRow(args);
const syncRow = (args) => vp().seal.syncRow(args);
/** 行里还有没有打开的占位叶子（旧 JSON.stringify(row).includes(SENTINEL)）：占位的判别归门面。 */
function rowHasPlaceholder(row) {
  const p = vp(); if (!p) return false;
  const seen = new Set();
  const walk = (v) => {
    if (v && typeof v === 'object') { if (seen.has(v)) return false; seen.add(v); return Object.values(v).some(walk); }
    return p.seal.isSealedPlaceholder(v) === true;
  };
  return walk(row);
}
let _keyChangeOff = null;
/** 解锁 / 上锁通知：门面登记之后才挂得上（旧代码在 import 期挂）；loadStore / configureVault 各试一次。 */
function hookKeyChange() {
  if (_keyChangeOff) return;
  const p = vp(); if (!p) return;
  const off = p.unlock.onKeyChange((userId) => syncUser(userId));
  _keyChangeOff = typeof off === 'function' ? off : () => {};
}

/**
 * 后端开关。必须**显式** —— compose 早把 POSTGRES_* 注进了容器，按「连得上就切」
 * 等于下次部署静默换库。拼错的值一律抛错（与 RECORDS_BACKEND 同纪律）。
 */
export function storeBackendName() {
  const v = String(process.env.STORE_BACKEND || 'json').toLowerCase();
  if (v !== 'json' && v !== 'postgres') {
    throw new Error(`invalid STORE_BACKEND "${v}" — expected "json" or "postgres"`);
  }
  return v;
}

export function usePgStore() {
  return storeBackendName() === 'postgres';
}

/**
 * 非数组集合（对象/标量）在文档表里的行 id。store.json 顶层有两个这样的键：
 * `admin_settings`（对象）与 `entities_migrated_at`（字符串），二者都是单例。
 */
const SINGLETON_ID = '__singleton__';

/**
 * 主键解析。绝大多数集合有 `id`；少数几个没有，按它们**事实上的**唯一键走
 * （生产库实测：billing_customers 7 行、companionBriefs 29 行，全部无 id）。
 * 认不出主键的行一律抛错 —— 落一个随机 id 会让同一行在下次启动后变成两行。
 */
const COLLECTION_KEYS = {
  // 计费客户按 user_id 单行（store.mjs getBillingCustomer 就是按 user_id 找）
  billing_customers: (r) => r.user_id,
  // 每人每天每语言一条开场白缓存
  companionBriefs: (r) => `${r.user_id} ${r.brief_date} ${r.lang}`,
  // MCP 动态注册的客户端：client_id 就是它的身份（getOAuthClient 按它找）
  oauth_clients: (r) => r.client_id,
  // 授权码一次性，code_hash 是它唯一的查找键（consumeAuthCode 按它 splice）
  oauth_codes: (r) => r.code_hash,
  // 会话级复盘游标：每人每会话一条（setReviewCursor 就是按这对键 upsert 的）
  reviewCursors: (r) => `${r.user_id} ${r.conversation_id}`,
  // 「还不会读」的平台计数：按平台名单行，无人写的字、无 id（bumpSourceWish 按 platform upsert）
  sourceWishes: (r) => r.platform,
};

/** 行在文档表里的主键（也是 lib/vault-codec.mjs 的 AAD recordId：密文钉在这一行上）。 */
export function docIdOf(collection, row, index) {
  const custom = COLLECTION_KEYS[collection];
  if (custom) {
    const k = custom(row);
    if (k == null || k === '') {
      throw new Error(`[store-pg] ${collection}[${index}] 缺少 COLLECTION_KEYS 声明的主键字段`);
    }
    return String(k);
  }
  if (row && typeof row === 'object' && row.id != null && row.id !== '') return String(row.id);
  throw new Error(
    `[store-pg] ${collection}[${index}] 没有 id，且未在 COLLECTION_KEYS 里登记主键；` +
    '补一条映射再迁，别让它落随机 id（那会在下次启动时分裂成两行）',
  );
}

// ── 进程内权威快照 ──────────────────────────────────────────────────────────
// 两份基线，缺一不可：
//   _intended  已排进写队列的形状 —— **diff 的基线**。必须同步推进，否则同一拍
//              里的第二次写会拿「上一次写之前」的形状去比，算出来的删除集是空的
//              （表现：删掉的行在重启后又回来了）。
//   _committed 已确认落库的形状 —— **自愈的基线**。落库失败时把 _intended 退回
//              到它，下一次写/重试自然把这批变更重新算出来。
let _authority = null;                 // { [collection]: Array | object | scalar }
const _intended = new Map();           // collection -> Map<docId, { ord, json }>
const _committed = new Map();          // 同上，只在 COMMIT 成功后推进
let _chain = Promise.resolve();        // 串行 flush 队列（落库顺序 = 内存推进顺序）
let _pendingOps = 0;
let _lastError = null;
let _retryTimer = null;
// v2 D-1 多写者状态
const _gen = new Map();                // collection -> 代际号（权威被替换 / 重载即 +1）
const _versions = new Map();           // collection -> 库侧版本号（store_collection_versions）
let _versionsAvailable = false;        // 版本表是否存在（老库未跑迁移时降级：只靠 NOTIFY，重连后整库重载）
let _defaults = null;                  // loadStore 传入的 DEFAULT_STORE，按集合重载时补空集合形状
export const NOTIFY_CHANNEL = 'store_documents';
export const PROCESS_ID = `${os.hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
const RELOAD_DEBOUNCE_MS = 50;
let _listener = null;                  // { client, status, reconnects, timer }
const _reloadQueued = new Set();

export function isLoaded() {
  return _authority !== null;
}

/** 测试用：丢弃进程态，下次 loadStore() 重新水化。 */
export function _reset() {
  _authority = null;
  _intended.clear();
  _committed.clear();
  _chain = Promise.resolve();
  _pendingOps = 0;
  _lastError = null;
  if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
  _gen.clear();
  _versions.clear();
  _versionsAvailable = false;
  _defaults = null;
  _reloadQueued.clear();
  _boxes.clear();
  if (_keyChangeOff) { try { _keyChangeOff(); } catch { /* 门面已换 */ } _keyChangeOff = null; }
  stopChangeListener();
}

/** 当前代际（测试 / 诊断用）。 */
export function generationOf(collection) {
  return _gen.get(collection) || 0;
}
function bumpGen(collection) {
  const g = (_gen.get(collection) || 0) + 1;
  _gen.set(collection, g);
  return g;
}

/**
 * 启动水化：一条查询取回全表，按 (collection, ord) 有序重建数组。
 * 顺序必须逐位还原 —— file 版数组的平票序就是插入序，很多 compare 函数把它
 * 当作最终决胜键（compareConvRows 的 id 决胜之外，还有一批 .find() 取首个）。
 */
export const STORE_SELECT_SQL =
  'SELECT collection, doc_id, ord, data FROM store_documents ORDER BY collection, ord, doc_id';

/**
 * 行 → store 对象。**唯一**的重建实现 —— 启动水化、迁移脚本的回读对账、导出
 * 脚本、verify 脚本全走这一个函数。四份各写各的重建逻辑，迟早在某个边角形状上
 * 分叉（这次就是「空集合在库里零行，回读成 undefined 而不是 []」）。
 */
export function rowsToStore(rows, defaults) {
  // 先按 DEFAULT_STORE 的顺序把键铺好，再灌数据：顶层键序因此与 file 版一致，
  // JSON 镜像才能和原来的 store.json 逐字节对得上（verify 脚本靠这个判断镜像
  // 是不是还活着）。表里有、defaults 里没有的集合追加在后面，不丢。
  const out = {};
  for (const key of Object.keys(defaults || {})) out[key] = undefined;
  for (const r of rows) {
    if (r.doc_id === SINGLETON_ID) {
      out[r.collection] = r.data && r.data.v !== undefined ? r.data.v : r.data;
      continue;
    }
    if (!Array.isArray(out[r.collection])) out[r.collection] = [];
    out[r.collection].push(r.data);
  }
  return fillStoreDefaults(out, defaults);
}

/**
 * 缺省补全。**对账的两侧都要过这一道**：PG 侧空集合是零行、回读成 undefined，
 * JSON 侧则实实在在写着 `[]` —— 只补一侧，对账会红在一堆「源 0 行 / 库 0 行」
 * 这种看着自相矛盾的行上。
 */
export function fillStoreDefaults(obj, defaults) {
  const out = obj;
  for (const [key, def] of Object.entries(defaults || {})) {
    if (Array.isArray(def)) {
      if (!Array.isArray(out[key])) out[key] = [];
    } else if (def && typeof def === 'object') {
      if (!out[key] || typeof out[key] !== 'object' || Array.isArray(out[key])) {
        out[key] = structuredClone(def);
      }
    }
  }
  // defaults 里声明了、但既无行也无缺省值的键（标量单例首次启动）不该以
  // undefined 留在对象上 —— JSON.stringify 会把它整键丢掉，键序就漂了。
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

export async function loadStore(defaults) {
  hookKeyChange();
  const { rows } = await getPool().query(STORE_SELECT_SQL);
  const out = rowsToStore(rows, defaults);
  _defaults = defaults || null;
  _authority = out;
  _intended.clear();
  _committed.clear();
  _boxes.clear();
  for (const r of rows) {
    const json = JSON.stringify(r.data);
    let entry = { ord: r.ord, json };
    if (vaultOn(r.collection)) {
      // 水化时没有人解锁：叶子都是占位；密文收进旁表，内存行保持干净
      takeBox(r.collection, r.data, r.doc_id);
      entry = { ord: r.ord, json, mem: JSON.stringify(r.data) };
    }
    for (const map of [_intended, _committed]) {
      let m = map.get(r.collection);
      if (!m) { m = new Map(); map.set(r.collection, m); }
      m.set(r.doc_id, entry);
    }
  }
  // 整库重新水化 = 每个集合都换了权威 → 全部代际 +1，任何还活着的旧视图副本作废。
  for (const key of Object.keys(out)) bumpGen(key);
  await loadVersions();
  Metrics.setGauge('store_pg_rows', rows.length);
  return _authority;
}

/** 版本表读取；表不存在（迁移 2026_09_store_pg_versions 未跑）则降级，只告警一次。 */
async function loadVersions() {
  try {
    const { rows } = await getPool().query('SELECT collection, version FROM store_collection_versions');
    _versions.clear();
    for (const r of rows) _versions.set(r.collection, Number(r.version));
    _versionsAvailable = true;
  } catch (err) {
    if (err && err.code === '42P01') {
      if (_versionsAvailable !== false || _versions.size) _versions.clear();
      _versionsAvailable = false;
      console.warn('[store-pg] store_collection_versions 不存在（未跑 2026_09_store_pg_versions 迁移）：'
        + '多写者仍靠 NOTIFY 工作，但监听断线重连后只能整库重载，无法按版本对账');
      return;
    }
    throw err;
  }
}

// ── 用户内容的密封（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §8.2，lib/vault-codec.mjs）─────────
// 权威快照里：解锁着的人，他的行是明文；其余人是占位 `⟨sealed⟩`。落库时封、比指纹复用旧密文；
// 解锁 / 上锁通知时就地开 / 锁这个人的行。**不 bumpGen**：开锁只换内存形状、不换落盘形状，而 bumpGen
// 会让别的请求手里的副本在写时被跳过（collectionsOf）——那等于一个人解锁，别人的写丢了。
// 别的请求手里副本里的旧形状，在它落库时由 prepareEntry 的 syncRow 纠正。
let _ownerFieldOf = null;   // store.mjs 给：集合 → 持有者字段（与删号同一张 USER_SCOPED 表）
const _vaultStats = { sealed: 0, reused: 0, fallback: 0, orphan: 0, opened: 0, locked: 0, corrupt: 0 };
// 每行的密文与指纹**不挂在行上**，放在这张旁表里（collection → docId → { box, fp }）：权威里的行于是保持干净——
// 不然它们会跟着 API 响应、工具结果（直接 JSON 交给模型）一起出去，一行几百字节的密文全算 token。
// 编解码要用时临时挂上、用完摘掉（withBox）。
const _boxes = new Map();

function boxesOf(collection) {
  let m = _boxes.get(collection);
  if (!m) { m = new Map(); _boxes.set(collection, m); }
  return m;
}

/** 行上若带着密文（刚从库里读出来的落盘形状），收进旁表、从行上摘掉。 */
function takeBox(collection, row, docId) {
  if (!row || typeof row !== 'object' || !row.__sealed) return;
  boxesOf(collection).set(docId, { box: row.__sealed, fp: row.__sealed_fp || {} });
  delete row.__sealed;
  delete row.__sealed_fp;
}

/** 临时把旁表里的密文挂回行上跑 fn，跑完摘掉；fn 改了密文（sealRow 的结果）就写回旁表。 */
function withBox(collection, row, docId, fn) {
  const m = boxesOf(collection);
  const b = m.get(docId);
  if (b) { row.__sealed = b.box; row.__sealed_fp = b.fp; }
  try {
    return fn();
  } finally {
    delete row.__sealed;
    delete row.__sealed_fp;
  }
}

export function configureVault({ ownerFieldOf }) {
  _ownerFieldOf = typeof ownerFieldOf === 'function' ? ownerFieldOf : null;
  hookKeyChange();
}

function vaultOn(collection) {
  return !!_ownerFieldOf && isSealedCollection(collection) && vaultMode() !== 'off';
}

function addStats(s) {
  for (const k of Object.keys(_vaultStats)) if (s[k]) _vaultStats[k] += s[k];
}

/**
 * 一行 → diff 用的条目 { ord, json(落盘形状), mem?(内存形状) }，以及「跟上一版比没变」。
 * 没开 vault 的集合与原来逐字一样：比 JSON。开了的：先让叶子跟持有者此刻的钥匙一致，
 * 再比**内存形状**——没变就沿用上一版的落盘形状（不重封、不 upsert）；变了才封。
 */
function prepareEntry(collection, row, i, before, docId) {
  if (!vaultOn(collection) || !row || typeof row !== 'object') {
    const json = JSON.stringify(row);
    const same = !!before && before.ord === i && before.json === json;
    return { entry: same ? before : { ord: i, json }, same };
  }
  const ownerId = row[_ownerFieldOf(collection)];
  takeBox(collection, row, docId); // 万一有人把落盘形状塞回了内存（迁移脚本、补写），先收走
  addStats(withBox(collection, row, docId, () => syncRow({ collection, row, ownerId, docId })));
  const mem = JSON.stringify(row);
  if (before && before.mem === mem) {
    if (before.ord === i) return { entry: before, same: true };
    return { entry: { ord: i, json: before.json, mem }, same: false };
  }
  const out = withBox(collection, row, docId, () => sealRow({ collection, row, ownerId, docId, mode: vaultMode() }));
  addStats(out);
  if (out.fallback) Metrics.incr('vault_seal_fallback_total', out.fallback);
  // 新密文与指纹进旁表（明文叶子留在内存行上，给解锁着的人）
  if (out.row.__sealed) boxesOf(collection).set(docId, { box: out.row.__sealed, fp: out.row.__sealed_fp || {} });
  else boxesOf(collection).delete(docId);
  const json = JSON.stringify(out.row);
  return { entry: { ord: i, json, mem }, same: !!before && before.ord === i && before.json === json };
}

/** 解锁 / 上锁通知：把这个人在权威里的行就地开 / 锁，只换 diff 基线的内存形状（落盘形状没变）。 */
function syncUser(userId) {
  if (!_authority || !_ownerFieldOf || vaultMode() === 'off') return;
  for (const collection of Object.keys(_authority)) {
    if (!isSealedCollection(collection)) continue;
    const arr = _authority[collection];
    const field = _ownerFieldOf(collection);
    if (!Array.isArray(arr) || !field) continue;
    const intended = _intended.get(collection);
    const committed = _committed.get(collection);
    for (let i = 0; i < arr.length; i++) {
      const row = arr[i];
      if (!row || row[field] !== userId) continue;
      const docId = docIdOf(collection, row, i);
      if (!boxesOf(collection).has(docId)) continue;
      const st = withBox(collection, row, docId, () => syncRow({ collection, row, ownerId: userId, docId }));
      addStats(st);
      if (!st.opened && !st.locked) continue;
      const mem = JSON.stringify(row);
      // 条目在 _intended / _committed / 在途的 _mark 之间共用、只读——换新对象，不原地改
      for (const map of [intended, committed]) {
        const e = map?.get(docId);
        if (e) map.set(docId, { ...e, mem });
      }
    }
  }
}

/**
 * 恢复演练（§13.3 3.5，lib/vault-restore-check.mjs）：这个人在各密封集合里带密文的行，此刻开着几行、还是占位几行。
 * 调用方先让他的钥匙在 KeyCache 里（解锁通知已经把能开的都开了）；还是占位 = 钥匙对不上或密文坏了。只数，不改，不回内容。
 */
export function ownerSealedState(userId) {
  const out = { rows: 0, open: 0, placeholder: 0 };
  if (!_authority || !_ownerFieldOf) return out;
  for (const collection of Object.keys(_authority)) {
    if (!isSealedCollection(collection)) continue;
    const arr = _authority[collection];
    const field = _ownerFieldOf(collection);
    if (!Array.isArray(arr) || !field) continue;
    for (let i = 0; i < arr.length; i++) {
      const row = arr[i];
      if (!row || row[field] !== userId || !boxesOf(collection).has(docIdOf(collection, row, i))) continue;
      out.rows += 1;
      if (rowHasPlaceholder(row)) out.placeholder += 1; else out.open += 1;
    }
  }
  return out;
}

/**
 * 存量迁移（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §13.3 3.3，lib/vault-migrate.mjs）：把这个人在各密封集合里**还是明文**的行
 * 重封一遍。调用方先让他的钥匙在 KeyCache 里。
 *
 * 原理：这些行从库里读进来就是明文（vault 打开之前写的），水化时内存形状 = 落盘形状，prepareEntry 比下来「没变」，
 * 永远不会主动重封。这里把它们在 diff 基线上的内存形状抹掉，再对这几个集合跑一次 persistStore——变成「变了」，
 * 照常走封 → upsert。别人的行基线没动，比下来没变，不写。
 *
 * 「还要封」的判据是试封一次：有叶子要新封（钥匙在）或要退回明文（钥匙不在，干跑时就是这样——干跑不向 broker 要钥匙）。
 * 已封的行只会「复用旧密文」，所以跑第二遍是 0（幂等）。占位却没有密文的行（vault_orphan）记数、不动。
 * @returns {{ collections: Record<string, number>, rows: number, orphans: number, done: Promise }}
 *   done：落库链（调用方 await 它再看 flushStore 的 lastError）
 */
export function resealOwnerRows(userId, { dryRun = false } = {}) {
  if (!_authority) throw new Error('[store-pg] 未水化');
  if (!_ownerFieldOf || vaultMode() === 'off') throw new Error('[store-pg] resealOwnerRows 需要 VAULT_MODE 开着');
  const out = { collections: {}, rows: 0, orphans: 0, done: Promise.resolve() };
  const touched = {};
  for (const collection of Object.keys(_authority)) {
    if (!isSealedCollection(collection)) continue;
    const arr = _authority[collection];
    const field = _ownerFieldOf(collection);
    if (!Array.isArray(arr) || !field) continue;
    const intended = _intended.get(collection);
    let n = 0;
    for (let i = 0; i < arr.length; i++) {
      const row = arr[i];
      if (!row || row[field] !== userId) continue;
      const docId = docIdOf(collection, row, i);
      let probe;
      try {
        probe = withBox(collection, row, docId, () => sealRow({ collection, row, ownerId: userId, docId, mode: 'shadow' }));
      } catch (e) {
        if (e?.code !== 'vault_orphan') throw e;
        out.orphans += 1;
        continue;
      }
      if (!(probe.sealed + probe.fallback)) continue;
      n += 1;
      if (!dryRun && intended?.has(docId)) intended.set(docId, { ...intended.get(docId), mem: undefined });
    }
    if (n) { out.collections[collection] = n; out.rows += n; touched[collection] = arr; }
  }
  if (!dryRun && out.rows) out.done = persistStore(touched);
  return out;
}

// ── 请求视图（隔离副本）──────────────────────────────────────────────────────
// readStore() 在 pg 模式返回一个 Proxy：某个集合被第一次访问时才深拷贝一份。
// 这样既保住 file 版「每次 readStore 拿到独立副本」的语义（withStoreBatch 抛错
// 回滚、handler 改了但没写盘的脏状态不外溢），又只为真正碰到的集合付拷贝成本。
// 实测（生产 3.5MB 库）：整库 JSON.parse 17.4ms / structuredClone 30.8ms，
// 而 users 0.26ms、settings 0.6ms —— 典型请求碰 3-5 个小集合，总计约 1ms。
const VIEW = Symbol('store-pg-view');

export function createStoreView() {
  if (!_authority) throw new Error('[store-pg] 未水化就读库 —— 启动时必须先 await loadStore()');
  const views = new Map();
  const gens = new Map();   // 副本拷贝时的代际；与 _gen 不等 = 权威已被别的上下文 / 进程替换

  const authority = () => {
    if (!_authority) throw new Error('[store-pg] 权威已被重置，视图失效');
    return _authority;
  };
  const materialize = (key) => {
    if (views.has(key)) {
      if (gens.get(key) === _gen.get(key)) return views.get(key);
      // 代际校验失败：读时重拷。副本上若有未落库的改动会丢——但业务方法都是「读 → 改 → 同步写」，
      // 改动从不跨 await 存活；跨 await 还拿着旧数组改的写法在 json 后端下同样早已失效。
      views.delete(key);
      gens.delete(key);
      Metrics.incr('store_pg_stale_view_refresh_total');
    }
    const src = authority()[key];
    const copy = src === undefined || src === null ? src : structuredClone(src);
    views.set(key, copy);
    gens.set(key, _gen.get(key));
    return copy;
  };

  return new Proxy(Object.create(null), {
    get(_t, key) {
      if (key === VIEW) return { views, gens };
      if (typeof key !== 'string') return undefined;
      return materialize(key);
    },
    set(_t, key, value) {
      if (typeof key !== 'string') return false;
      views.set(key, value);
      gens.set(key, _gen.get(key));
      return true;
    },
    has(_t, key) {
      if (typeof key !== 'string') return false;
      return views.has(key) ? views.get(key) !== undefined : key in authority();
    },
    deleteProperty(_t, key) {
      if (typeof key === 'string') { views.set(key, undefined); gens.set(key, _gen.get(key)); }
      return true;
    },
    ownKeys() {
      const keys = new Set(Object.keys(authority()));
      for (const [k, v] of views) { if (v === undefined) keys.delete(k); else keys.add(k); }
      return [...keys];
    },
    getOwnPropertyDescriptor(_t, key) {
      if (typeof key !== 'string') return undefined;
      const present = views.has(key) ? views.get(key) !== undefined : key in authority();
      if (!present) return undefined;
      return { value: materialize(key), writable: true, enumerable: true, configurable: true };
    },
  });
}

/** 把任意 store 对象（视图 Proxy 或普通对象）归一成「待比对的集合表」。 */
function collectionsOf(store) {
  const v = store ? store[VIEW] : null;
  // 视图：只有被 materialize 过的集合才可能被改动，其余原样跳过（这是把写路径
  // 的 diff 成本从 O(全库) 压到 O(本请求碰过的集合) 的关键）。
  if (v && v.views instanceof Map) {
    const fresh = new Map();
    for (const [key, value] of v.views) {
      if (v.gens.get(key) !== _gen.get(key)) {
        // 陈旧副本：这个上下文拷贝之后，别的上下文 / 进程已经替换了该集合的权威。拿它去 diff 会把
        // 对方新增的行判成「已删除」——这就是幻删事故的全部机理。跳过并作废，下次访问重拷。
        v.views.delete(key);
        v.gens.delete(key);
        Metrics.incr('store_pg_stale_view_skipped_total');
        continue;
      }
      fresh.set(key, value);
    }
    return fresh;
  }
  // 普通对象（迁移脚本、测试、补写重试）：全量比对。
  return new Map(Object.entries(store || {}));
}

/**
 * 落库：与快照 diff 出变更行 → 推进内存权威 → 把 SQL 排进串行队列。
 * 同步返回（保住 writeStore 的同步签名），实际提交在下一个 tick。
 */
export function persistStore(store) {
  if (!_authority) throw new Error('[store-pg] 未水化就写库');
  const changed = collectionsOf(store);
  const ops = [];

  for (const [collection, value] of changed) {
    if (value === undefined) continue;
    const prev = _intended.get(collection) || new Map();
    const next = new Map();

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const row = value[i];
        const docId = docIdOf(collection, row, i);
        if (next.has(docId)) {
          throw new Error(`[store-pg] ${collection} 主键重复：${docId}（第 ${i} 行）`);
        }
        const before = prev.get(docId);
        // 没变的行沿用上一版的那一项（同一个字符串）：每次写都给整个集合新建一份 `next`，它挂在
        // 落库链上等提交；一段不让出的同步循环里连写几百次时，每份都带着整张表的 JSON 副本，
        // 堆一会儿就满（2026-10-20 生产 OOM）。条目只读、从不原地改，共用是安全的。
        // 开了 vault 的集合在 prepareEntry 里封（落盘的是 entry.json，内存里留明文给解锁着的人）。
        const { entry, same } = prepareEntry(collection, row, i, before, docId);
        next.set(docId, entry);
        if (!same) {
          ops.push({ op: 'upsert', collection, docId, ord: i, json: entry.json });
        }
      }
    } else {
      // 对象/标量单例。标量包一层 { v } —— jsonb 存得下裸标量，但包一层后
      // 「一个集合一行 jsonb 对象」的形状是统一的，导出/巡检不用分叉。
      const json = JSON.stringify({ v: value });
      next.set(SINGLETON_ID, { ord: 0, json });
      const before = prev.get(SINGLETON_ID);
      if (!before || before.json !== json) {
        ops.push({ op: 'upsert', collection, docId: SINGLETON_ID, ord: 0, json });
      }
    }

    for (const docId of prev.keys()) {
      if (!next.has(docId)) {
        ops.push({ op: 'delete', collection, docId });
        _boxes.get(collection)?.delete(docId);
      }
    }

    // 推进内存权威。视图里的副本直接成为新权威 —— 调用方此后不再持有它
    // （下一次 readStore 会拿到新的深拷贝），所以不存在别名回写。
    _authority[collection] = value;
    // 代际 +1：别的上下文手里这个集合的副本从此作废（读时重拷、写时跳过）。写入方自己的视图
    // 现在与权威同一个数组，戳跟上，同一视图继续用也是新鲜的。
    const g = bumpGen(collection);
    const v = store ? store[VIEW] : null;
    if (v && v.gens) v.gens.set(collection, g);
    // diff 基线同步推进；已落库基线（_committed）等 COMMIT 成功才动，见 flush()。
    _intended.set(collection, next);
    ops.push({ op: '_mark', collection, next });
  }

  const writeCount = ops.filter((o) => o.op !== '_mark').length;
  if (!writeCount) return _chain;
  _pendingOps += writeCount;
  Metrics.setGauge('store_pg_pending_ops', _pendingOps);
  const touchedCollections = ops.filter((o) => o.op === '_mark').map((o) => o.collection);
  _chain = _chain.then(() => flush(ops)).catch((err) => {
    // 单批失败不能毒死整条链 —— 后续写入还要继续。把 diff 基线退回「已落库」的
    // 形状，下一次写（或 scheduleRetry 的补写）就会把这批变更重新算进去。
    _pendingOps = Math.max(0, _pendingOps - writeCount);
    for (const c of touchedCollections) {
      const done = _committed.get(c);
      if (done) _intended.set(c, new Map(done)); else _intended.delete(c);
    }
    _lastError = err;
    Metrics.incr('store_pg_write_error_total');
    console.error('[store-pg] 落库失败（内存态已推进，将在下次写入或重试时补齐）:', err && err.message);
    scheduleRetry();
  });
  return _chain;
}

async function flush(ops) {
  const done = Metrics.startTimer();
  const upserts = ops.filter((o) => o.op === 'upsert');
  const deletes = ops.filter((o) => o.op === 'delete');
  const marks = ops.filter((o) => o.op === '_mark');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    // 分批：一条语句塞太多参数会撞 PG 的 65535 参数上限，也让单条语句的解析
    // 成本变得不可控。500 行/批在 3.5MB 量级的库上通常是一次写完。
    const CHUNK = 500;
    for (let i = 0; i < upserts.length; i += CHUNK) {
      const batch = upserts.slice(i, i + CHUNK);
      const params = [];
      const tuples = batch.map((o, j) => {
        params.push(o.collection, o.docId, o.ord, o.json);
        const b = j * 4;
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::json)`;
      });
      await client.query(
        `INSERT INTO store_documents (collection, doc_id, ord, data) VALUES ${tuples.join(',')}
         ON CONFLICT (collection, doc_id)
         DO UPDATE SET ord = EXCLUDED.ord, data = EXCLUDED.data, updated_at = now()`,
        params,
      );
    }
    for (let i = 0; i < deletes.length; i += CHUNK) {
      const batch = deletes.slice(i, i + CHUNK);
      const params = [];
      const tuples = batch.map((o, j) => {
        params.push(o.collection, o.docId);
        const b = j * 2;
        return `($${b + 1}, $${b + 2})`;
      });
      await client.query(
        `DELETE FROM store_documents d USING (VALUES ${tuples.join(',')}) AS v(c, i)
         WHERE d.collection = v.c AND d.doc_id = v.i`,
        params,
      );
    }
    // v2 D-1：触碰过的集合版本 +1 并 NOTIFY 其他进程（pg_notify 在 COMMIT 时才投递，
    // 收到通知的一方重载时读到的一定是已提交的行）。
    const touched = [...new Set([...upserts, ...deletes].map((o) => o.collection))];
    if (touched.length && _versionsAvailable) {
      const { rows } = await client.query(
        `INSERT INTO store_collection_versions (collection, version)
         SELECT c, 1 FROM unnest($1::text[]) AS c
         ON CONFLICT (collection) DO UPDATE SET version = store_collection_versions.version + 1, updated_at = now()
         RETURNING collection, version`,
        [touched],
      );
      for (const r of rows) _versions.set(r.collection, Number(r.version));
    }
    for (const c of touched) {
      await client.query('SELECT pg_notify($1, $2)', [
        NOTIFY_CHANNEL,
        JSON.stringify({ c, pid: PROCESS_ID, v: _versions.get(c) ?? null }),
      ]);
    }
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* 连接已断则无需回滚 */ }
    throw err;
  } finally {
    client.release();
  }
  // 提交成功才推进 _committed —— 这是「失败即自愈」的支点。
  for (const m of marks) _committed.set(m.collection, new Map(m.next));
  _pendingOps = Math.max(0, _pendingOps - (upserts.length + deletes.length));
  _lastError = null;
  Metrics.setGauge('store_pg_pending_ops', _pendingOps);
  Metrics.incr('store_pg_flush_total');
  Metrics.observeNamed('store_pg_flush', done());
}

/** 失败后的补写：拿当前权威与 _intended 全量比一次，把差额重新排进队列。 */
function scheduleRetry(delayMs = 2000) {
  if (_retryTimer) return;
  _retryTimer = setTimeout(() => {
    _retryTimer = null;
    if (!_authority) return;
    try {
      persistStore(_authority);
    } catch (e) {
      console.error('[store-pg] 补写失败:', e && e.message);
      scheduleRetry(Math.min(delayMs * 2, 60_000));
    }
  }, delayMs);
  if (typeof _retryTimer.unref === 'function') _retryTimer.unref();
}

// ── v2 D-1：按集合重载（其他进程写了 → 换掉本进程的那份权威）────────────────
/**
 * 走 _chain 串行队列：绝不与 flush 交错。否则「本进程刚排队的 ops」会先被库态覆盖掉内存、
 * 再被 flush 重放到库里，两边都对但中间态错。重载失败只计数告警——下一条通知或重连对账会再来。
 */
export function reloadCollection(collection) {
  _chain = _chain.then(() => reloadNow(collection)).catch((err) => {
    Metrics.incr('store_pg_reload_error_total');
    console.warn(`[store-pg] 集合 ${collection} 重载失败:`, err && err.message);
  });
  return _chain;
}

async function reloadNow(collection) {
  if (!_authority) return;
  const { rows } = await getPool().query(
    'SELECT doc_id, ord, data FROM store_documents WHERE collection = $1 ORDER BY ord, doc_id',
    [collection],
  );
  let value;
  if (rows.length === 1 && rows[0].doc_id === SINGLETON_ID) {
    const d = rows[0].data;
    value = d && d.v !== undefined ? d.v : d;
  } else if (rows.length === 0) {
    const def = _defaults ? _defaults[collection] : undefined;
    value = Array.isArray(def) ? [] : def && typeof def === 'object' ? structuredClone(def) : undefined;
  } else {
    value = rows.map((r) => r.data);
  }
  const m = new Map();
  for (const r of rows) m.set(r.doc_id, { ord: r.ord, json: JSON.stringify(r.data) });
  // 别的进程写进来的是落盘形状：解锁着的人的行就地开，内存形状记进基线
  if (vaultOn(collection) && Array.isArray(value)) {
    const field = _ownerFieldOf(collection);
    boxesOf(collection).clear();
    for (const r of rows) {
      const row = r.data;
      const e = m.get(r.doc_id);
      takeBox(collection, row, r.doc_id);
      if (row && field && boxesOf(collection).has(r.doc_id)) {
        addStats(withBox(collection, row, r.doc_id, () => syncRow({ collection, row, ownerId: row[field], docId: r.doc_id })));
      }
      m.set(r.doc_id, { ...e, mem: JSON.stringify(row) });
    }
  }
  if (value === undefined) delete _authority[collection]; else _authority[collection] = value;
  _intended.set(collection, new Map(m));
  _committed.set(collection, m);
  bumpGen(collection);
  Metrics.incr('store_pg_reload_total');
}

function scheduleReload(collection) {
  if (_reloadQueued.has(collection)) return;
  _reloadQueued.add(collection);
  const t = setTimeout(() => {
    _reloadQueued.delete(collection);
    reloadCollection(collection);
  }, RELOAD_DEBOUNCE_MS);
  if (typeof t.unref === 'function') t.unref();
}

/** 通知处理（导出供测试直接喂载荷）。自己发出的通知跳过：内存态在 persistStore 时早已推进。 */
export function handleNotification(payload) {
  let msg;
  try { msg = JSON.parse(payload); } catch { return false; }
  if (!msg || typeof msg.c !== 'string') return false;
  Metrics.incr('store_pg_notify_total');
  if (msg.pid === PROCESS_ID) return false;
  if (typeof msg.v === 'number') _versions.set(msg.c, msg.v);
  scheduleReload(msg.c);
  return true;
}

/**
 * 建连 / 重连后按版本表对账：本地版本与库不一致的集合逐个重载，把断线期间错过的通知补回来。
 * 没有版本表（老库）就整库按集合重载一遍——贵，但只发生在重连。
 */
export async function reconcileVersions() {
  if (!_authority) return 0;
  let n = 0;
  if (_versionsAvailable) {
    const { rows } = await getPool().query('SELECT collection, version FROM store_collection_versions');
    for (const r of rows) {
      const v = Number(r.version);
      if (_versions.get(r.collection) !== v) { _versions.set(r.collection, v); reloadCollection(r.collection); n++; }
    }
  } else {
    for (const c of Object.keys(_authority)) { reloadCollection(c); n++; }
  }
  if (n) Metrics.incr('store_pg_reconcile_reload_total', n);
  return n;
}

/**
 * 启动变更监听：专用连接 LISTEN store_documents。断线自动重连（1s → 30s 退避），重连成功即对账。
 * 返回状态字符串：'listening' | 'reconnecting'。启动时连不上不抛——由调用方决定是否允许退化为单写者。
 */
export async function startChangeListener({ log = console } = {}) {
  if (_listener) return _listener.status;
  _listener = { client: null, status: 'starting', reconnects: 0, timer: null, log };
  await connectListener();
  return _listener.status;
}

async function connectListener() {
  const L = _listener;
  if (!L) return;
  let client;
  try {
    client = await getPool().connect();
    client.on('notification', (msg) => { if (msg.channel === NOTIFY_CHANNEL) handleNotification(msg.payload); });
    const onLost = (err) => {
      if (!_listener || _listener.client !== client) return;
      _listener.client = null;
      _listener.status = 'reconnecting';
      try { client.release(true); } catch { /* 已销毁 */ }
      Metrics.incr('store_pg_listener_lost_total');
      L.log.warn('[store-pg] 变更监听连接断开，将重连:', err && err.message);
      scheduleListenerReconnect();
    };
    client.on('error', onLost);
    client.on('end', () => onLost(new Error('connection ended')));
    await client.query(`LISTEN ${NOTIFY_CHANNEL}`);
    L.client = client;
    L.status = 'listening';
    if (L.reconnects > 0) await reconcileVersions();
  } catch (err) {
    if (client) { try { client.release(true); } catch { /* 忽略 */ } }
    L.status = 'reconnecting';
    L.log.warn('[store-pg] 变更监听建连失败，将重试:', err && err.message);
    scheduleListenerReconnect();
  }
}

function scheduleListenerReconnect() {
  const L = _listener;
  if (!L || L.timer) return;
  const delay = Math.min(1000 * 2 ** Math.min(L.reconnects, 5), 30_000);
  L.reconnects += 1;
  L.timer = setTimeout(() => { L.timer = null; connectListener(); }, delay);
  if (typeof L.timer.unref === 'function') L.timer.unref();
}

export function stopChangeListener() {
  const L = _listener;
  if (!L) return;
  _listener = null;
  if (L.timer) clearTimeout(L.timer);
  if (L.client) { try { L.client.release(true); } catch { /* 忽略 */ } }
}

/** 写者模型（/healthz 用）：监听在线 = 多进程各持快照也一致；否则退回单写者假设。 */
export function writerModel() {
  return _listener && _listener.status === 'listening' ? 'multi-process-notify' : 'single-process-snapshot';
}

/** 等待在途落库完成（SIGTERM 排空、迁移脚本收尾、测试断言前用）。 */
export async function flushStore() {
  await _chain.catch(() => {});
  return { pending: _pendingOps, lastError: _lastError ? _lastError.message : null };
}

/** 只读权威快照（导出脚本 / 对账用；不要拿它当可写对象）。 */
export function authoritySnapshot() {
  return _authority;
}

export function pgStoreStats() {
  let rows = 0;
  for (const m of _committed.values()) rows += m.size;
  return {
    loaded: _authority !== null,
    collections: _authority ? Object.keys(_authority).length : 0,
    rows,
    pending: _pendingOps,
    lastError: _lastError ? _lastError.message : null,
    listener: _listener ? _listener.status : 'off',
    versions_table: _versionsAvailable,
    process_id: PROCESS_ID,
    vault: { mode: (() => { try { return vaultMode(); } catch { return 'invalid'; } })(), ...structuredClone(_vaultStats) },
  };
}

export default { storeBackendName, usePgStore, loadStore, createStoreView, persistStore, flushStore };
