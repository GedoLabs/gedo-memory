// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 引擎与宿主之间唯一的一根线。
 *
 * 引擎文件是从旧树原样拷来的（migration/ledger.json），它们 import 的内核与产品文件在 src/ 同路径放着适配器
 *（migration/adapters.json）。适配器不碰任何单例，只经这里拿宿主：
 *   kernel()   host.kernel（store 切片句柄、llm、jobs、events、vault、identity、platform、log …，core/kernel/contract/host.mjs）
 *   port(n)    host.ports.<n>（host/ports.mjs 的 9 个端口；没给就抛 MemoryPortMissing，点名是哪个）
 *   plugins(p) host.ports.plugins.<p>（多实例点给数组、records 给单个或 null；没人登记＝这项能力不在，适配器自己退化）
 *   emit       host.emit（只发 contract/events.mjs 登记过的）
 *   config()   host.config（dataDir、pgPool、cloudHooks、enableLlm …）
 *
 * 规矩：**适配器在 import 时绝不调这里**——引擎文件大量在模块顶层写 `const store = Store()`，所以适配器给出的对象都是惰性的，
 * 方法被调到的那一刻才找宿主。createApi(host) 绑上（api.mjs），测试结束 unbindHost()。一个进程一个引擎实例（与旧树同）。
 */
// 绑着的宿主放在进程全局上，不放模块变量：同一个进程里这份文件可能被装成不止一个实例（vitest 的 vi.resetModules 会重装模块图；
// 换装期旧树的解析钩子把旧路径改指过来）——一个进程一个引擎宿主，哪个实例来问都得是同一个。
const SLOT = Symbol.for('gedo.memory.host');
const getBound = () => globalThis[SLOT] ?? null;
const setBound = (h) => { if (h) globalThis[SLOT] = h; else delete globalThis[SLOT]; };

export class MemoryHostUnbound extends Error {
  constructor(what) { super(`@gedo/memory: ${what} used before createApi(host) bound a host`); this.name = 'MemoryHostUnbound'; }
}
export class MemoryPortMissing extends Error {
  constructor(name) { super(`@gedo/memory: host.ports.${name} is not provided (see core/memory/host/ports.mjs)`); this.name = 'MemoryPortMissing'; this.port = name; }
}

export function bindHost(host) {
  if (!host || typeof host !== 'object') throw new TypeError('bindHost: host must be an object');
  setBound(host);
  return () => { if (getBound() === host) setBound(null); };
}
export function unbindHost() { setBound(null); }
export function isBound() { return getBound() !== null; }

export function host(what = 'host') { const bound = getBound(); if (!bound) throw new MemoryHostUnbound(what); return bound; }
export const kernel = () => host('host.kernel').kernel;
export const config = () => host('host.config').config ?? {};
export function port(name) {
  const p = host(`host.ports.${name}`).ports?.[name];
  if (!p) throw new MemoryPortMissing(name);
  return p;
}
export function hasPort(name) { return Boolean(getBound()?.ports?.[name]); }
/** 多实例插件点 → 数组；records（单实例）→ 对象或 null。 */
export function plugins(point) {
  const v = getBound()?.ports?.plugins?.[point];
  if (point === 'records') return v ?? null;
  return Array.isArray(v) ? v : [];
}
export function emit(name, payload) { return host('host.emit').emit(name, payload); }

/** 数据根：host.config.dataDir 优先，其次 GEDO_DATA_DIR，再次旧树缺省。*/
export function dataDir() {
  const c = getBound()?.config ?? {};
  return c.dataDir ?? process.env.GEDO_DATA_DIR ?? process.env.DATA_DIR ?? null;
}

/**
 * 惰性对象：lazyObject(() => realImpl) 得到一个代理，属性被读的时候才算 realImpl。
 * 适配器给 `Store()`、`getLLMRouter()` 这类「模块顶层就被调」的工厂用。
 */
export function lazyObject(resolve) {
  return new Proxy(Object.create(null), {
    get(_, k) { if (k === 'then') return undefined; const t = resolve(); const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; },
    has(_, k) { return k in resolve(); },
    ownKeys() { return Reflect.ownKeys(resolve()); },
    getOwnPropertyDescriptor(_, k) { const d = Object.getOwnPropertyDescriptor(resolve(), k); if (d) d.configurable = true; return d; },
  });
}
