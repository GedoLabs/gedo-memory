// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, expect, it } from 'vitest';
import { sourceItems } from '../tools/source-items.mjs';

/** 「找到的资料」卡：同一份文件命中几段并成一份（tools/source-items.mjs，新旧两棵树同一份）。 */
const hit = (id, text, over = {}) => ({ source: `${id}.pdf`, source_id: id, open_url: `/app/memory?view=knowledge&src=${id}`, where: 'p. 1', text, ...over });

describe('sourceItems', () => {
  it('同一份命中两段：一份，两段都在，最像的那段照旧是 snippet；别的文件不受影响', () => {
    expect(sourceItems([hit('a', '第 7 条'), hit('b', '清单'), hit('a', '第 3 条')])).toEqual([
      { source_id: 'a', title: 'a.pdf', snippet: '第 7 条', open_url: '/app/memory?view=knowledge&src=a', snippets: ['第 7 条', '第 3 条'] },
      { source_id: 'b', title: 'b.pdf', snippet: '清单', open_url: '/app/memory?view=knowledge&src=b' },
    ]);
  });
  it('先并再取四份：前四段都是同一份，后面的文件不会被挤掉', () => {
    const got = sourceItems([...['1', '2', '3', '4'].map((n) => hit('a', n)), hit('b', 'x'), hit('c', 'x'), hit('d', 'x'), hit('e', 'x')]);
    expect(got.map((i) => [i.source_id, i.snippets?.length])).toEqual([['a', 4], ['b', undefined], ['c', undefined], ['d', undefined]]);
  });
  it('每段截到 120 字；截完一模一样的只留一段；同名的两份文件还是两份', () => {
    const long = '长'.repeat(130);
    expect(sourceItems([hit('a', `${long}甲`), hit('a', `${long}乙`)])).toEqual([{ source_id: 'a', title: 'a.pdf', snippet: '长'.repeat(120), open_url: '/app/memory?view=knowledge&src=a' }]);
    expect(sourceItems([hit('a', 'x', { source: '合同' }), hit('b', 'x', { source: '合同' })])).toHaveLength(2);
  });
  it('没有正文的给空串，一条都没有给空', () => {
    expect(sourceItems([hit('a', undefined)])[0].snippet).toBe('');
    expect(sourceItems([])).toEqual([]);
  });
});
