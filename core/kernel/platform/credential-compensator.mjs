// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 双写补偿机制。
 *
 * 当 Redis 双写失败时，将记录入队，由定时任务重试写入。
 * - 进程内内存队列，每条含 { user_id, email, password_hash, operation, retry_count, created_at }
 *   （password_hash 为 hashPassword() 的对象 { algo, salt, hash }）
 * - startCompensator 启动 setInterval 按 CREDENTIAL_COMPENSATE_INTERVAL_MS 扫描队列重试
 * - 达到 CREDENTIAL_COMPENSATE_MAX_RETRY 则出队并打印 error 告警日志
 * - 进程重启时从数据库反查未一致项重建队列
 *
 * 落盘的队列里是口令哈希：机器凭据的封装走 vault 门面 `contract/vault-port.mjs` 的 `secrets` 组
 *（实现由 sovereignty 起动时登记；没登记真实现时 `isConfigured()` 为 false，与旧 secret-box 没配 SECRETS_MASTER_KEY 同一路径）。
 */

import fs from 'node:fs';
import { Store } from '../store/index.mjs';
import { isRedisAvailable } from './redis-client.mjs';
import { writeCredentialCache, updateCredentialCachePassword, readCredentialCache } from './redis-credential-cache.mjs';
import { passwordHashEquals } from '../identity/crypto.mjs';
import { writeJsonAtomic } from '../store/fs-atomic.mjs';
import { dataPath } from '../store/data-dir.mjs';
import { vaultPort } from '../contract/vault-port.mjs';

// 换装期注入（§10.3）：旧树 shim 把自己那份 redis-client / redis-credential-cache / store 递进来，旧路径上的 vi.mock 才拦得住这里的调用；没注入就用内核自己的
const deps = { isRedisAvailable, writeCredentialCache, updateCredentialCachePassword, readCredentialCache, Store };
export function configureCompensatorDeps(d) { for (const k of Object.keys(deps)) if (typeof d?.[k] === 'function') deps[k] = d[k]; }

// P0-B2（架构文档 M20）：补偿队列落盘。原纯内存队列在进程重启时丢失，弃单造成的
// 不一致要等下次重启的 rebuildQueueFromDb 兜底才自愈（且 rebuild 是整库扫描，
// 只在启动时跑一次）。队列极小（只装双写失败项），整文件原子重写成本可忽略。
const QUEUE_FILE = dataPath('credential-compensation.json');

const queue = [];
let timer = null;

// 队列里是口令哈希对象：机器凭据封装配好了就整份封了再落盘（§15.8，Q19）。读的时候两种都认。
// vaultPort() 在调用时才取（没登记会抛，抛了也只是这次没落盘——绝不退成明文）。
function persistQueue() {
  try {
    const secrets = vaultPort().secrets;
    writeJsonAtomic(QUEUE_FILE, secrets.isConfigured() ? { sb: secrets.seal({ rows: queue }) } : queue);
  }
  catch (err) { console.warn('[compensator] persist failed:', err?.message); }
}

let _loadedFromDisk = false;

function loadQueueFromDisk() {
  // 只装载一次：startCompensator 可能被重复调用（重启逻辑/测试），重复装载会
  // 把同一批记录叠成双份。
  if (_loadedFromDisk) return;
  _loadedFromDisk = true;
  try {
    if (!fs.existsSync(QUEUE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
    const rows = Array.isArray(raw) ? raw : raw && typeof raw.sb === 'string' ? vaultPort().secrets.open(raw.sb).rows : null;
    if (!Array.isArray(rows)) return;
    // 与内存中已有记录去重：start 之前已 enqueue 的记录同时存在于内存与文件里
    const keyOf = (r) => `${r.user_id}|${r.email}|${r.operation}|${r.created_at}`;
    const seen = new Set(queue.map(keyOf));
    queue.push(...rows.filter((r) => r && r.user_id && r.email && !seen.has(keyOf(r))));
  } catch (err) {
    console.warn('[compensator] load persisted queue failed:', err?.message);
  }
}

function compensateIntervalMs() {
  const v = Number(process.env.CREDENTIAL_COMPENSATE_INTERVAL_MS);
  return Number.isFinite(v) && v > 0 ? v : 60000;
}

function compensateMaxRetry() {
  const v = Number(process.env.CREDENTIAL_COMPENSATE_MAX_RETRY);
  return Number.isFinite(v) && v > 0 ? v : 5;
}

/**
 * 入队补偿记录。
 * @param {{user_id: string, email: string, password_hash: {algo: string, salt: string, hash: string}, operation: 'create'|'update', created_at?: string}} record
 */
export function enqueueCompensation(record) {
  if (!record || !record.user_id || !record.email) return;
  queue.push({
    user_id: record.user_id,
    email: record.email,
    password_hash: record.password_hash,
    operation: record.operation || 'create',
    retry_count: 0,
    created_at: record.created_at || new Date().toISOString(),
  });
  persistQueue();
}

/**
 * 扫描队列重试写入 Redis。
 */
async function sweepCompensation() {
  if (!queue.length) return;
  if (!deps.isRedisAvailable()) return;

  const maxRetry = compensateMaxRetry();
  const remaining = [];

  for (const record of queue) {
    try {
      let result;
      if (record.operation === 'update') {
        result = await deps.updateCredentialCachePassword(record.email, record.password_hash);
        if (!result.ok && result.error === 'not_found') {
          result = await deps.writeCredentialCache(record.email, {
            password_hash: record.password_hash,
            user_id: record.user_id,
            email: record.email,
          });
        }
      } else {
        result = await deps.writeCredentialCache(record.email, {
          password_hash: record.password_hash,
          user_id: record.user_id,
          email: record.email,
        });
      }

      if (result.ok) {
        continue;
      }

      record.retry_count = (record.retry_count || 0) + 1;
      if (record.retry_count >= maxRetry) {
        console.error(`[compensator] user ${record.user_id} exceeded max retry, manual intervention required`);
        continue;
      }
      remaining.push(record);
    } catch (err) {
      record.retry_count = (record.retry_count || 0) + 1;
      if (record.retry_count >= maxRetry) {
        console.error(`[compensator] user ${record.user_id} exceeded max retry:`, err?.message || err);
        continue;
      }
      remaining.push(record);
    }
  }

  queue.length = 0;
  queue.push(...remaining);
  persistQueue();
}

/**
 * 进程重启时从数据库反查未一致项重建队列。
 * 遍历 store.listAllUsers()，对每个用户比对数据库 password_hash 与 Redis 缓存中的 password_hash，
 * 不一致项入队。
 */
async function rebuildQueueFromDb() {
  if (!deps.isRedisAvailable()) return;
  let users = [];
  try { users = deps.Store().listAllUsers?.() || []; } catch { return; }

  let rebuilt = 0;
  for (const user of users) {
    if (!user?.id || !user?.email || !user?.password_hash) continue;
    try {
      const cached = await deps.readCredentialCache(user.email);
      // 按值比对：两侧都是 hashPassword() 的对象，`!==` 是引用比较、恒不相等，
      // 会把全部用户判为不一致 → 每次进程启动都整库入队。
      if (!cached.hit || !passwordHashEquals(cached.data.password_hash, user.password_hash)) {
        queue.push({
          user_id: user.id,
          email: user.email,
          password_hash: user.password_hash,
          operation: 'create',
          retry_count: 0,
          created_at: new Date().toISOString(),
        });
        rebuilt++;
      }
    } catch {}
  }
  if (rebuilt > 0) {
    console.log(`[compensator] rebuilt ${rebuilt} inconsistent record(s) from database`);
  }
}

/**
 * 启动补偿任务。
 */
export function startCompensator() {
  if (timer) clearInterval(timer);
  loadQueueFromDisk();
  rebuildQueueFromDb().catch((err) => {
    console.warn('[compensator] rebuild queue failed:', err?.message || err);
  });
  timer = setInterval(() => {
    sweepCompensation().catch((err) => {
      console.warn('[compensator] sweep failed:', err?.message || err);
    });
  }, compensateIntervalMs());
  timer.unref?.();
}

/**
 * 停止补偿任务。
 */
export function stopCompensator() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/**
 * 获取当前队列长度（监控/测试用）。
 */
export function getCompensationQueueSize() {
  return queue.length;
}

/** 测试用：清空队列（含落盘文件与装载标记，防跨测试污染）。 */
export function __resetCompensatorForTest() {
  queue.length = 0;
  _loadedFromDisk = false;
  try { fs.unlinkSync(QUEUE_FILE); } catch { /* 不存在即达标 */ }
  if (timer) { clearInterval(timer); timer = null; }
}

export default { enqueueCompensation, startCompensator, stopCompensator, getCompensationQueueSize, __resetCompensatorForTest };