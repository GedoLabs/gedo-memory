// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 按用户分文件的 JSONL 向量旁路（memory/vector-file.mjs）——原文层与记录路共用。
 *
 * 钉这些：
 *   ① 新 id 追加、同 id 覆盖（整文件重写、不留重复行）、删除与按条件删除；
 *   ② 检索与按 id 取分：余弦、维度不对的不比、allow 过滤不占名额；
 *   ③ assumeNew：调用方保证 id 是新的时直接追加，不为查重去解析整个文件（原文层每轮都写，
 *      500 轮实测 27.9s → 0.23s）。读侧照旧以最后一行为准。
 *
 * Run: npx vitest run test/ported/vector-file.test.mjs
 *
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../src/lib/data-dir.mjs';
import { createFileVectorIndex } from '../../src/memory/vector-file.mjs';

const DIR = dataPath('vector-file-test');
const fileOf = (userId) => path.join(DIR, `${userId}.jsonl`);
const idx = createFileVectorIndex(fileOf);
const lines = (userId) => fs.readFileSync(fileOf(userId), 'utf8').split('\n').filter(Boolean);
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe('① 写', () => {
  it('新 id 追加；同 id 覆盖时整文件重写、不留重复行', () => {
    expect(idx.save('w', [{ id: 'a', vector: [1, 0] }, { id: 'b', vector: [0, 1] }])).toBe(2);
    expect(lines('w')).toHaveLength(2);
    idx.save('w', [{ id: 'a', vector: [0, 1] }]);
    expect(lines('w')).toHaveLength(2);
    expect(idx.score('w', [0, 1], ['a']).get('a')).toBeCloseTo(1, 6);
  });

  it('删除与按条件删除', () => {
    idx.save('d', [{ id: 'x1', vector: [1, 0] }, { id: 'x2', vector: [1, 0] }, { id: 'y1', vector: [1, 0] }]);
    expect(idx.remove('d', ['x1', 'nope'])).toBe(1);
    expect(idx.removeWhere('d', (id) => id.startsWith('x'))).toBe(1);
    expect(idx.search('d', [1, 0]).map((r) => r.id)).toEqual(['y1']);
  });
});

describe('② 读', () => {
  it('余弦排序；维度不对的不比；allow 挡下的不占名额', () => {
    idx.save('r', [
      { id: 'near', vector: [1, 0.1] }, { id: 'far', vector: [0, 1] },
      { id: 'blocked', vector: [1, 0] }, { id: 'wrongdim', vector: [1, 0, 0] },
    ]);
    const res = idx.search('r', [1, 0], { topK: 2, allow: (id) => id !== 'blocked' });
    expect(res.map((r) => r.id)).toEqual(['near', 'far']);
    expect(idx.score('r', [1, 0], ['near', 'wrongdim', 'missing']).size).toBe(1);
    expect(idx.search('nobody', [1, 0])).toEqual([]);
    expect(idx.search('r', [0, 0])).toEqual([]);
  });
});

describe('③ assumeNew', () => {
  it('直接追加；读侧以最后一行为准', () => {
    idx.save('n', [{ id: 'p', vector: [1, 0] }], { assumeNew: true });
    idx.save('n', [{ id: 'q', vector: [0, 1] }], { assumeNew: true });
    expect(lines('n')).toHaveLength(2);
    // 调用方违约（重复 id）也不出错：追加一行，读到的是最后那条
    idx.save('n', [{ id: 'p', vector: [0, 1] }], { assumeNew: true });
    expect(lines('n')).toHaveLength(3);
    expect(idx.score('n', [0, 1], ['p']).get('p')).toBeCloseTo(1, 6);
    expect(idx.search('n', [0, 1]).map((r) => r.id).sort()).toEqual(['p', 'q']);
  });
});
