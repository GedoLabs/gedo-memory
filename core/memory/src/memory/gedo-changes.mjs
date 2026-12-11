// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「Gedo 自己动过什么」——账号级的变动账本。
 *
 * Nowledge 的说法是「不经你手，什么都不会变」；Gedo 兑现不了那一句——对话里高置信的会自动记下、
 * 夜间整理会把画像改写、导入能开自动收下。能兑现的是另一句：**Gedo 自己动过的每一处都记在这里，能撤的都能撤**。
 *
 * 两份来源，这里只读、只拼：
 *   · 记忆：AMR O5 的变更流水（changes.jsonl），挑 actor 不是你的那些（chat / mcp / import / organizer / system）；
 *   · 画像：O3 画像守卫的写前快照（profile-snapshots.jsonl，环形 10 份），相邻两份（最后一份对此刻）比热层条目。
 * 你亲手做的改动不在这张表里——那些你本来就知道。
 *
 * 能撤的三种：自动收下的那条（按它的候选撤，与收件箱「撤销」同一条路）、夜间整理的一整批（按 run_id）、
 * 画像的某一处（恢复成那次改写之前的样子）。其余（比如共享标签、权重刷新）只列不撤。
 */

import { listChanges } from './change-log.mjs';
import { hotEntries, listProfileSnapshots, isRestorableProfileField } from './profile-guard.mjs';
import { getMemoryStore } from './store/index.mjs';
import { Store } from '../lib/store.mjs';

const MemoryFileService = getMemoryStore();
const store = Store();
const DAY = 86400000;
const RUN_OPS = new Set(['merge', 'archive', 'organize_accept']);

/** 画像两份之间，热层哪几处变了：每处给去掉的与加上的条目（截短）。 */
export function profileDiff(before, after) {
  const b = hotEntries(before || {});
  const a = hotEntries(after || {});
  const out = [];
  for (const field of new Set([...b.keys(), ...a.keys()])) {
    if (!isRestorableProfileField(field)) continue;
    const bv = b.get(field) || new Set();
    const av = a.get(field) || new Set();
    const removed = [...bv].filter((x) => !av.has(x)).map((x) => x.slice(0, 120));
    const added = [...av].filter((x) => !bv.has(x)).map((x) => x.slice(0, 120));
    if (removed.length || added.length) out.push({ field, removed, added });
  }
  return out;
}

/**
 * @param {string} userId
 * @param {{ days?: number, now?: number, limit?: number }} [opts]
 */
export function gedoChanges(userId, { days = 30, now = Date.now(), limit = 200 } = {}) {
  const since = new Date(now - days * DAY).toISOString();
  const eps = new Map((MemoryFileService.listEpisodes(userId, { limit: 100000, includeSuperseded: true, includeExcluded: true }) || []).map((e) => [e.id, e]));
  const capsByEpisode = new Map();
  for (const c of store.listCaptures(userId, { limit: 100000, maxAgeDays: 36500 }) || []) {
    if (c.episode_id) capsByEpisode.set(c.episode_id, c);
  }

  const memories = (listChanges(userId, { limit: 100000 }) || [])
    .filter((ev) => ev.actor !== 'user' && String(ev.at || '') >= since)
    .sort((x, y) => String(y.at).localeCompare(String(x.at)))
    .slice(0, limit)
    .map((ev) => {
      const ep = eps.get(ev.episode_id);
      let undo = null;
      if (ev.run_id && RUN_OPS.has(ev.op)) undo = { kind: 'run', run_id: ev.run_id };
      else if (ev.op === 'create') {
        const c = capsByEpisode.get(ev.episode_id);
        if (c && (c.status === 'saved' || c.status === 'confirmed')) undo = { kind: 'capture', capture_id: c.id };
      }
      return {
        at: ev.at, op: ev.op, actor: ev.actor, episode_id: ev.episode_id,
        ...(ev.run_id ? { run_id: ev.run_id } : {}),
        ...(ev.fields ? { fields: ev.fields } : {}),
        excerpt: ep ? String(ep.content_raw || '').slice(0, 100) : null,
        status: ep ? (ep.status || 'active') : 'gone',
        undo,
      };
    });

  const snaps = listProfileSnapshots(userId);
  const current = MemoryFileService.getProfile(userId);
  const profile = snaps
    .map((snap, i) => ({
      at: snap.at,
      source: snap.reason || null,
      fields: profileDiff(snap.profile, i + 1 < snaps.length ? snaps[i + 1].profile : current),
    }))
    // 你自己点的「恢复这一处」也会拍快照，那是你做的事，不列
    .filter((row) => row.source !== 'user_restore' && String(row.at || '') >= since && row.fields.length)
    .reverse();

  return { days, memories, profile };
}
