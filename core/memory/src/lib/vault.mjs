// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 vault）只用到 isVaultLockedError。判别本身是纯函数（code === 'vault_locked'），原样抄来；绑了宿主且 host.kernel.vault.unlock.isVaultLockedError 在时，它认得的也算——两者取或，宁可把锁着的错误往上抛，也不吞成缺省值。copied from kernel lib/vault.mjs; switch to a re-export of @gedo/kernel/vault when that package has real exports.*/
import { isBound, kernel } from '../_host/binding.mjs';

function lockedHook() {
  if (!isBound()) return null;
  let u;
  try { u = kernel()?.vault?.unlock; } catch { return null; }
  return typeof u?.isVaultLockedError === 'function' ? u.isVaultLockedError.bind(u) : null;
}

export function isVaultLockedError(err) {
  if (err?.code === 'vault_locked') return true;
  const hook = lockedHook();
  if (!hook) return false;
  try { return hook(err) === true; } catch { return false; }
}
