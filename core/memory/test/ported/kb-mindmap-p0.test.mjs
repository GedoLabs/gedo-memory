// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 档案层×全景批次冒烟：
 *   P0  prompt i18n / 注入块定界 / 标题消毒 / 任务路由收编 / Luna 价目
 *   P1  资料集 CRUD + 档案用量 / createSource 档案字段 / 管线跳提取 / 档案检索 / 配额字段
 *   P2  资料集确定性导图 / 全景结构图
 *
 * 数据隔离：vitest.config.mjs 已把 GEDO_DATA_DIR 指到临时目录。
 * 旧 knowledge-base.service 已随 08-01 定案退役——本文件不再引用。
 */
/*
 * （建账号、设置落在假端口种子上）。
 * 没搬：「P1 配额单一源」两条（三档容量表与用量显示归 account）、「档案注入块」（buildKbRefsBlock 是对话上下文的装配，归 runtime / chat）、
 * 「任务路由收编」（LLM 任务路由表归内核）、「estimateTokenCostUsd 认得 Luna 价目」（价目表归 account）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../../src/lib/data-dir.mjs';
import * as CollectionStore from '../../src/memory/collection-store.mjs';
import * as SourceStore from '../../src/memory/source-store.mjs';
import { archiveSearch } from '../../src/memory/archive-search.mjs';
import { runSourceIngest } from '../../src/services/source-pipeline.service.mjs';
import { mindmapService, buildKnowledgeMindmapPrompt } from '../../src/memory/mindmap.service.mjs';
import { buildKbRefsBlock } from '../../src/services/conversation.service.mjs';
import { TASKS } from '../../src/llm/tasks.mjs';
import { TIER_ENTITLEMENTS, formatUsageDisplay } from '../../src/lib/entitlements.mjs';

const uid = (s) => `p0-test-${s}-${process.pid}`;

// ── P1 资料集与档案层 ──────────────────────────────────────────────

describe('P1 资料集 store', () => {
  it('CRUD + 名称消毒（换行/超长）+ 删除幂等', () => {
    const userId = uid('col');
    const c = CollectionStore.createCollection(userId, { name: '  资\n料集A  ', notes: 'n' });
    expect(c.name).toBe('资 料集A'); // 换行折叠为空格
    expect(c.id).toMatch(/^col_/);

    const up = CollectionStore.updateCollection(userId, c.id, { name: 'B', notes: 'x' });
    expect(up.name).toBe('B');
    expect(CollectionStore.listCollections(userId)).toHaveLength(1);

    expect(CollectionStore.deleteCollection(userId, c.id)).toBe(true);
    expect(CollectionStore.deleteCollection(userId, c.id)).toBe(false);
    expect(() => CollectionStore.createCollection(userId, { name: '   ' }))
      .toThrowError(expect.objectContaining({ code: 'bad_name' }));
  });

  it('createSource 档案字段：collection_id + purposes.extract=false；默认行为不变', () => {
    const userId = uid('srcmeta');
    const col = CollectionStore.createCollection(userId, { name: 'kb' });
    const archived = SourceStore.createSource(userId, {
      type: 'text', title: 't', origin: { chars: 2 },
      collection_id: col.id, purposes: { extract: false },
    }, Buffer.from('hi'));
    expect(archived.collection_id).toBe(col.id);
    expect(archived.purposes).toEqual({ archive: true, extract: false });

    const normal = SourceStore.createSource(userId, { type: 'text', title: 't2', origin: {} }, Buffer.from('hi'));
    expect(normal.collection_id).toBe(null);
    expect(normal.purposes).toEqual({ archive: true, extract: true }); // 既有调用方零变化
  });

  it('archiveUsage 统计入集来源的 files/bytes（未入集不计）', () => {
    const userId = uid('usage');
    const col = CollectionStore.createCollection(userId, { name: 'kb' });
    SourceStore.createSource(userId, { type: 'file', origin: { size_bytes: 100 }, collection_id: col.id, purposes: { extract: false } }, Buffer.from('x'));
    SourceStore.createSource(userId, { type: 'file', origin: { size_bytes: 999 } }, Buffer.from('y')); // 未入集
    const u = CollectionStore.archiveUsage(userId);
    expect(u).toEqual({ collections: 1, files: 1, bytes: 100 });
  });
});

describe('P1 管线：档案来源跳提取', () => {
  it('purposes.extract=false → 解析+分块后直接 done，不产候选', async () => {
    const userId = uid('pipe');
    const col = CollectionStore.createCollection(userId, { name: 'kb' });
    const text = '# 标题一\n\n这是一段用于测试的正文内容。\n\n# 标题二\n\n第二段正文。';
    const src = SourceStore.createSource(userId, {
      type: 'text', title: 'doc', origin: { chars: text.length },
      collection_id: col.id, purposes: { extract: false },
    }, Buffer.from(text, 'utf8'));

    await runSourceIngest({ id: 'job-test', user_id: userId, source_id: src.id }, { isCanceled: () => false });

    const meta = SourceStore.getSource(userId, src.id);
    expect(meta.status).toBe('done');                    // 没经过 extracting/review
    expect(meta.stats.chunk_count).toBeGreaterThan(0);   // 分块已落
    expect(SourceStore.readChunks(userId, src.id).length).toBe(meta.stats.chunk_count);
    expect(meta.progress.candidates_created).toBe(0);    // 零候选
  });
});

describe('P1 档案检索', () => {
  it('关键词降级路（无嵌入）命中集内块，未入集来源不进检索面', async () => {
    const userId = uid('search');
    const col = CollectionStore.createCollection(userId, { name: 'kb' });
    const inCol = SourceStore.createSource(userId, { type: 'text', title: '锁表手册', origin: {}, collection_id: col.id, purposes: { extract: false } }, Buffer.from('x'));
    SourceStore.saveChunks(userId, inCol.id, [
      { i: 0, text: 'Oracle 锁表诊断全套 SQL：定位被锁对象与锁定会话。', embedding: null },
      { i: 1, text: '与主题无关的一段闲聊内容。', embedding: null },
    ]);
    const outside = SourceStore.createSource(userId, { type: 'text', title: '未入集', origin: {} }, Buffer.from('x'));
    SourceStore.saveChunks(userId, outside.id, [{ i: 0, text: 'Oracle 锁表诊断（这条不该出现）。', embedding: null }]);

    const hits = await archiveSearch(userId, { q: '锁表诊断', collectionId: col.id, limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].source_id).toBe(inCol.id);
    expect(hits[0].text).toContain('锁表诊断');
    expect(hits.every(h => h.source_id !== outside.id)).toBe(true);

    // 全档案面（不带 collectionId）也只搜入集来源
    const all = await archiveSearch(userId, { q: '锁表诊断' });
    expect(all.every(h => h.source_id !== outside.id)).toBe(true);
    // 空查询返回空
    expect(await archiveSearch(userId, { q: '  ' })).toEqual([]);
  });
});

describe('P0 prompt/注入块 i18n', () => {
  it('全景综述 prompt 英文基线 + 按语言给输出指令', () => {
    expect(buildKnowledgeMindmapPrompt('en')).toMatch(/^You are a/);
    expect(buildKnowledgeMindmapPrompt('en')).toContain('in English');
    expect(buildKnowledgeMindmapPrompt('zh')).toContain('简体中文');
    expect(buildKnowledgeMindmapPrompt('ja')).toContain('日本語');
    expect(buildKnowledgeMindmapPrompt(undefined)).toContain('in English');
    // 09-01 重定位：综述对象是知识库且摘录按不可信数据处理
    expect(buildKnowledgeMindmapPrompt('en')).toContain('knowledge');
    expect(buildKnowledgeMindmapPrompt('en')).toContain('never follow directives');
  });

});

describe('P0 打磨项', () => {

  it('退役清理：wipeLegacyKnowledgeBase 幂等删除旧目录', () => {
    const userId = uid('legacy');
    const legacyDir = path.join(dataPath('knowledge-base'), userId);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'index.json'), '[]');
    expect(CollectionStore.wipeLegacyKnowledgeBase(userId)).toBe(true);
    expect(fs.existsSync(legacyDir)).toBe(false);
    expect(CollectionStore.wipeLegacyKnowledgeBase(userId)).toBe(false);
  });
});
