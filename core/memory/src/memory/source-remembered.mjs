// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 资料清单上，每份资料「记住的最要紧一句」（GET /v1/memory/sources 的 remembered）。
 *
 * 本人的记忆只过一遍，按资料归好，不是一份资料查一次。几条的口径和经历页一样（episode-page 的 current）：被新的说法换掉的不算，
 * 过期的、不让 AI 提起的都算——这张清单是给本人看的，点进去看得到它们。
 *
 * 只有这一份：旧树转出它，所以不引带宿主的东西。
 */
import { firstSentence } from '../lib/share-scope.mjs';

const impactOf = (ep) => (typeof ep.impact_score === 'number' ? ep.impact_score : 0.5);
/** 重要的在前，一样重要取新的。 */
const byWeight = (a, b) => impactOf(b) - impactOf(a) || String(b.created_at || '').localeCompare(String(a.created_at || ''));

/**
 * @param {Array<object>} episodes 本人的整份记忆
 * @returns {Map<string, { count: number, text: string }>} 资料编号 → 现在在用的有几条、最要紧那条的第一句；一条都没有的不在里面
 */
export function rememberedBySource(episodes) {
  const bySource = new Map();
  for (const ep of episodes) {
    if (!ep.source_id || ep.status === 'superseded') continue;
    const got = bySource.get(ep.source_id);
    if (!got) { bySource.set(ep.source_id, { count: 1, top: ep }); continue; }
    got.count += 1;
    if (byWeight(ep, got.top) < 0) got.top = ep;
  }
  return new Map([...bySource].map(([id, { count, top }]) => [id, { count, text: firstSentence(top.content_raw) }]));
}
