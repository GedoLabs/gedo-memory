// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：（内核 vault）只用到 isSealedPlaceholder。占位的形状（'⟨sealed⟩' 或带 __sealed_leaf 的对象）是纯判断，原样抄来；绑了宿主且 host.kernel.vault.seal.isSealedPlaceholder 在时，它认得的也算（取或：出站口宁可多认一片占位）。copied from kernel lib/vault-codec.mjs; switch to a re-export of @gedo/kernel/vault when that package has real exports.*/
import { isBound, kernel } from '../_host/binding.mjs';

/** 上锁时读出来的占位。 */
const SENTINEL = '⟨sealed⟩';
const LEAF_MARK = '__sealed_leaf';

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function isLockedLeaf(v) {
  return v === SENTINEL || (isPlainObject(v) && v[LEAF_MARK] === true);
}

function placeholderHook() {
  if (!isBound()) return null;
  let s;
  try { s = kernel()?.vault?.seal; } catch { return null; }
  return s && typeof s.isSealedPlaceholder === 'function' ? s.isSealedPlaceholder.bind(s) : null;
}

/** 这个值是不是一片上锁的叶子（占位）。出站口（推送、外发）用它判断「这里本该有字、但钥匙不在」。 */
export function isSealedPlaceholder(v) {
  if (isLockedLeaf(v)) return true;
  const hook = placeholderHook();
  if (!hook) return false;
  try { return hook(v) === true; } catch { return false; }
}
