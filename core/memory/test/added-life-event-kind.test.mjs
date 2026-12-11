// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// time.lifeEventKindOf（contract/added.mjs，11-24 tasks 点名）：目标办完写成人生事件时按标题判种类（MEMORY_LIFE_REDESIGN §3.5.1）。
// 只按关键词判，不走 classifyLifeEventByRules 前面那道主语闸——目标的主语就是本人，标题里多半没有「我」。
import { describe, it, expect } from 'vitest';
import { ADDED_IMPL } from '../ops/added.mjs';
import { ADDED_OPERATIONS } from '../contract/added.mjs';

const kindOf = ADDED_IMPL['time.lifeEventKindOf'];

describe('time.lifeEventKindOf', () => {
  it('登记给 tasks；inbox.withdraw / episodes.list 也把 tasks 列进使用方', () => {
    expect(ADDED_OPERATIONS['time.lifeEventKindOf'].consumers).toEqual(['tasks']);
    expect(ADDED_OPERATIONS['inbox.withdraw'].consumers).toContain('tasks');
    expect(ADDED_OPERATIONS['episodes.list'].consumers).toContain('tasks');
  });
  it('没有主语的目标标题也认得出种类', () => {
    expect(kindOf('硕士毕业')).toBe('education');
    expect(kindOf('搬到新加坡')).toBe('relocation');
    expect(kindOf('Retire early')).toBe('career');
    expect(kindOf('引っ越しを終える')).toBe('relocation');
  });
  it('判得出的照判（马拉松算成就）；认不出回 null，空的也回 null', () => {
    expect(kindOf('跑完第一个马拉松')).toBe('achievement');
    expect(kindOf('整理书房')).toBeNull();
    expect(kindOf('')).toBeNull();
    expect(kindOf(null)).toBeNull();
  });
});
