// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 你确认过这一维的档（世界开发方案 §5.2，11-25 定：健康和财务两维的档要你确认过才进世界；确认在 Gedo 里做一次，读口带出来）。
 * 记在评估的那一维上：owner_confirmed: { level, at }。档变了，原来的确认就不算数（要重新确认）。纯函数，真假实现共用。
 */
import { LIFE_DIMENSIONS } from '../../lib/constants.mjs';

const invalid = (message) => Object.assign(new Error(message), { code: 'invalid' });
/** 这一维现在的档是不是你确认过的那一档。 */
export const isLevelConfirmed = (v) => Boolean(v && v.status === 'scored' && v.owner_confirmed && Number(v.owner_confirmed.level) === Number(v.level));

/**
 * 确认（或撤掉确认）一维的档。回新的评估，不改传进来的。
 * 这一维还评不出档的抛 not_scored；不认识的维抛 invalid。at：确认的时刻（ISO）。
 */
export function confirmDimensionLevel(assessment, dimension, { confirmed = true, at } = {}) {
  if (!LIFE_DIMENSIONS.includes(dimension)) throw invalid(`dimensions.confirmLevel: unknown dimension ${String(dimension)}`);
  const v = assessment?.dimensions?.[dimension];
  if (!v || v.status !== 'scored' || !Number.isFinite(Number(v.level))) throw Object.assign(new Error('dimensions.confirmLevel: this dimension has no level yet'), { code: 'not_scored' });
  const next = { ...v };
  if (confirmed) next.owner_confirmed = { level: Number(v.level), at: at ?? null }; else delete next.owner_confirmed;
  return { ...assessment, dimensions: { ...assessment.dimensions, [dimension]: next } };
}

/** 重新评一次以后：档没变的把原来的确认带过来，档变了的不带（原地改 next，回它）。 */
export function carryLevelConfirmations(prevDimensions, nextDimensions) {
  for (const [dim, v] of Object.entries(nextDimensions || {})) {
    const was = prevDimensions?.[dim]?.owner_confirmed;
    if (was && v?.status === 'scored' && Number(was.level) === Number(v.level)) v.owner_confirmed = { ...was }; else if (v) delete v.owner_confirmed;
  }
  return nextDimensions;
}
