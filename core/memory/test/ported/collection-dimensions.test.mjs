// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 资料集的八维归类已退役。
 *
 * 这个文件从「测归类能用」翻面成「测归类不再写入」——理由与聚合平台红线那次相同：
 * 拍板只写在文档里会漂回来，得有一条断言钉住。八维是**关于人**的分类轴，资料是
 * **关于世界**的；分类器猜出来的维度此前唯一的消费方是「在认知树查看」假桥，
 * 那座桥同批删掉了。
 *
 * Run: npx vitest run test/ported/collection-dimensions.test.mjs
 *
 */

import { describe, it, expect, afterAll } from 'vitest';
import * as CollectionStore from '../../src/memory/collection-store.mjs';
import { wipeUserMemory } from '../../src/memory/memory-file.service.mjs';

const {
  createCollection, updateCollection, listCollections, getCollection, deleteCollection,
} = CollectionStore;

const U = `col-dim-${Date.now()}`;
afterAll(() => wipeUserMemory(U));

describe('collection dimensions retired (D1)', () => {
  it('does not persist dimensions on create', () => {
    const col = createCollection(U, { name: '职业成长笔记', dimensions: ['career', 'growth'] });
    expect(col.dimensions).toBeUndefined();
    expect(getCollection(U, col.id).dimensions).toBeUndefined();
    deleteCollection(U, col.id);
  });

  it('does not persist dimensions on update, and leaves other fields alone', () => {
    const col = createCollection(U, { name: '健身计划', notes: '每周力量训练' });
    const updated = updateCollection(U, col.id, { notes: '改成每周三次', dimensions: ['health'] });
    expect(updated.dimensions).toBeUndefined();
    expect(updated.notes).toBe('改成每周三次');
    expect(listCollections(U).find((c) => c.id === col.id)?.dimensions).toBeUndefined();
    deleteCollection(U, col.id);
  });

  it('no longer exports a dimension suggester', () => {
    expect(CollectionStore.suggestCollectionDimensions).toBeUndefined();
  });
});
