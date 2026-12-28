// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// 新写：自带模型密钥的端口，取代 router 对 safe/own-keys.service 的直接 import
/**
 * 自带模型密钥（旧 safe/own-keys.service.mjs，DATA_SOVEREIGNTY §15.14）在内核里只剩一个口：组合根起动时由 sovereignty
 * `registerKeyProvider(impl)` 登记；router 每个出站入口先 `warmOwnKeys(userId)`、随后的同步口（getChatProvider / _lane /
 * chatSupportsVision）读 `peekOwnKeyScope(userId)`。**没登记 = 没有人自带钥匙**（peek 回 null），router 照旧用 Gedo 的钥匙。
 *
 * impl 两种写法：
 *   · 对象 `{ peekScope(userId) → Scope | null, warm(userId) → Promise<Scope | null> }`
 *     —— 与 contract/vault-port.mjs 的 VAULT_HOOKS.llmKeys 同名，sovereignty 可以直接 `registerKeyProvider(vaultPort().llmKeys)`；
 *     旧树对应 peekOwnKeyScope（同步读缓存，30 分钟）与 warmOwnKeys（取钥匙、建 provider、进缓存，不抛）。
 *   · 函数 `fn(userId) → Scope | null | Promise<…>`：当 warm 用；peekScope 读最近一次 warm 的结果（按 userId 记，最多 1000 人）。
 *
 * Scope = { providers: { anthropic?, openai?, claude_fast?, cheap? }, errors: { [provider]: code }, cold?: boolean,
 *           connection?: { main: provider|null, light?: provider|null } }（第三方接入开着时才有，router 优先用它）
 *   providers 里是**用这个人的钥匙建好的 provider 实例**（chat / chatStream / describe / supportsVision 与内核 provider 同形）；
 *   errors 记取钥失败的原因码（router 的 own_key_unavailable 报错拼它）；cold 表示有钥匙但还没取到（router 据此报 not_loaded）。
 *   router 怎么用这份 scope 见 router.mjs 的 OWN_KEY_ONLY_LANES / OWN_KEY_PREFERRED_LANES。
 */

let current = null;
let registeredBy = null;

/** 函数形式：warm 记结果、peek 读结果。 */
function fromFunction(fn) {
  const last = new Map();
  return {
    peekScope: (userId) => (userId ? (last.get(userId) ?? null) : null),
    async warm(userId) {
      if (!userId) return null;
      const scope = (await fn(userId)) ?? null;
      if (scope) {
        last.set(userId, scope);
        if (last.size > 1000) last.delete(last.keys().next().value);
      } else {
        last.delete(userId);
      }
      return scope;
    },
  };
}

/**
 * 登记实现（后登记的覆盖先前的——这是组合根起动期的单例端口，不是多方登记表）；传 null 撤掉。
 * @returns 登记进去的实现（函数形式返回包装后的对象）
 */
export function registerKeyProvider(impl, { by = 'sovereignty' } = {}) {
  if (impl == null) { current = null; registeredBy = null; return null; }
  if (typeof impl === 'function') { current = fromFunction(impl); registeredBy = by; return current; }
  if (typeof impl !== 'object' || typeof impl.peekScope !== 'function' || typeof impl.warm !== 'function') {
    throw new Error('llm.registerKeyProvider: impl must be { peekScope(userId), warm(userId) } or a function fn(userId)');
  }
  current = impl; registeredBy = by;
  return impl;
}

export function keyProvider() { return current; }
export function keyProviderRegisteredBy() { return registeredBy; }

/** 把实现给回的东西收成 router 认的形状；不是对象一律当「没有自带钥匙」。 */
function normalizeScope(scope) {
  if (!scope || typeof scope !== 'object') return null;
  return {
    providers: scope.providers && typeof scope.providers === 'object' ? scope.providers : {},
    errors: scope.errors && typeof scope.errors === 'object' ? scope.errors : {},
    ...(scope.cold ? { cold: true } : {}),
    ...(scope.connection && typeof scope.connection === 'object' ? { connection: { main: scope.connection.main || null, light: scope.connection.light || null } } : {}),
  };
}

/** 同步：这个人自带了模型密钥吗（读缓存）。没登记 / 没人 / 没钥匙 → null。 */
export function peekOwnKeyScope(userId) {
  if (!current || !userId) return null;
  try { return normalizeScope(current.peekScope(userId)); } catch { return null; }
}

/** 异步：把这个人的钥匙取好（命中缓存时只是一次查表）。**不抛**：取不到回 null，router 下面自然报「No LLM provider available」。 */
export async function warmOwnKeys(userId) {
  if (!current || !userId) return null;
  try { return normalizeScope(await current.warm(userId)); } catch { return null; }
}

export default { registerKeyProvider, keyProvider, keyProviderRegisteredBy, peekOwnKeyScope, warmOwnKeys };
