// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 文件向量索引的增量路径（W8，AML 参赛方案 §4.2）：追加写入把新行接到缓存矩阵后面、别的写者追加的尾巴只解析尾巴、
 * 重写（删除）后整文件重来。钉的是「结果与整文件重解析逐条相同」。
 *
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, appendFileSync, writeFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('../../src/memory/embedding-providers.mjs', () => ({ isActiveEmbeddingModel: () => true }));
const { createFileVectorIndex } = await import('../../src/memory/vector-file.mjs');

const unit = (i, dim = 4) => { const v = new Array(dim).fill(0); v[i % dim] = 1; return v; };
let dir;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'vecfile-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('vector-file 增量', () => {
  it('追加写入后缓存直接可用，与整文件重解析结果相同；外部追加只解析尾巴', () => {
    const idx = createFileVectorIndex((u) => path.join(dir, `${u}.jsonl`));
    const fresh = createFileVectorIndex((u) => path.join(dir, `${u}.jsonl`));
    idx.save('u', [{ id: 'a', vector: unit(0), meta: { model: 'm' } }, { id: 'b', vector: unit(1), meta: { model: 'm' } }]);
    expect(idx.search('u', unit(1), { topK: 1 })[0].id).toBe('b'); // 建缓存
    // 追加一批（assumeNew）：缓存被就地扩展
    idx.save('u', [{ id: 'c', vector: unit(2), meta: { model: 'm' } }], { assumeNew: true });
    expect(idx.search('u', unit(2), { topK: 1 })[0].id).toBe('c');
    expect(idx.ids('u').sort()).toEqual(['a', 'b', 'c']);
    // 别的写者追加（直接写文件）：只解析尾巴
    const p = path.join(dir, 'u.jsonl');
    appendFileSync(p, `${JSON.stringify({ id: 'd', v: unit(3), model: 'm', dim: 4 })}\n`);
    const st = statSync(p); utimesSync(p, new Date(), new Date(st.mtimeMs + 2000));
    expect(idx.search('u', unit(3), { topK: 1 })[0].id).toBe('d');
    expect(idx.score('u', unit(0), ['a', 'd']).get('a')).toBeCloseTo(1, 6);
    // 与从零解析的另一份索引逐条一致
    const want = fresh.search('u', [1, 1, 1, 1], { topK: 10 }).map((x) => x.id).sort();
    expect(idx.search('u', [1, 1, 1, 1], { topK: 10 }).map((x) => x.id).sort()).toEqual(want);
    expect(want).toEqual(['a', 'b', 'c', 'd']);
  });
  it('覆盖已有 id 与删除都整文件重写，之后结果正确；文件被整个换掉（尾巴接不上）就重解析', () => {
    const idx = createFileVectorIndex((u) => path.join(dir, `${u}.jsonl`));
    idx.save('u', [{ id: 'a', vector: unit(0), meta: { model: 'm' } }, { id: 'b', vector: unit(1), meta: { model: 'm' } }]);
    idx.search('u', unit(0), { topK: 1 });
    idx.save('u', [{ id: 'a', vector: unit(2), meta: { model: 'm' } }]); // 覆盖 → 重写
    expect(idx.search('u', unit(2), { topK: 1 })[0].id).toBe('a');
    expect(idx.remove('u', ['b'])).toBe(1);
    expect(idx.ids('u')).toEqual(['a']);
    // 文件被换成一份更长但不同的内容（模拟别的进程重写）：尾巴不从一行开头起 → 整文件重解析
    const p = path.join(dir, 'u.jsonl');
    writeFileSync(p, `${JSON.stringify({ id: 'x', v: unit(1), model: 'm', dim: 4 })}\n${JSON.stringify({ id: 'y', v: unit(3), model: 'm', dim: 4 })}\n${JSON.stringify({ id: 'z', v: unit(0), model: 'm', dim: 4 })}\n`);
    const st = statSync(p); utimesSync(p, new Date(), new Date(st.mtimeMs + 2000));
    expect(idx.ids('u').sort()).toEqual(['x', 'y', 'z']);
    expect(idx.search('u', unit(3), { topK: 1 })[0].id).toBe('y');
  });
  it('大批追加不丢不乱：三轮各 500 条后前 k 名与重建一致', () => {
    const idx = createFileVectorIndex((u) => path.join(dir, `${u}.jsonl`));
    const all = [];
    for (let round = 0; round < 3; round++) {
      const batch = Array.from({ length: 500 }, (_, i) => { const v = Array.from({ length: 8 }, (_, k) => Math.sin(round * 1000 + i * 8 + k)); return { id: `r${round}-${i}`, vector: v, meta: { model: 'm' } }; });
      all.push(...batch);
      idx.save('u', batch, { assumeNew: true });
      idx.search('u', all[0].vector, { topK: 3 });
    }
    const fresh = createFileVectorIndex((u) => path.join(dir, `${u}.jsonl`));
    const q = all[777].vector;
    expect(idx.search('u', q, { topK: 5 }).map((x) => x.id)).toEqual(fresh.search('u', q, { topK: 5 }).map((x) => x.id));
    expect(idx.ids('u').length).toBe(1500);
  });
});
