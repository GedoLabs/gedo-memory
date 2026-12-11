// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一条记忆的经历：沿改正链收齐前后版本，配上变更流水。
 *
 * 改正链两个方向都走：episode 上的 `supersedes` / `superseded_by`，以及流水里 create 事件记下的
 * `supersedes`（被删掉的版本只在流水里还留着 id）。
 *
 * 流水是 O5 之后才开始写的。更早的记忆没有 create 事件，这里按 episode 自己的 `created_at`
 * 补一条（`synthesized: true`），actor 从来源推——不补的话，老记忆的时间线是空的，
 * 看起来像是「凭空出现」。
 */

import { listEpisodes } from './memory-file.service.mjs';
import { listChanges } from './change-log.mjs';

const MAX_CHAIN = 32;

/** 没有流水的老记忆：从来源推一个 actor（只用于补出来的那条 create）。 */
function actorOfLegacyEpisode(ep) {
  if (ep.authority === 'external') return 'import';
  const src = ep.source || 'text';
  if (src === 'import' || ep.source_id) return 'import';
  if (src === 'chat' || src === 'auto_extract') return 'chat';
  if (src === 'review' || src === 'consolidation' || src === 'reflection') return 'organizer';
  if (src === 'text' || src === 'voice' || src === 'image') return 'user';
  return 'system';
}

/**
 * @param {string} userId
 * @param {string} episodeId
 * @returns {null | {
 *   episode_id: string,
 *   versions: { id: string, content_raw: string, status: string, created_at: string, current: boolean }[],
 *   events: object[],
 * }}
 */
export function episodeHistory(userId, episodeId) {
  const all = listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }) || [];
  const byId = new Map(all.map((e) => [e.id, e]));
  const changes = listChanges(userId, { limit: 100000 });

  // 流水里的改正关系（被删的版本只在这里留着 id）
  const linksFromLog = new Map();
  const link = (a, b) => {
    if (!a || !b) return;
    if (!linksFromLog.has(a)) linksFromLog.set(a, new Set());
    if (!linksFromLog.has(b)) linksFromLog.set(b, new Set());
    linksFromLog.get(a).add(b);
    linksFromLog.get(b).add(a);
  };
  for (const ev of changes) {
    for (const old of ev.supersedes || []) link(ev.episode_id, old);
    if (ev.superseded_by) link(ev.episode_id, ev.superseded_by);
  }

  const chain = new Set();
  const queue = [String(episodeId)];
  while (queue.length && chain.size < MAX_CHAIN) {
    const id = queue.shift();
    if (chain.has(id)) continue;
    chain.add(id);
    const ep = byId.get(id);
    const next = [
      ...(ep?.supersedes || []),
      ...(ep?.superseded_by ? [ep.superseded_by] : []),
      ...(linksFromLog.get(id) || []),
    ];
    for (const n of next) if (!chain.has(String(n))) queue.push(String(n));
  }

  const events = changes.filter((ev) => chain.has(ev.episode_id));
  if (!byId.has(String(episodeId)) && !events.length) return null;

  const withCreate = new Set(events.filter((ev) => ev.op === 'create').map((ev) => ev.episode_id));
  for (const id of chain) {
    const ep = byId.get(id);
    if (!ep || withCreate.has(id)) continue;
    events.push({
      at: ep.created_at, op: 'create', episode_id: id,
      actor: actorOfLegacyEpisode(ep), synthesized: true,
    });
  }
  events.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));

  // 同一毫秒建的前后版本 created_at 相同：按改正方向排（被改的在前），不然顺序取决于从哪个版本查进来。
  const prevOf = new Map(); // 新 → 它改掉的旧版本
  const addPrev = (newer, older) => {
    if (!newer || !older || !chain.has(String(newer)) || !chain.has(String(older))) return;
    if (!prevOf.has(String(newer))) prevOf.set(String(newer), new Set());
    prevOf.get(String(newer)).add(String(older));
  };
  for (const id of chain) {
    const ep = byId.get(id);
    for (const old of ep?.supersedes || []) addPrev(id, old);
    if (ep?.superseded_by) addPrev(ep.superseded_by, id);
  }
  for (const ev of changes) {
    for (const old of ev.supersedes || []) addPrev(ev.episode_id, old);
    if (ev.superseded_by) addPrev(ev.superseded_by, ev.episode_id);
  }
  const gen = new Map();
  const generation = (id, seen = new Set()) => {
    if (gen.has(id)) return gen.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    let g = 0;
    for (const p of prevOf.get(id) || []) g = Math.max(g, generation(p, seen) + 1);
    gen.set(id, g);
    return g;
  };

  const versions = [...chain]
    .map((id) => byId.get(id))
    .filter(Boolean)
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))
      || generation(String(a.id)) - generation(String(b.id))
      || String(a.id).localeCompare(String(b.id)))
    .map((ep) => ({
      id: ep.id,
      content_raw: ep.content_raw || '',
      status: ep.status || 'active',
      created_at: ep.created_at,
      current: ep.id === String(episodeId),
    }));

  return { episode_id: String(episodeId), versions, events };
}
