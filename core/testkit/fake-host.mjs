// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 假宿主：给一个模块一份 host（core/kernel/contract/host.mjs 的形状），内核是假的（fake-kernel.mjs），
 * 邻居是按 manifest.deps 装配的（真的或假的都行）。越过声明的访问即抛：
 *   · host.modules.<没在 deps 里的模块>      → 抛（守卫 deps 与实况一致的运行期形态）
 *   · host.emit(<没在 events 里的事件>)       → 抛
 *   · host.on(<没在 subscribes 里的事件>)     → 抛
 *   · host.kernel.store.col(<没声明的集合>)   → 抛（store-cross-slice）
 */
import { assertManifest } from '../kernel/contract/manifest.mjs';
import { assertHost } from '../kernel/contract/host.mjs';
import { createFakeKernel } from './fake-kernel.mjs';
import { vaultPort, useOffVaultPort } from '../kernel/contract/vault-port.mjs';

export async function createFakeHost({ manifest, kernel = createFakeKernel(), modules = {}, ports, config = {} }) {
  assertManifest(manifest);
  try { vaultPort(); } catch { await useOffVaultPort(); }   // 假宿主缺省 off 门面：host.kernel.vault 与真内核同形
  const deps = new Set(manifest.deps ?? []);
  const events = new Set(manifest.events ?? []);
  const subscribes = new Set(manifest.subscribes ?? []);
  const s = kernel.store.scoped(manifest.name, manifest.collections ?? {});
  let store = s;
  if (typeof manifest.store === 'function') {
    const slice = await manifest.store();
    if (typeof slice.methods === 'function') store = { ...slice.methods(s), col: s.col, ledger: s.ledger, tx: s.tx, dropRequestCache: s.dropRequestCache, ...(s.now ? { now: s.now } : {}), ...(s.flush ? { flush: s.flush } : {}), ...(s.stats ? { stats: s.stats } : {}) };   // 句柄键见 contract/host.mjs STORE_HANDLE_KEYS
  }
  const guardedModules = new Proxy({}, {
    get(_, name) {
      if (typeof name !== 'string' || name === 'then') return undefined;
      if (!deps.has(name)) throw new Error(`${manifest.name}: "${name}" is not in manifest.deps — declare it or go through events`);
      if (!(name in modules)) throw new Error(`${manifest.name}: dep "${name}" has no api yet (assemble it first)`);
      return modules[name];
    },
    has(_, name) { return deps.has(name) && name in modules; },
    ownKeys() { return [...deps].filter((d) => d in modules); },
    getOwnPropertyDescriptor(_, name) { return deps.has(name) && name in modules ? { enumerable: true, configurable: true, value: modules[name] } : undefined; },
  });
  const host = {
    module: manifest.name,
    kernel: { ...kernel, store, log: kernel.log.child({ module: manifest.name }) },
    modules: guardedModules,
    config,
    emit(name, payload) { if (!events.has(name)) throw new Error(`${manifest.name}: event "${name}" is not declared in manifest.events`); kernel.events.emit(name, payload); },
    on(name, handler) { if (!subscribes.has(name)) throw new Error(`${manifest.name}: event "${name}" is not declared in manifest.subscribes`); return kernel.events.on(name, handler); },
  };
  if (ports) host.ports = ports;
  assertHost(host);
  return host;
}
