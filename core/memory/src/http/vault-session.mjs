// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 http）人在场（或主人不在场、外部来触发的 /mcp 入口）时预热钥匙，调用时交给 host.kernel.vault.unlock.ensureSession（sovereignty 实现：single-flight、失败回 503 vault_unavailable）；没绑宿主或没有这个钩子＝VAULT_MODE=off 的语义，直接放行。*/
import { isBound, kernel } from '../_host/binding.mjs';

function sessionHook() {
  if (!isBound()) return null;
  let u;
  try { u = kernel()?.vault?.unlock; } catch { return null; }
  return typeof u?.ensureSession === 'function' ? u.ensureSession.bind(u) : null;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} userId
 * @param {{ purpose?: string }} [opts]
 * @returns {Promise<boolean>} false = 已经回了 503，调用方直接 return
 */
export async function ensureVaultSession(req, res, userId, opts = {}) {
  const { purpose = 'session' } = opts ?? {};
  if (!userId) return true;
  const hook = sessionHook();
  if (!hook) return true;
  return (await hook(req, res, userId, { ...(opts ?? {}), purpose })) !== false;
}
