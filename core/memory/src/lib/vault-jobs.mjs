// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 vault）人不在场的任务取钥，调用时交给 host.kernel.vault.unlock 的 ensureJobUnlocked / unlockedUsers（sovereignty 实现：逐个要、限速、熔断即停）；没绑宿主或没有这组钩子＝VAULT_MODE=off 的语义（谁都放行）。返回形状与旧树一致，永不抛。*/
import { isBound, kernel } from '../_host/binding.mjs';

function unlockHook(name) {
  if (!isBound()) return null;
  let u;
  try { u = kernel()?.vault?.unlock; } catch { return null; }
  const fn = u?.[name];
  return typeof fn === 'function' ? fn.bind(u) : null;
}

/** 挂点的回答 → 旧树形状 { ok, acquired, code? }（sovereignty 与内核 off 缺省都回这个形状；裸布尔也收下，与 tasks 的 task-action 同口径）。 */
function normalizeJobResult(r) {
  if (r === true) return { ok: true, acquired: false };
  if (r === false) return { ok: false, acquired: false, code: 'not_unlocked' };
  if (r && typeof r === 'object' && typeof r.ok === 'boolean') return { ...r, acquired: Boolean(r.acquired) };
  return { ok: false, acquired: false, code: 'error' }; // 认不出的回答按没拿到钥匙算：宁可这一轮跳过，也不去读占位
}

/**
 * 单个人：ok = 可以读他的内容了（或 vault 没开）。
 * @param {string} userId
 * @param {string} purpose
 * @param {{ jobId?: string, acquire?: boolean, client?: object }} [opts]
 * @returns {Promise<{ ok: boolean, acquired: boolean, code?: string }>}
 */
export async function ensureJobUnlocked(userId, purpose, opts = {}) {
  const fn = unlockHook('ensureJobUnlocked');
  if (!fn || !userId) return { ok: true, acquired: false };
  try {
    return normalizeJobResult(await fn(userId, purpose, opts ?? {}));
  } catch (e) {
    return { ok: false, acquired: false, code: e?.code || 'error' };
  }
}

/**
 * 批任务：过滤出拿得到钥匙的人。vault 没开时原样返回传进来的那份（同一个引用，与旧树同）。
 * @template {{ id: string }} U
 * @param {U[]} users
 * @param {string} purpose
 * @param {{ jobId: string, acquire?: boolean, paceMs?: number, client?: object }} opts
 * @returns {Promise<U[]>}
 */
export async function unlockedUsers(users, purpose, opts = {}) {
  const fn = unlockHook('unlockedUsers');
  if (!fn) return users;
  try {
    const out = await fn(users, purpose, opts ?? {});
    return Array.isArray(out) ? out : [];
  } catch (e) {
    // 旧树：broker 熔断 / 不可达就把后面的人全跳过，下一轮再来。挂点自己抛了也一样处理——这一轮谁都不读。
    console.warn(`[vault] ${opts?.jobId || 'job'}: unlockedUsers failed, skipping this round:`, e?.code || e?.message || e);
    return [];
  }
}
