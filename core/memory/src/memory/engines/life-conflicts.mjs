// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对不上的（MEMORY_LIFE_REDESIGN_2026-11 §4.2 第 2 条、§4.3；字段级设计稿 §8）——判法。纯函数：不读库、不读墙钟。
 *
 * 规则版：两条人生节点同一类、说的像是同一件事，年份却差了 1–3 年（记错年份多半差一两年；差得更远多是两件事）。
 * 「像」＝原话字面很像（字二元组 Jaccard ≥ 0.45），或挂着同一张图鉴卡 / 同一座城且 ≥ 0.35。只靠同一座城不算：
 * 一个人在同一座城里的几次换工作，字面相似度本来就有 0.25 上下（11-24 在 Alex 的演示数据上撞到过，两对都是误报）。
 * 宁可漏，不要错：误报每一条都要你点一下。
 *
 * 用在两处：记忆页「对不上的」（memory-file.service detectLifeConflicts）与给世界的读口 reads.conflicts
 *（世界开发方案 G9「互相矛盾的组要上游标」）。真假两个记忆实现都调这一份，判法只写一处。
 */

/** 情节的事件年份（event_time.value 的前四位）；没有回 null。 */
export function yearOfEpisode(ep) {
  const m = typeof ep?.event_time?.value === 'string' ? /^(\d{4})/.exec(ep.event_time.value) : null;
  return m ? Number(m[1]) : null;
}

function bigrams(text) {
  const t = String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
}

/** 一对的键（两个 id 排好序拼起来）：你点过「两件不同的事」或挑过哪年的，按它记下、不再问。 */
export const lifeConflictKey = (a, b) => [String(a), String(b)].sort().join('|');

/**
 * 找出对不上的几对。只看已经发生、有事件年份的人生节点。
 * @param {object[]} episodes
 * @param {{ dismissed?: Iterable<string> }} [opts] 已经答过的对（lifeConflictKey）
 * @returns {Array<{ key: string, kind: string, similarity: number, a: object, b: object }>} 相似度高的在前；a、b 是原来的情节行
 */
export function findLifeConflicts(episodes, { dismissed = [] } = {}) {
  const skip = new Set(dismissed);
  const eps = (Array.isArray(episodes) ? episodes : [])
    .filter((e) => e && e.id && e.life_event && e.life_event.status !== 'upcoming' && yearOfEpisode(e) != null);
  const grams = new Map(eps.map((e) => [e.id, bigrams(e.content_raw)]));
  const out = [];
  for (let i = 0; i < eps.length; i++) {
    for (let j = i + 1; j < eps.length; j++) {
      const a = eps[i]; const b = eps[j];
      if (a.life_event.kind !== b.life_event.kind) continue;
      const gap = Math.abs(yearOfEpisode(a) - yearOfEpisode(b));
      if (gap === 0 || gap > 3) continue;
      if (skip.has(lifeConflictKey(a.id, b.id))) continue;
      const sim = jaccard(grams.get(a.id), grams.get(b.id));
      const sharedEntity = (a.entity_ids || []).some((x) => (b.entity_ids || []).includes(x));
      const cityA = a.life_event.place?.city || a.life_event.place?.name; const cityB = b.life_event.place?.city || b.life_event.place?.name;
      const samePlace = !!cityA && cityA === cityB;
      if (sim >= 0.45 || ((sharedEntity || samePlace) && sim >= 0.35)) {
        out.push({ key: lifeConflictKey(a.id, b.id), kind: a.life_event.kind, similarity: Math.round(sim * 100) / 100, a, b });
      }
    }
  }
  return out.sort((x, y) => y.similarity - x.similarity);
}
