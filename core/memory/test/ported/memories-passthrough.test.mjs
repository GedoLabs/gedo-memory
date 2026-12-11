// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * T3 A 类「结构化记忆」直通道：别家整理好的记忆清单跳过 LLM 提取。
 *
 * 两条红线各锁若干：
 *   ① **不能把对话误判成记忆清单** —— 误判会跳过提取、把原始聊天记录直灌记忆层。
 *      判据是有没有 role；门槛 0.8 比会话探测的 0.6 严，宁可漏判走提取。
 *   ② **平台提示优先于形状探测** —— 用户明说了这是 ChatGPT 导出，就不许反过来
 *      被判成记忆直接入库。
 *
 * Run: npx vitest run test/ported/memories-passthrough.test.mjs
 *
 */

import { describe, it, expect } from 'vitest';
import { looksLikeMemoryList, parseMemoryList, MAX_MEMORY_ITEMS } from '../../src/services/source-parsers/memories/generic.mjs';
import { MAX_TAG_CHARS } from '../../src/memory/types.mjs';
import { parseSourceInput } from '../../src/services/source-parsers/index.mjs';

const json = (o) => Buffer.from(JSON.stringify(o), 'utf8');

describe('探测：什么算记忆清单', () => {
  it('对象数组（MemoryPlugin 式）', () => {
    const j = { memories: [{ content: '我在新加坡注册了公司', tags: ['work'] }, { content: '周末喜欢爬山' }] };
    expect(looksLikeMemoryList(j)).toBe(true);
    const { items } = parseMemoryList(j);
    expect(items.map((i) => i.content)).toEqual(['我在新加坡注册了公司', '周末喜欢爬山']);
    expect(items[0].tags).toEqual(['work']);
  });

  it('标签写成一整串字符串也收下 —— 别丢用户自己的数据', () => {
    // 别家导出把 tags 写成 `"工作, 合作"` 是常事。原先这里是
    // `Array.isArray ? … : []`，那条记忆的标签会一条不剩地消失，且界面无声。
    const j = { memories: [{ content: '与 River Labs 签了合作', tags: '工作, 合作、Q3' }] };
    expect(parseMemoryList(j).items[0].tags).toEqual(['工作', '合作', 'Q3']);
  });

  it('labels / categories 同样认，非字符串项丢弃', () => {
    expect(parseMemoryList({ memories: [{ content: 'a', labels: 'x;y' }] }).items[0].tags).toEqual(['x', 'y']);
    expect(parseMemoryList({ memories: [{ content: 'b', categories: ['p', null, 7, ''] }] }).items[0].tags).toEqual(['p', '7']);
  });

  it('单条标签封顶跟着 normalizeTags 走，不再是这条通道自己一套', () => {
    // 「统一封顶」的意思就是这个：导入侧不自己定长度，继承 memory/types 那一个数，
    // 于是同一条标签从别家文件进来、还是模型写进来，结果一样。
    const long = 'x'.repeat(200);
    expect(parseMemoryList({ memories: [{ content: 'e', tags: [long] }] }).items[0].tags[0])
      .toHaveLength(MAX_TAG_CHARS);
  });

  it('标签上限 8 条不变（超大导出不许灌爆确认队列）', () => {
    const many = Array.from({ length: 20 }, (_, i) => `t${i}`);
    expect(parseMemoryList({ memories: [{ content: 'c', tags: many }] }).items[0].tags).toHaveLength(8);
    // 拆字符串这条路同样受 8 条上限约束。
    expect(parseMemoryList({ memories: [{ content: 'd', tags: many.join(',') }] }).items[0].tags).toHaveLength(8);
  });

  it('纯字符串数组', () => {
    const j = ['我喜欢火箭队', '每天早上喝美式'];
    expect(looksLikeMemoryList(j)).toBe(true);
    expect(parseMemoryList(j).items).toHaveLength(2);
  });

  it('多种正文字段名都认（content/memory/text/value/fact）', () => {
    for (const k of ['content', 'memory', 'text', 'value', 'fact']) {
      expect(looksLikeMemoryList([{ [k]: '一条记忆' }, { [k]: '另一条记忆' }])).toBe(true);
    }
  });

  it('包一层也能找到（data/items/records…）', () => {
    expect(looksLikeMemoryList({ data: { records: [{ content: 'a' }, { content: 'b' }] } })).toBe(true);
  });

  it('同文去重 + 条数封顶', () => {
    const dup = parseMemoryList([{ content: '同一句' }, { content: '同一句' }, { content: '别的' }]);
    expect(dup.items).toHaveLength(2);
    const many = parseMemoryList(Array.from({ length: MAX_MEMORY_ITEMS + 50 }, (_, i) => `记忆条目第 ${i} 号`));
    expect(many.items).toHaveLength(MAX_MEMORY_ITEMS);
    expect(many.truncated).toBe(true);
  });
});

describe('红线：不许把对话当成记忆清单', () => {
  it('带 role 的消息数组一律拒（误判=聊天记录直灌记忆层）', () => {
    expect(looksLikeMemoryList([{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好呀' }])).toBe(false);
    expect(looksLikeMemoryList([{ sender: 'me', text: 'hi' }, { sender: 'ai', text: 'hello' }])).toBe(false);
    expect(looksLikeMemoryList([{ author: 'user', message: 'x' }, { author: 'bot', message: 'y' }])).toBe(false);
  });

  it('**一条带 role 就整体拒** —— 混合数组不许部分通过', () => {
    expect(looksLikeMemoryList([
      { content: '看着像记忆' }, { content: '也像' }, { content: '还像' },
      { role: 'user', content: '但这条有 role' },
    ])).toBe(false);
  });

  it('长段落不算记忆（那是文档，该走提取）', () => {
    expect(looksLikeMemoryList([{ content: 'x'.repeat(3000) }, { content: 'y'.repeat(3000) }])).toBe(false);
  });

  it('掺杂过半即拒 —— 0.8 门槛是刻意的安全裕度，不是随手写的数', () => {
    // 10 条里只有 4 条像记忆：0.8 门槛下拒（需 ≥8），门槛若被调松到 0.3 就会误判通过
    const mixed = [
      { content: '像记忆一' }, { content: '像记忆二' }, { content: '像记忆三' }, { content: '像记忆四' },
      { foo: 1 }, { bar: 2 }, { baz: 3 }, { qux: 4 }, { quux: 5 }, { corge: 6 },
    ];
    expect(looksLikeMemoryList(mixed)).toBe(false);
    // 刚好达标（8/10）则通过——证明拒的是比例不是"有杂质就拒"
    const mostly = [...Array(8)].map((_, i) => ({ content: `像记忆第 ${i} 条` })).concat([{ foo: 1 }, { bar: 2 }]);
    expect(looksLikeMemoryList(mostly)).toBe(true);
  });

  it('空数组 / 非数组 一律拒', () => {
    for (const j of [[], {}, null, 'string', 42]) expect(looksLikeMemoryList(j)).toBe(false);
  });
});

describe('注册表路由', () => {
  it('无平台提示 → 记忆清单命中 kind=memories', async () => {
    const r = await parseSourceInput({
      buffer: json({ memories: [{ content: '我在新加坡注册了公司' }, { content: '周末喜欢爬山' }] }),
      type: 'file', filename: 'export.json',
    });
    expect(r.kind).toBe('memories');
    expect(r.items).toHaveLength(2);
  });

  it('**平台提示了 chatgpt → 不许判成记忆**（用户明说了这是对话导出）', async () => {
    const r = await parseSourceInput({
      buffer: json([{ content: '看着像记忆的一句' }, { content: '另一句' }]),
      type: 'file', platform: 'chatgpt', filename: 'export.json',
    });
    expect(r.kind).not.toBe('memories');
  });

  it('真对话导出仍走 conversations，不被记忆探测截胡', async () => {
    const r = await parseSourceInput({
      buffer: json([{ title: '闲聊', mapping: null, messages: [
        { role: 'user', content: '今天怎么样' }, { role: 'assistant', content: '还不错' },
      ] }]),
      type: 'file', filename: 'export.json',
    });
    expect(r.kind).toBe('conversations');
  });
});
