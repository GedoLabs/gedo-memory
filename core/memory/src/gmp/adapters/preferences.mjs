// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 生活偏好（identity.extra.life_preferences，G18）在四份适配视图里的写法。
 *
 * 四个适配器共用这一份：词表值的英文说法只在这里写一次，加一个词表值只改一处
 * （test/gmp-life-preferences-export.test.mjs 守着「每个值都有说法」）。原话照录、不翻译：
 * 那是他自己说的那一句，翻过就不是了。
 */

import { PREFERENCE_VOCAB } from '../../memory/life-preferences.mjs';

const KEY_LABELS = { budget_band: 'Budget', diet: 'Diet', pace: 'Pace', mobility: 'Mobility' };

export const VALUE_LABELS = {
  budget_band: { lean: 'tight, spend carefully', standard: 'standard', comfort: 'comfort first' },
  diet: {
    none: 'no restrictions', vegetarian: 'vegetarian', vegan: 'vegan', halal: 'halal', kosher: 'kosher',
    gluten_free: 'gluten-free', lactose_free: 'lactose-free', allergy: 'food allergies', other: 'other restrictions',
  },
  pace: { relaxed: 'relaxed', balanced: 'balanced', packed: 'packed' },
  mobility: {
    walks_a_lot: 'happy to walk a lot', limited_walking: "can't walk far", wheelchair: 'uses a wheelchair',
    with_kids: 'with kids', with_elderly: 'with older relatives',
  },
};

/** 与主对话偏好块（life-preferences.mjs 的 renderPreferenceBlock）同一句话：只写他说过的，冲突时听这一次的。 */
export const PREFERENCES_LEAD =
  'They stated these themselves; none of it is inferred. Apply them when planning or recommending. '
  + 'If a request conflicts, follow the request but say so.';

/**
 * 一项一句，不带列表符号（排版交给各适配器）：受控值那几项在前，底线清单收尾。
 * 没有偏好返回空数组，调用方据此整段不出。
 *
 * @param {object} identity .gmp identity.json
 * @param {{ quotes?: boolean, neverMax?: number }} [opts]
 *   `quotes: false` 省掉原话、`neverMax` 限底线条数 —— 给篇幅最紧的 Gem 用。
 *   diet 的原话总是带着：具体忌口（不吃香菜、对花生过敏）按词表的设计只写在原话里，
 *   省掉它就只剩一句「有过敏」。
 * @returns {string[]}
 */
export function preferenceLines(identity, { quotes = true, neverMax = Infinity } = {}) {
  const p = identity?.extra?.life_preferences;
  if (!p || typeof p !== 'object') return [];
  const lines = [];
  for (const key of Object.keys(PREFERENCE_VOCAB)) {
    const e = p[key];
    if (!e?.value) continue;
    const label = VALUE_LABELS[key]?.[e.value] || e.value;
    const quote = e.quote && (quotes || key === 'diet') ? ` (in their words: “${e.quote}”)` : '';
    lines.push(`${KEY_LABELS[key]}: ${label}${quote}`);
  }
  const never = Array.isArray(p.never) ? p.never.map(x => x?.value).filter(Boolean) : [];
  if (never.length) {
    const shown = never.slice(0, neverMax);
    const more = never.length - shown.length;
    lines.push(`Never again: ${shown.join('; ')}${more ? ` (+${more} more)` : ''}`);
  }
  return lines;
}

export default { VALUE_LABELS, PREFERENCES_LEAD, preferenceLines };
