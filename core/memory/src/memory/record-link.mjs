// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 数值双写与互链（记忆模块优化方案 2026-10 §4.2，M3；开关 `MEMORY_NUMERIC_DUAL_WRITE`，缺省关）。
 *
 * 一句「体重 71 公斤」此前只能二选一：要么成一条记录（模型调了 record_upsert，或 P12 草稿被点了收下），
 * 要么什么都不是（提示明写「数值归记录工具，不要抽成 memory」，草稿 14 天没人点就没了）。 10-21
 * 拍板：**碎片留原句，记录 / 图鉴结构化，记录为真相源，两边互链**。这里管「链」那一半：
 *
 *   · 配对（`matchDraftToUnits`）：同一轮里，整理器给了 record_hint 的碎片候选与 P12 记录草稿按
 *     「同 kind + 标题近 / 共享数字」配成一对，两条候选共用 `unit_id`；草稿 payload 带上碎片的 episode id。
 *   · 收下回填（`linkEpisodeToRecord`）：草稿被收下、记录落库时，碎片打 `record:<id>` 标签 + `content_struct.record`
 *     幂等按标签。
 *   · 脱钩（`unlinkRecordEverywhere`）：记录删了，碎片**保留**（它自带原话与数字），清标签、
 *     `content_struct.record.deleted = true`（BRIDGE §2.2「明示脱钩」）；撤销收下则只清链、不标删除。
 *   · 读时渲染（`recordLinesFor`）：带链的碎片在注入行 / 检索结果末尾追加 ` ⇄ 记录现值`，**现读现取不复制**——
 *     改价只改记录，碎片那一行跟着变；这正是当初「改了价只改一边」的担心的解法。
 *
 * 与 BRIDGE 09-12 的关系：第 2 条「一个事实只落一处；第二处只能是带回链的投影」沿用（碎片＝数值的投影）；
 * 第 3 条「否决记录全量双写碎片」收窄为「对话里用户说出的数值句才双写；导入 / 表单 / 小组件产生的记录不物化」。
 */

import { getMemoryStore } from './store/index.mjs';
import { Store } from '../lib/store.mjs';
import { isNearDuplicate, normalizeForDedup } from '../lib/dedup.mjs';
import { renderRecordLine } from './record-recall.mjs';
import * as Metrics from '../lib/metrics.mjs';
import { numericDualWriteEnabled } from './write-flags.mjs';

/** `MEMORY_NUMERIC_DUAL_WRITE=on`：配对、收下回填、读时记录行、数值草稿带日期；缺省关（定义在 write-flags.mjs）。 */
export { numericDualWriteEnabled };

export const RECORD_TAG_PREFIX = 'record:';
export const recordTag = (id) => `${RECORD_TAG_PREFIX}${id}`;

/** 这条碎片链着哪条记录（标签优先；struct 里标了 deleted 的不算）。 */
export function recordIdOfEpisode(ep) {
  const tag = (Array.isArray(ep?.tags) ? ep.tags : []).find((t) => String(t).startsWith(RECORD_TAG_PREFIX));
  if (tag) return String(tag).slice(RECORD_TAG_PREFIX.length) || null;
  const r = ep?.content_struct?.record;
  return r && r.id && !r.deleted ? String(r.id) : null;
}

/**
 * 一段文字 / 一组字段里出现的数（全角归半角、千分位去掉、按数值归一：「02」与「2」、「71.0」与「71」是同一个数）。
 * 日期按分隔符拆开（2026-11-02 → 2026 / 11 / 2），于是「下月 2 号续费」能与 next_renewal 对上。
 */
export function numbersIn(input) {
  const text = typeof input === 'object' && input !== null
    ? Object.values(input).map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''))).join(' ')
    : String(input ?? '');
  const canon = text.normalize('NFKC').replace(/(\d)[,，](?=\d{3}(?!\d))/g, '$1');
  const out = new Set();
  for (const m of canon.match(/\d+(?:\.\d+)?/g) || []) {
    const n = Number(m);
    if (Number.isFinite(n)) out.add(String(n));
  }
  return out;
}

/** 两边有没有共同的数。只算「有分量」的数：0 / 1 太常见（一顿饭、一次、1 号），单靠它们配对会配错。 */
export function sharesNumber(a, b) {
  const A = numbersIn(a);
  if (!A.size) return false;
  for (const n of numbersIn(b)) if (A.has(n) && n !== '0' && n !== '1') return true;
  return false;
}

/**
 * 同一轮里给一条记录草稿找它的碎片（纯函数）。
 *
 * @param {{ kind: string, title: string, fields: object }} draft
 * @param {Array<{ id: string, content: string, hint?: {kind:string,title:string}|null, episode_id?: string|null, unit_id?: string|null }>} units
 *   本轮的 memory 候选；已经配过对的调用方自己剔掉
 * @returns {object|null} 配上的那条 unit
 *
 * 判据（宁可配不上，不要配错——配错会让一条记录的数挂到另一件事的碎片上）：
 *   · 共享一个有分量的数（碎片正文 vs 草稿字段）；或
 *   · 整理器的 record_hint 同 kind，且标题近（hint.title ≈ draft.title，或草稿标题出现在碎片正文里）。
 *   多条都过时取分高的：同 kind +2、标题近 +1、共享数字 +2。
 */
export function matchDraftToUnits(draft, units = []) {
  if (!draft || !Array.isArray(units) || !units.length) return null;
  const title = String(draft.title || '').trim();
  const titleNorm = normalizeForDedup(title);
  let best = null;
  let bestScore = 0;
  for (const u of units) {
    const content = String(u?.content || '');
    if (!content) continue;
    const kindMatch = !!(u.hint && u.hint.kind === draft.kind);
    const titleMatch = !!title && (
      (u.hint?.title && isNearDuplicate(u.hint.title, title, 0.6))
      || (titleNorm.length >= 2 && normalizeForDedup(content).includes(titleNorm))
    );
    const shared = sharesNumber(content, draft.fields || {});
    if (!shared && !(kindMatch && titleMatch)) continue;
    const score = (kindMatch ? 2 : 0) + (titleMatch ? 1 : 0) + (shared ? 2 : 0);
    if (score > bestScore) { best = u; bestScore = score; }
  }
  return best;
}

/** 同轮配对键：turn + 序号。≤ 80 字（createCapture 截断口径）。 */
export function unitIdFor(turnId, i) {
  return `u:${String(turnId || 'turn').slice(0, 64)}:${i}`;
}

/**
 * 碎片 ← 记录：打 `record:<id>` 标签、写 `content_struct.record`。幂等（标签已在就只刷新 struct）。
 * @returns {boolean} 链上了没有（碎片不存在 / 已删返回 false）
 */
export function linkEpisodeToRecord(userId, episodeId, record, { actor = 'system' } = {}) {
  if (!userId || !episodeId || !record?.id) return false;
  const { setEpisodeFlag } = getMemoryStore();
  const ok = setEpisodeFlag(userId, episodeId, {
    add_tags: [recordTag(record.id)],
    content_struct_merge: { record: { id: record.id, kind: record.kind || null } },
  }, { actor, op: 'record_link' });
  if (ok) { try { Metrics.incr('memory_record_link'); } catch { /* 计数不阻断 */ } }
  return !!ok;
}

/**
 * 碎片 ← 记录 脱钩。`deleted: true`＝记录被删了（碎片保留、标「记录已删」）；false＝撤销收下（只清链）。
 */
export function unlinkEpisodeFromRecord(userId, episodeId, record, { deleted = false, actor = 'system' } = {}) {
  if (!userId || !episodeId || !record?.id) return false;
  const { setEpisodeFlag } = getMemoryStore();
  const ok = setEpisodeFlag(userId, episodeId, {
    remove_tags: [recordTag(record.id)],
    content_struct_merge: { record: deleted ? { id: record.id, kind: record.kind || null, deleted: true } : null },
  }, { actor, op: 'record_unlink' });
  if (ok) { try { Metrics.incr('memory_record_unlink'); } catch { /* 计数不阻断 */ } }
  return !!ok;
}

/**
 * 这条记录链着哪些碎片：`origin.episode_ids`（收下时写的）∪ 带 `record:<id>` 标签的（扫一遍，上限 5000 条）。
 * 只返回**当前真带着标签**的——撤销收下已经清过链的不再算，否则删除时会被重新标成「记录已删」。
 */
export function episodesLinkedToRecord(userId, record, { scan = true } = {}) {
  if (!userId || !record?.id) return [];
  // 不扫全库、记录也没写过 origin.episode_ids：不可能有链，省掉一次全量读
  if (!scan && !(Array.isArray(record.origin?.episode_ids) && record.origin.episode_ids.length)) return [];
  const { listEpisodes } = getMemoryStore();
  const tag = recordTag(record.id);
  let pool = [];
  try { pool = listEpisodes(userId, { limit: 5000, includeExcluded: true, includeSuperseded: true }) || []; } catch { pool = []; }
  const byId = new Map(pool.map((e) => [e.id, e]));
  const out = new Set();
  for (const id of record.origin?.episode_ids || []) {
    const ep = byId.get(id);
    if (ep && (ep.tags || []).includes(tag)) out.add(id);
  }
  if (scan) for (const ep of pool) if ((ep.tags || []).includes(tag)) out.add(ep.id);
  return [...out];
}

/** 记录删了：链着它的碎片全部脱钩并标「记录已删」。返回脱了几条。 */
export function unlinkRecordEverywhere(userId, record, { deleted = true, scan = true } = {}) {
  let n = 0;
  for (const id of episodesLinkedToRecord(userId, record, { scan })) {
    if (unlinkEpisodeFromRecord(userId, id, record, { deleted })) n += 1;
  }
  return n;
}

/**
 * 读时记录行：episode id → 「⇄ 记录现值」那一行（现读现取，不复制进碎片）。记录已删 / 不可见 → 不出。
 * @returns {Promise<Map<string, string>>}
 */
export async function recordLinesFor(userId, episodes = [], { store = Store() } = {}) {
  const out = new Map();
  if (!userId || !Array.isArray(episodes) || !episodes.length) return out;
  const want = new Map();
  for (const ep of episodes) {
    const rid = recordIdOfEpisode(ep);
    if (rid) { if (!want.has(rid)) want.set(rid, []); want.get(rid).push(ep.id); }
  }
  for (const [rid, epIds] of want) {
    let rec = null;
    try { rec = await store.getRecord(userId, rid); } catch { rec = null; }
    if (!rec || rec.ai_excluded) continue;
    let line = '';
    try { line = renderRecordLine(rec); } catch { line = ''; }
    if (!line) continue;
    for (const id of epIds) out.set(id, line);
  }
  return out;
}

export default {
  numericDualWriteEnabled, RECORD_TAG_PREFIX, recordTag, recordIdOfEpisode, numbersIn, sharesNumber,
  matchDraftToUnits, unitIdFor, linkEpisodeToRecord, unlinkEpisodeFromRecord, episodesLinkedToRecord,
  unlinkRecordEverywhere, recordLinesFor,
};
