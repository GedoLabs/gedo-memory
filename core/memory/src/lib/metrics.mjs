// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：计数与直方图转给 host.kernel.platform.metrics（incr → inc、observeNamed → observe；getCounter 读内核的 get，没有就读本进程按宿主记的那份）；没绑宿主或宿主没给 metrics 时什么都不做，永不抛（计数不该让业务失败）。startTimer 是纯函数，原样照抄。*/
/* startTimer: copied from kernel lib/metrics.mjs; switch to a re-export of @gedo/kernel/platform when that package has real exports. */
import { performance } from 'node:perf_hooks';
import { isBound, kernel } from '../_host/binding.mjs';

/** 宿主的度量面；拿不到就是 null（调用方一律当「不记」）。 */
function sink() {
  if (!isBound()) return null;
  try { return kernel()?.platform?.metrics ?? null; } catch { return null; }
}

/** 本进程里的计数读数（旧 getCounter 读的就是进程内 Map）：按宿主各一张，累加时顺手记一份。 */
const mirrors = new WeakMap();
function mirror() {
  if (!isBound()) return null;
  let h; try { h = kernel(); } catch { return null; }
  if (!h || typeof h !== 'object') return null;
  let m = mirrors.get(h);
  if (!m) { m = new Map(); mirrors.set(h, m); }
  return m;
}

/** 计数器累加（旧：进程内 Map；现：host.kernel.platform.metrics.inc(name, n)，本进程另记一份给 getCounter 读）。 */
export function incr(name, n = 1) {
  const mm = mirror();
  if (mm) mm.set(name, (mm.get(name) || 0) + n);
  const m = sink();
  if (!m) return;
  const inc = typeof m.inc === 'function' ? m.inc : typeof m.incr === 'function' ? m.incr : null;
  if (!inc) return;
  try { inc.call(m, name, n); } catch { /* 计数不阻断 */ }
}

/** 具名直方图记一笔毫秒数（旧：进程内固定桶直方图；现：host.kernel.platform.metrics.observe(name, ms)）。 */
export function observeNamed(name, ms) {
  const m = sink();
  if (!m || typeof m.observe !== 'function') return;
  try { m.observe(name, ms); } catch { /* 计数不阻断 */ }
}

/** 计时便签：const done = startTimer(); …; done() → 毫秒。 */
export function startTimer() {
  const t0 = performance.now();
  return () => performance.now() - t0;
}

/** 计数器读数（旧 metrics.mjs:75，测试 / 调试用）：内核的度量面给了 get 就问它，否则读本进程这一份；没绑宿主是 0。 */
export function getCounter(name) {
  const m = sink();
  if (m && typeof m.get === 'function') {
    try { const v = m.get(name); if (Number.isFinite(v)) return v; } catch { /* 退回本进程这一份 */ }
  }
  return mirror()?.get(name) || 0;
}
