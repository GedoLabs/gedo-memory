// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter port:users — 旧树：backfillLastActive() → host.ports.users.backfillLastActive()，listUsersForJob(jobName, opts) → host.ports.users.listForJob(jobName, opts)。活跃度分桶、各任务节律表（JOB_POLICY）、付费宽限、拒绝 AI 共享的人不跑模型任务，都是 account 的，在端口那边*/
import { port } from '../_host/binding.mjs';

/**
 * 活跃度对账：把进程重启丢掉的 last_active_at 补回来。旧树返回补了几个人（number），引擎不读返回值，原样转回。
 */
export function backfillLastActive() {
  return port('users').backfillLastActive();
}

/**
 * 这个夜间任务今晚该跑哪些人。旧树返回的是**用户行**（引擎读 u.id，再交给 vault-jobs.unlockedUsers）：
 * 传了 opts.users 时是那批行里挑出来的同一批对象（不会多出那批以外的人），没传时是全体用户行里挑的。
 *
 * host/ports.mjs 今天写的返回是 userId[]，这里两种都接（id 或带 id 的行）：
 *   传了 opts.users → 还回调用方传进来的那一行（同一个对象）；不在那批里的丢掉（与旧树「只从 rows 里挑」同）；
 *   没传 → 端口给行就原样还，给 id 就还 `{ id }`——引擎只用 id。
 * 没有 id 的项丢掉（与旧树 `if (!u?.id) continue` 同）。
 * @param {string} jobName 旧树 JOB_POLICY 的键（'memory-nightly' / 'review-extract' / 'memory-tiers' / 'memory-organize' / 'memory-weekly' / 'memory-quarterly' / 'memory-portrait'）
 * @param {{ now?: Date, users?: object[]|null }} [opts]
 * @returns {object[]}
 */
export function listUsersForJob(jobName, opts = {}) {
  const picked = port('users').listForJob(jobName, opts) ?? [];
  const given = opts?.users;
  const byId = given ? new Map() : null;
  if (byId) for (const u of given) if (u?.id && !byId.has(u.id)) byId.set(u.id, u);
  const out = [];
  for (const x of picked) {
    const id = typeof x === 'string' ? x : x?.id;
    if (!id) continue;
    if (byId) {
      const row = byId.get(id);
      if (row) out.push(row);
    } else {
      out.push(typeof x === 'string' ? { id } : x);
    }
  }
  return out;
}
