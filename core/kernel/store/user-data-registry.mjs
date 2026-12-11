// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 用户数据登记表：store 之外、按人存的数据，删号时怎么清。
 *
 * `assertWipeCoverage`（store.mjs）只看得见 store 里的集合；store 外的清理原来是删号路由里手排的一串，
 * 新加一种按人存的数据，就得有人记得去改删号路由——记不得就是漏删。这张表把「store 外还有谁」
 * 变成登记：模块启动时静态登记一个清理函数，删号路由在 `wipeUser` **之前**统一跑一遍。
 *
 * 为什么在 wipeUser 之前：清理往往要先从 store 里取出「这个人在外面的钥匙」（例如 Gedo 分身世界的投影行
 * 上的 subject），wipeUser 一删投影行，subject 就再也找不回来了，世界里的数据就成了谁也删不掉的孤儿。
 *
 * 规矩：
 *   · 登记的清理函数**自己兜错**：失败要留下能重试的线索（墓碑），不能让删号半途停下；
 *     这里再包一层 try/catch，任何一个抛错只记一行、不挡后面的；
 *   · 不靠被清的那个模块「此刻能用」：例如一个处在 module_error 的世界，它的数据照样按清单清；
 *   · 开源构建下 src/cloud 不存在，登记表是空的，删号路由照常走。
 */

const purgers = new Map();

/**
 * @param {string} name                       登记名（日志与结果里用）
 * @param {(userId: string) => Promise<any>|any} purge
 */
export function registerUserDataPurger(name, purge) {
  if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(String(name || ''))) throw new Error(`user-data-registry: bad name "${name}"`);
  if (typeof purge !== 'function') throw new Error(`user-data-registry: purge for "${name}" must be a function`);
  if (purgers.has(name)) throw new Error(`user-data-registry: "${name}" is already registered`);
  purgers.set(name, purge);
}

export function registeredUserDataPurgers() {
  return [...purgers.keys()];
}

/**
 * 删号路由在 wipeUser 之前调。永不抛。
 * @returns {Promise<Record<string, { ok: boolean, result?: any, error?: string }>>}
 */
export async function purgeRegisteredUserData(userId) {
  const out = {};
  for (const [name, purge] of purgers) {
    try {
      out[name] = { ok: true, result: await purge(userId) };
    } catch (e) {
      out[name] = { ok: false, error: e?.message || String(e) };
      console.error(`[user-data-registry] ${name} purge failed for`, userId, e?.message || e);
    }
  }
  return out;
}

/** 测试用。 */
export function _resetUserDataRegistry() {
  purgers.clear();
}
