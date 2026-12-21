// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 假内核：host.kernel 的每个键都有一个内存实现，形状与
 * core/kernel/contract/host.mjs 的 KERNEL_KEYS 一致。行为最小但正确：存了能读回、发了能收到、记了能查。
 * 不 import 旧树，不 import 任何模块。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { KERNEL_KEYS, COLLECTION_STORAGES } from '../kernel/contract/host.mjs';
import { vaultPort } from '../kernel/contract/vault-port.mjs';

const userAls = new AsyncLocalStorage();
const legacyVault = { async seal(userId, buf) { return { sealed: true, userId, data: Buffer.from(buf).toString('base64') }; }, async open(userId, sealed) { if (!sealed?.sealed || sealed.userId !== userId) throw new Error('vault: not sealed for this user'); return Buffer.from(sealed.data, 'base64'); } };

function makeRng(seed = 42) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000; };
}

function matches(row, filter) {
  if (!filter) return true;
  if (typeof filter === 'function') return !!filter(row);
  return Object.entries(filter).every(([k, v]) => row[k] === v);
}

/** 文档集合与账本集合的内存引擎；scoped(collections) 给模块一份只认自己集合的句柄。 */
export function createStoreEngine({ rng = makeRng(), now = () => Date.now() } = {}) {
  const docs = new Map();     // name -> Map(id -> row)
  const ledgers = new Map();  // name -> Map(partitionKey -> row[])
  const nextId = () => `id_${Math.floor(rng() * 1e12).toString(36)}`;
  const specs = new Map();    // name -> spec（谁声明的）
  // 落盘次数（与真引擎 stats().writes 同口径）：tx 之外每次写算一次；tx 里的写攒着，tx 收口时有写就算一次
  let writes = 0; let txDepth = 0; let txDirty = false;
  const wrote = () => { if (txDepth > 0) txDirty = true; else writes += 1; };
  function declare(moduleName, collections) {
    for (const [name, spec] of Object.entries(collections ?? {})) {
      const owner = specs.get(name)?.owner;
      if (owner && owner !== moduleName) throw new Error(`store: collection "${name}" already owned by ${owner}`);
      specs.set(name, { owner: moduleName, ...spec, storage: spec.storage ?? 'doc' });
      if (!COLLECTION_STORAGES.includes(specs.get(name).storage)) throw new Error(`store: bad storage for ${name}`);
      if (specs.get(name).storage === 'ledger') { if (!ledgers.has(name)) ledgers.set(name, new Map()); }
      else if (!docs.has(name)) docs.set(name, new Map());
    }
  }
  function col(moduleName, name) {
    const spec = specs.get(name);
    if (!spec || spec.owner !== moduleName) throw new Error(`store-cross-slice: ${moduleName} may not touch collection "${name}" (owner: ${spec?.owner ?? 'nobody'})`);
    if (spec.storage !== 'doc') throw new Error(`store: "${name}" is a ledger, use s.ledger()`);
    const m = docs.get(name);
    return {
      all: (filter) => [...m.values()].filter((r) => matches(r, filter)).map((r) => structuredClone(r)),
      get: (id) => (m.has(id) ? structuredClone(m.get(id)) : null),
      insert: (row) => { const r = structuredClone(row); r.id ??= nextId(); if (m.has(r.id)) throw new Error(`store: duplicate id ${r.id} in ${name}`); m.set(r.id, r); wrote(); return structuredClone(r); },
      update: (id, patch) => { if (!m.has(id)) return null; const r = { ...m.get(id), ...structuredClone(patch), id }; m.set(id, r); wrote(); return structuredClone(r); },
      remove: (id) => { const had = m.delete(id); if (had) wrote(); return had; },
      count: (filter) => [...m.values()].filter((r) => matches(r, filter)).length,
    };
  }
  function ledger(moduleName, name) {
    const spec = specs.get(name);
    if (!spec || spec.owner !== moduleName) throw new Error(`store-cross-slice: ${moduleName} may not touch ledger "${name}" (owner: ${spec?.owner ?? 'nobody'})`);
    if (spec.storage !== 'ledger') throw new Error(`store: "${name}" is a doc collection, use s.col()`);
    const m = ledgers.get(name);
    const key = (partition) => { if (!Array.isArray(partition) || partition.length !== spec.partition.length) throw new Error(`store: ledger ${name} partition must be [${spec.partition.join(', ')}]`); return partition.join('\u0000'); };
    return {
      append: (partition, row) => { const k = key(partition); if (!m.has(k)) m.set(k, []); const r = structuredClone(row); r.seq = m.get(k).length + 1; m.get(k).push(r); return structuredClone(r); },
      read: (partition, { after = 0, limit = Infinity } = {}) => (m.get(key(partition)) ?? []).filter((r) => r.seq > after).slice(0, limit).map((r) => structuredClone(r)),
      rewrite: (partition, fn) => { const k = key(partition); const next = fn((m.get(k) ?? []).map((r) => structuredClone(r))); if (!Array.isArray(next)) throw new Error(`store: ledger ${name} rewrite must return an array`); const rows = next.map((r, i) => ({ ...structuredClone(r), seq: i + 1 })); m.set(k, rows); return rows.map((r) => structuredClone(r)); },
      dropPartition: (partition) => m.delete(key(partition)),
      listPartitions: (ownerId) => [...m.keys()].map((k) => k.split('\u0000')).filter((p) => p[0] === String(ownerId)),
    };
  }
  function scoped(moduleName, collections) {
    declare(moduleName, collections);
    const s = { col: (name) => col(moduleName, name), ledger: (name) => ledger(moduleName, name), tx: async (fn) => { txDepth += 1; try { return await fn(s); } finally { txDepth -= 1; if (txDepth === 0 && txDirty) { txDirty = false; writes += 1; } } },
      dropRequestCache: () => {}, now: () => Number(now()),
      flush: async () => ({ pending: 0, lastError: null }), stats: () => ({ writes }) };   // 与真引擎同形（内存引擎没有请求级缓存、没有落库链）；now 与假内核的 platform.clock 同一个钟
    return s;
  }
  /** 测试用：按 ownerKey 删一个用户的全部行（wipe 的机制半边）。 */
  function wipeUser(userId) {
    for (const [name, spec] of specs) {
      if (spec.storage === 'doc') { const m = docs.get(name); for (const [id, r] of m) if (spec.ownerKey && r[spec.ownerKey] === userId) m.delete(id); }
      else { const m = ledgers.get(name); for (const k of [...m.keys()]) if (k.split('\u0000')[0] === String(userId)) m.delete(k); }
    }
  }
  return { scoped, wipeUser, _docs: docs, _ledgers: ledgers, _specs: specs };
}

export function createEventBus() {
  const handlers = new Map(); const log = [];
  return {
    emit(name, payload) { log.push({ name, payload }); for (const h of handlers.get(name) ?? []) { try { h(payload, name); } catch (e) { log.push({ name, error: String(e?.message ?? e) }); } } },
    on(name, h) { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name).add(h); return () => handlers.get(name).delete(h); },
    _log: log,
  };
}

/** 假内核：KERNEL_KEYS 每个键一个内存实现；_records 里能看到它收到的一切。 */
export function createFakeKernel({ seed = 42, now = Date.parse('2026-11-03T00:00:00Z') } = {}) {
  const rng = makeRng(seed);
  let clock = now;
  const records = { log: [], notifications: [], mails: [], sms: [], queued: [], llm: [] };
  const answers = new Map();  // llm task -> (input) => output
  const users = new Map();
  const flags = new Set();
  const engine = createStoreEngine({ rng, now: () => clock });
  const events = createEventBus();
  const kernel = {
    store: engine,   // 模块拿到的是 scoped 后的句柄，见 fake-host.mjs
    llm: {
      answers,
      /** 回形与真内核一致：{ content, text, json, … }（text 与 content 同值，调用方读哪个都行）。answers.get(task) 给的对象缺一个键就补上。 */
      async complete(task, input, opts = {}) {
        records.llm.push({ task, input, opts });
        const fn = answers.get(task);
        const out = fn ? await fn(input, opts) : { text: '', content: '', json: null, task };
        if (out && typeof out === 'object') { if (out.text === undefined && out.content !== undefined) out.text = out.content; if (out.content === undefined && out.text !== undefined) out.content = out.text; }
        return out;
      },
      /** 流式：answers.get(task) 可以返回 { text, tools } 或一个 async 迭代器；缺省只发一个 stop。 */
      async *stream(task, input, opts = {}) {
        records.llm.push({ task, input, opts, stream: true });
        const fn = answers.get(task); const out = fn ? await fn(input, opts) : null;
        if (out && typeof out[Symbol.asyncIterator] === 'function') { yield* out; return; }
        if (out?.text) yield { type: 'text', text: out.text };
        for (const t of out?.tools ?? []) yield { type: 'tool_use', name: t.name, input: t.input, id: `tu_${records.llm.length}` };
        yield { type: 'stop', reason: out?.tools?.length ? 'tool_use' : 'end', usage: { input_tokens: 0, output_tokens: 0 } };   // 契约：reason ∈ end | tool_use | max_tokens | refusal，带 usage
      },
      async embed(texts) { return texts.map((t) => { let h = 0; for (const c of String(t)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return [h % 97 / 97, (h >> 8) % 97 / 97, (h >> 16) % 97 / 97]; }); },
      registerKeyProvider(fn) { kernel.llm._keyProvider = fn; },
      // 路由出口的用量账（与真内核同形）：假内核不出站，登记只记下来；归属的作用域照跑 fn
      registerUsageLedger(fn) { kernel.llm._usageLedger = fn; },
      withUsageAttribution(_attr, fn) { return fn(); },
      meter(entry) { (kernel.llm._metered ||= []).push(entry); return true; },
      meterEmbedding(entry) { (kernel.llm._embedMetered ||= []).push(entry); return true; },
    },
    events,
    jobs: { enqueue(name, payload, opts = {}) { const job = { id: `job_${records.queued.length + 1}`, name, payload, opts }; records.queued.push(job); return job; }, async runAll(run) { for (const j of records.queued.splice(0)) await run(j); } },
    http: {
      sendJson(res, status, body) { res.statusCode = status; res.setHeader?.('content-type', 'application/json'); res.end(JSON.stringify(body)); },
      sendError(res, status, code, message) { kernel.http.sendJson(res, status, { error: code, message }); },
      async readBody(req) { return req.body ?? {}; },
    },
    notify: { async send(userId, kind, payload) { records.notifications.push({ userId, kind, payload }); } },
    comms: { async email(to, template, data) { records.mails.push({ to, template, data }); }, async sms(to, text) { records.sms.push({ to, text }); } },
    // vault：与真内核同形——vault-port 门面的惰性代理（seal / unlock / secrets / llmKeys 四组 + seal.fs）；没登记时 createFakeHost 装 off 缺省。
    // 旧的 { seal(userId, buf), open(userId, sealed) } 两件保留在 vault.legacy 上给老测试。
    // 测试往 kernel.vault 上直接赋值（ensureSession = …、unlock = {…}）照旧生效：赋过的键优先于门面。
    vault: new Proxy({}, {
      get(overrides, key) {
        if (key in overrides) return overrides[key];
        if (key === 'legacy') return legacyVault;
        if (key === 'port') return vaultPort;
        let p; try { p = vaultPort(); } catch { return undefined; }
        return p[key];
      },
      set(overrides, key, value) { overrides[key] = value; return true; },
      deleteProperty(overrides, key) { delete overrides[key]; return true; },
      has(overrides, key) { if (key in overrides) return true; try { return key in vaultPort(); } catch { return false; } },
    }),
    identity: {
      users,
      setUser(id, props = {}) { users.set(id, { id, tier: 'free', lang: 'zh', tz: 'Asia/Singapore', ...props }); return users.get(id); },
      userOf(req) { return req?.user ?? null; },
      tierOf(id) { return users.get(id)?.tier ?? 'free'; },
      langOf(id) { return users.get(id)?.lang ?? 'en'; },
      tzOf(id) { return users.get(id)?.tz ?? 'UTC'; },
      exists(id) { return users.has(id); },
      // 12-04 账号封禁：setUser(id, { banned_at, ban_until? }) 摆一个被封的人；与真内核同形，封着回 { until }
      banOf(id) { const u = users.get(id); return u?.banned_at && (!u.ban_until || clock < Date.parse(u.ban_until)) ? { until: u.ban_until || null } : null; },
      // 以用户身份运行（真内核 identity 的 runAsUser / currentUserId，AsyncLocalStorage）：任务里给同意闸与钥匙取用认人
      runAsUser(id, fn) { return userAls.run({ userId: id }, fn); },
      currentUserId() { return userAls.getStore()?.userId ?? null; },
    },
    platform: {
      flags: { isEnabled: (name) => flags.has(name), enable: (name) => flags.add(name), disable: (name) => flags.delete(name) },
      metrics: { inc() {}, observe() {}, gauge() {} },
      clock: { now: () => clock, advance: (ms) => { clock += ms; return clock; }, iso: () => new Date(clock).toISOString() },
      rng,
      randomId: () => `id_${Math.floor(rng() * 1e12).toString(36)}`,
    },
    log: null,
  };
  const mkLog = (fields = {}) => ({ info: (...a) => records.log.push({ level: 'info', fields, a }), warn: (...a) => records.log.push({ level: 'warn', fields, a }), error: (...a) => records.log.push({ level: 'error', fields, a }), child: (more) => mkLog({ ...fields, ...more }) });
  kernel.log = mkLog();
  for (const k of KERNEL_KEYS) if (!(k in kernel)) throw new Error(`fake kernel missing ${k}`);
  kernel._records = records;
  return kernel;
}
