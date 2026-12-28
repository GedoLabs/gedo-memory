// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 模块 manifest 的形状与校验。
 * 读每个模块的 manifest.mjs 装配一切；守卫 manifest-schema 在启动期与 CI 各跑一遍。
 * 这个目录只 import 自己。
 */
import { MODULES, LAYERS, SAME_LAYER_ALLOWED, isModule } from './modules.mjs';

const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const EVENT_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const COLLECTION_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;   // 旧集合名带下划线（oauth_clients、usage_events…），数据不迁，名字照旧

/**
 * manifest 可选的装载器键：每个都是 () => import('./x.mjs')，没有就是「本模块没有这一类东西」。
 * 各文件导出的工厂形状见 ./host.mjs 顶部：api → createApi(host)、wipe → createWipe(host)（删号前内核逐模块调）。
 */
// config → 导出 configFromEnv(env)：本模块从环境变量读的那一组键（旧 env → host.config 的对应收在模块自己一处），组合根并进该模块的 host.config（11-17）
export const LOADER_KEYS = Object.freeze(['api', 'routes', 'store', 'tools', 'context', 'afterTurn', 'roles', 'llmTasks', 'jobs', 'wipe', 'providePorts', 'config']);

/** 校验一份 manifest；不过就抛，模块进不了组合根。 */
export function assertManifest(m) {
  if (!m || typeof m !== 'object') throw new Error('manifest: not an object');
  const where = `manifest ${m.name ?? '?'}`;
  if (!NAME_RE.test(String(m.name ?? ''))) throw new Error(`${where}: bad name`);
  if (!isModule(m.name)) throw new Error(`${where}: not in MODULES (${MODULES.join(', ')})`);
  if (m.layer !== LAYERS[m.name]) throw new Error(`${where}: layer ${m.layer} ≠ LAYERS[${m.name}] = ${LAYERS[m.name]}`);
  if (!Number.isInteger(m.contract) || m.contract < 1) throw new Error(`${where}: contract must be a positive integer`);
  // ports：本模块需要宿主给的端口名（引擎这类模块声明；由上层模块的 providePorts 提供，组合根注入 host.ports）
  if (m.ports !== undefined && (!Array.isArray(m.ports) || m.ports.some((p) => typeof p !== 'string'))) throw new Error(`${where}: ports must be an array of port names`);
  for (const key of ['events', 'subscribes', 'deps']) {
    if (m[key] !== undefined && !Array.isArray(m[key])) throw new Error(`${where}: ${key} must be an array`);
  }
  // 事件名 = 发布模块名 + '.' + 事件（connect.intake_accepted、records.saved、tasks.system_message）：一个名字只有一个发布者
  for (const e of m.events ?? []) {
    if (!EVENT_RE.test(e)) throw new Error(`${where}: bad event name "${e}"`);
    if (!e.startsWith(`${m.name}.`)) throw new Error(`${where}: event "${e}" must be prefixed with the publisher "${m.name}."`);
  }
  for (const e of m.subscribes ?? []) if (!EVENT_RE.test(e)) throw new Error(`${where}: bad subscribed event "${e}"`);
  for (const d of m.deps ?? []) {
    if (!isModule(d)) throw new Error(`${where}: dep "${d}" is not a module`);
    if (d === m.name) throw new Error(`${where}: depends on itself`);
    const up = LAYERS[d] > LAYERS[m.name];
    const same = LAYERS[d] === LAYERS[m.name] && !SAME_LAYER_ALLOWED.includes(`${m.name}->${d}`);
    if (up || same) throw new Error(`${where}: dep "${d}" (L${LAYERS[d]}) is not below L${LAYERS[m.name]} — go through events or registries`);
  }
  if (m.collections !== undefined) {
    if (!m.collections || typeof m.collections !== 'object') throw new Error(`${where}: collections must be an object`);
    for (const [c, spec] of Object.entries(m.collections)) {
      if (!COLLECTION_RE.test(c)) throw new Error(`${where}: bad collection name "${c}"`);
      if (!spec || typeof spec !== 'object') throw new Error(`${where}: collections.${c} must be an object ({ ownerKey, tier?, sealed?, … })`);
      if (spec.sealed !== undefined && !Array.isArray(spec.sealed)) throw new Error(`${where}: collections.${c}.sealed must be an array`);
      if (spec.storage !== undefined && !['doc', 'ledger'].includes(spec.storage)) throw new Error(`${where}: collections.${c}.storage must be 'doc' or 'ledger'`);
      if (spec.storage === 'ledger' && !Array.isArray(spec.partition)) throw new Error(`${where}: ledger collection ${c} needs partition: [fields]`);
      // 密封声明（sovereignty 的覆盖闸 checkSealDeclarations 再细查）：seal ∈ sealed / plain / deferred
      if (spec.seal !== undefined && !['sealed', 'plain', 'deferred'].includes(spec.seal)) throw new Error(`${where}: collections.${c}.seal must be sealed / plain / deferred`);
      // 多余的键（tier、keepPlaintext、plaintext…）放行：密封迁移器按它们遍历，不认识的键不碍事
    }
  }
  for (const key of ['fileTracks', 'uploadPrefixes', 'purposes']) {
    if (m[key] !== undefined && !Array.isArray(m[key])) throw new Error(`${where}: ${key} must be an array`);
  }
  for (const key of LOADER_KEYS) {
    if (m[key] !== undefined && typeof m[key] !== 'function') throw new Error(`${where}: ${key} must be a loader function () => import(...)`);
  }
  return m;
}

/**
 * 校验一组 manifest 放在一起是否成立：名字不重、事件名只有一个发布者、每个集合只有一个 owner、
 * 订阅的事件有人发（内核自己发的 kernel.* 不在哪份 manifest 里，谁都能订）、deps 无环。返回 { byName, eventOwner, collectionOwner }。
 */
export function assertManifestSet(list) {
  const byName = new Map();
  const eventOwner = new Map();
  const collectionOwner = new Map();
  for (const m of list) {
    assertManifest(m);
    if (byName.has(m.name)) throw new Error(`manifest set: duplicate module "${m.name}"`);
    byName.set(m.name, m);
    for (const e of m.events ?? []) {
      if (eventOwner.has(e)) throw new Error(`manifest set: event "${e}" published by both ${eventOwner.get(e)} and ${m.name}`);
      eventOwner.set(e, m.name);
    }
    for (const c of Object.keys(m.collections ?? {})) {
      if (collectionOwner.has(c)) throw new Error(`manifest set: collection "${c}" owned by both ${collectionOwner.get(c)} and ${m.name}`);
      collectionOwner.set(c, m.name);
    }
  }
  for (const m of list) {
    for (const d of m.deps ?? []) if (!byName.has(d)) throw new Error(`manifest ${m.name}: dep "${d}" is not in this set`);
    for (const e of m.subscribes ?? []) if (!eventOwner.has(e) && !e.startsWith('kernel.')) throw new Error(`manifest ${m.name}: subscribes "${e}" but nobody publishes it`);
  }
  // deps 无环（层序已保证向下，这里再守一遍，同层点名对也不许成环）
  const state = new Map();
  const visit = (n, trail) => {
    if (state.get(n) === 'done') return;
    if (state.get(n) === 'active') throw new Error(`manifest set: dependency cycle ${[...trail, n].join(' -> ')}`);
    state.set(n, 'active');
    for (const d of byName.get(n).deps ?? []) visit(d, [...trail, n]);
    state.set(n, 'done');
  };
  for (const n of byName.keys()) visit(n, []);
  return { byName, eventOwner, collectionOwner };
}
