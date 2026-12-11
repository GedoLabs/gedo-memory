// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * contract/signatures.mjs DROPPED_STORE_PARAM 的实现：去掉 store 参数，引擎用自己的 Store()（经适配器落在引擎的切片上）。
 * 只给 ../api.mjs 用；覆盖 ops/engine.mjs 里同名的那几项。
 */
import { Store } from '../src/lib/store.mjs';
import { captureMemory } from '../src/memory/capture.mjs';
import { writeProvisionalFragment, coldBudgetFor } from '../src/memory/provisional-write.mjs';
import { detectEntityMentions, getEntityFillGaps } from '../src/memory/entity-registry.mjs';

const store = Store();

/**
 * 「第一个参数是 store」的那三个两种写法都收：契约写法 (userId, …)；照旧调用搬过来的写法 (null | store, userId, …)
 *（tasks 的复盘抽取就这么调，第一个传 null）。userId 一定是字符串，所以第一个不是字符串就当旧的 store 参数丢掉、用引擎自己的。
 * capture.write / tier.writeProvisionalFragment 是 { store } 字段：调用方传 null 或别的 store 都换成引擎自己的。
 */
const dropStore = (args) => (args.length > 0 && typeof args[0] !== 'string' ? args.slice(1) : args);

export const SHIMS = Object.freeze({
  'capture.write': (args = {}) => captureMemory({ ...args, store }),
  'tier.writeProvisionalFragment': (args = {}) => writeProvisionalFragment({ ...args, store }),
  'entities.detectMentions': (...a) => { const [userId, text, opts] = dropStore(a); return detectEntityMentions(store, userId, text, opts); },
  'entities.getFillGaps': (...a) => { const [userId, opts] = dropStore(a); return getEntityFillGaps(store, userId, opts); },
  'tier.coldBudgetFor': (...a) => { const [userId, opts] = dropStore(a); return coldBudgetFor(store, userId, opts); },
});
