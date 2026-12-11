// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter plugin:source-pipeline — 旧树：导入的会话里用户自己说的话进专属模型语料（同意闸、长度下限、去重、落样本）归 avatar 模块；这里只把会话原文里「我: 」开头的行拆成 turns，交给 host.ports.plugins.sourcePipeline[].afterImport(userId, { source: 'import', turns, maxPerConv })；没人登记＝不收（0）*/
/**
 * 引擎只在 services/source-pipeline.service.mjs 导入会话时逐块调：`try { harvestImportedUserTurns(userId, chunk.text); } catch {}`，
 * 同步、不看返回值。原文格式（「我: …」/「AI: …」一行一条）是引擎自己的会话解析器写的，所以拆行留在引擎这边；
 * 长度下限（旧 MIN_CHAT_MSG_CHARS + 4）与每段上限的截取是专属模型的口径，交给登记方，maxPerConv 原样带过去。
 * 返回值：钩子同步回的数相加（旧函数回收下了几条）；回 Promise 的不等它（只接住它的错）。
 */
import { plugins, kernel } from '../_host/binding.mjs';

const USER_PREFIX = '我: ';

function warn(...args) {
  let log = null;
  try { log = kernel()?.log ?? null; } catch { /* 没绑宿主 */ }
  if (typeof log?.warn === 'function') log.warn(...args);
  else console.warn(...args);
}

export function harvestImportedUserTurns(userId, convText, { maxPerConv = 50 } = {}) {
  const list = plugins('sourcePipeline').filter((p) => p && typeof p.afterImport === 'function');
  if (!list.length) return 0;
  const turns = String(convText || '')
    .split('\n')
    .filter((l) => l.startsWith(USER_PREFIX))
    .map((l) => l.slice(USER_PREFIX.length).trim())
    .filter(Boolean);
  if (!turns.length) return 0;
  let added = 0;
  for (const p of list) {
    try {
      const r = p.afterImport(userId, { source: 'import', turns: [...turns], maxPerConv });
      if (r && typeof r.then === 'function') {
        r.then(null, (e) => warn('[twin] afterImport hook failed:', e?.message || e));
      } else if (Number.isFinite(r)) {
        added += r;
      }
    } catch (e) {
      warn('[twin] afterImport hook failed:', e?.message || e);
    }
  }
  return added;
}
