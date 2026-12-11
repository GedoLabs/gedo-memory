// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * @gedo/kernel/store 的公开面：按 core/kernel/contract/public.json 原名导出，外加引擎的切片登记（第 1 轮新增）。
 * 引擎在 ./engine.mjs（旧 lib/store.mjs 提纯）；PG 后端 ./store-pg.mjs；账本 ./ledger.mjs；原子写 ./fs-atomic.mjs；数据根 ./data-dir.mjs。
 */
export {
  Store, initStore, withStoreCache, withStoreBatch, withRawStore, dropRequestStoreCache,
  registerStoreSlice, resetStoreEngine, ownerFieldOf, collectionSpec, registeredCollections, registeredSlices, defaultStoreShape,
  readStore, writeStore, STORE_FILE, scoped, setStoreClock,
} from './engine.mjs';
export { storeBackendName, usePgStore, pgStoreStats, startChangeListener, stopChangeListener, writerModel, flushStore } from './store-pg.mjs';
export { createLedger } from './ledger.mjs';
export { DATA_DIR, DATA_DIR_SOURCE, dataPath, isDataDirConfigured, assertDataDirConfigured } from './data-dir.mjs';
export { writeFileAtomic, writeJsonAtomic, cleanupTempFiles } from './fs-atomic.mjs';
export { registerUserDataPurger, purgeRegisteredUserData, registeredUserDataPurgers } from './user-data-registry.mjs';
export { SESSION_POLICIES, isOwnerTestSession, pendingActionTtlMs, recordsBackendName } from './legacy-consts.mjs';
