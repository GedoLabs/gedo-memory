// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
// share.forOwner（contract/added.mjs，12-25）：存着的一份范围，给你自己看的样子。名单里没了人物卡的，说得出他叫什么。
import { describe, it, expect } from 'vitest';
import { ADDED_IMPL } from '../ops/added.mjs';
import { ADDED_OPERATIONS } from '../contract/added.mjs';
import { createFake } from '../contract/fake.mjs';

const real = ADDED_IMPL['share.forOwner'];
const fake = createFake()['share.forOwner'];
const person = (id, name) => ({ id, entity_type: 'person', name });

describe('share.forOwner', () => {
  it('「连接」和 Gedo 世界在用', () => {
    expect(ADDED_OPERATIONS['share.forOwner'].consumers).toEqual(['connect', 'world']);
  });
  it('卡都在：和存的那份一样；存的名字从不带出去', () => {
    for (const impl of [real, fake]) {
      const row = { context: 'work', exclude_people: ['p1'], people_names: [{ id: 'p1', name: '李雷', aliases: ['小雷'] }] };
      expect(impl(row, [person('p1', '李雷')])).toEqual({ context: 'work', exclude_people: ['p1'] });
      expect(impl({ context: 'all' }, [])).toEqual({ context: 'all' });
      expect(impl(row, null)).toEqual({ context: 'work', exclude_people: ['p1'] }); // 卡没读到：不说谁没了
    }
  });
  it('没了卡的、卡改成别的类型的：说得出叫什么；名字没留下、锁着的给 null；来路的同意看 hidden_people', () => {
    for (const impl of [real, fake]) {
      const people_names = [{ id: 'gone', name: '李雷', aliases: [] }, { id: 'gone', name: '雷哥', aliases: [] }, { id: 'shut', name: '⟨sealed⟩', aliases: [] }];
      const cards = [person('p1', '韩梅梅'), { id: 'org', entity_type: 'org', name: '北风' }];
      const gone_people = [{ id: 'gone', name: '雷哥' }, { id: 'org', name: '北风' }, { id: 'shut', name: null }, { id: 'old', name: null }];
      expect(impl({ exclude_people: ['gone', 'p1', 'org', 'shut', 'old'], people_names }, cards)).toEqual({ exclude_people: ['gone', 'p1', 'org', 'shut', 'old'], gone_people });
      expect(impl({ hidden_people: ['gone'], people_names }, cards, 'hidden_people')).toEqual({ hidden_people: ['gone'], gone_people: [{ id: 'gone', name: '雷哥' }] });
    }
  });
});
