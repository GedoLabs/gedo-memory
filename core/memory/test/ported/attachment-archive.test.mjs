// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对话附件归档。
 *
 * 这组守的是三条**曾经不成立**的事实，所以每一条都值一个断言：
 *  ① 附件真的落进知识库的系统主题，且是纯档案（extract:false，不进提取漏斗）；
 *  ② 系统主题**不计入容量配额**——用配额惩罚用户发图是错的；
 *  ③ 「进了知识库的有自己的命，没进的跟着对话走」，以及注销要把
 *     `data/uploads/chat_<uid8>_*` 清干净（此前三条 wipe 路径一条都不覆盖它）。
 *
 * Run: npx vitest run test/ported/attachment-archive.test.mjs
 *
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import {
  archiveChatAttachments, isArchivedUpload, isArchiveEnabled,
  cascadeDeleteUploads, wipeUserUploads, CHAT_ATTACHMENTS_KEY,
} from '../../src/services/attachment-archive.service.mjs';
import * as SourceStore from '../../src/memory/source-store.mjs';
import { getSystemCollection, archiveUsage, createCollection } from '../../src/memory/collection-store.mjs';
import { wipeUserMemory } from '../../src/memory/memory-file.service.mjs';

const U = `att-arch-${Date.now()}`;
const OWNER = U.slice(0, 8);
let uploadsDir;

/** 造一个「已上传的附件」：文件名必须带属主前缀，否则解析器按设计拒绝它。 */
function makeUpload(name, bytes) {
  const file = `chat_${OWNER}_${name}`;
  fs.writeFileSync(path.join(uploadsDir, file), bytes);
  return { url: `/public/v1/uploads/${file}`, name, mime: 'text/plain', file };
}

/** 注入版路径解析：不依赖真实 UPLOADS_DIR（那是全局单例，测试不该污染它）。 */
function resolver(url, { userId } = {}) {
  const m = /\/public\/v1\/uploads\/([^/?#]+)$/.exec(String(url || ''));
  if (!m) return null;
  const file = path.basename(m[1]);
  const owner = /^chat_([^_]+)_/.exec(file);
  if (!owner || (userId && owner[1] !== String(userId).slice(0, 8))) return null;
  const fp = path.join(uploadsDir, file);
  return fs.existsSync(fp) ? fp : null;
}

const deps = () => ({ resolveUploadPath: resolver, enqueueJob: () => ({ id: 'job_test' }) });

beforeAll(() => {
  uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-uploads-'));
});
afterAll(() => {
  wipeUserMemory(U);
  fs.rmSync(uploadsDir, { recursive: true, force: true });
});

describe('对话附件 → 知识库', () => {
  it('落进系统主题，且是纯档案（extract:false）', async () => {
    const att = makeUpload('report.txt', 'blood lipids 4.2');
    const out = await archiveChatAttachments(U, {
      attachments: [att], conversationId: 'conv_1', messageId: 'msg_1', language: 'zh', deps: deps(),
    });
    expect(out.archived).toHaveLength(1);

    const col = getSystemCollection(U, CHAT_ATTACHMENTS_KEY);
    expect(col).not.toBeNull();
    expect(col.system).toBe(CHAT_ATTACHMENTS_KEY);

    const src = SourceStore.getSource(U, out.archived[0]);
    expect(src.collection_id).toBe(col.id);
    // 单行道：进档案不等于进记忆，要不要成为记忆由用户点「提取到记忆」
    expect(src.purposes.extract).toBe(false);
    expect(src.origin.channel).toBe('chat');
    expect(src.origin.conversation_id).toBe('conv_1');
    expect(src.origin.message_id).toBe('msg_1');
    expect(src.origin.content_hash).toMatch(/^[0-9a-f]{32}$/);
  });

  it('同一张图重复发不建第二条（内容指纹去重）', async () => {
    const again = makeUpload('report-copy.txt', 'blood lipids 4.2');
    const out = await archiveChatAttachments(U, { attachments: [again], deps: deps() });
    expect(out.archived).toHaveLength(0);
    expect(out.skipped).toBe(1);
  });

  it('单条豁免：标了 no_archive 的不入库', async () => {
    const att = makeUpload('private.txt', 'do not keep me');
    const out = await archiveChatAttachments(U, { attachments: [{ ...att, no_archive: true }], deps: deps() });
    expect(out.archived).toHaveLength(0);
    expect(isArchivedUpload(U, att.url, deps())).toBe(false);
  });

  it('别人的文件拿不到：属主前缀对不上就当没这个文件', async () => {
    const stolen = { url: '/public/v1/uploads/chat_someone_x.txt', name: 'x.txt' };
    const out = await archiveChatAttachments(U, { attachments: [stolen], deps: deps() });
    expect(out.archived).toHaveLength(0);
  });

  it('系统主题不计入容量配额（D6：用配额惩罚用户发图是错的）', () => {
    const before = archiveUsage(U);
    const normal = createCollection(U, { name: '我自己建的主题' });
    const after = archiveUsage(U);
    // 用户自己建的算一个；对话附件那个系统主题连同它的文件都不算
    expect(after.collections).toBe(before.collections + 1);
    expect(before.files).toBe(0);
    expect(normal.system).toBeUndefined();
  });

  it('设置开关缺省是开的', () => {
    expect(isArchiveEnabled(undefined)).toBe(true);
    expect(isArchiveEnabled({})).toBe(true);
    expect(isArchiveEnabled({ archive_chat_attachments: false })).toBe(false);
  });
});

describe('生命周期：进了知识库的有自己的命，没进的跟着对话走', () => {
  it('删对话：未入库的文件真删，已入库的留着', () => {
    const kept = makeUpload('kept.txt', 'archived one');
    const dropped = makeUpload('dropped.txt', 'never archived');
    const d = deps();
    // 只把第一个存进知识库
    return archiveChatAttachments(U, { attachments: [kept], deps: d }).then(() => {
      const messages = [{ metadata: { attachments: [kept, dropped] } }];
      const out = cascadeDeleteUploads(U, messages, d);
      expect(out.kept).toBe(1);
      expect(out.removed).toBe(1);
      expect(fs.existsSync(path.join(uploadsDir, kept.file))).toBe(true);
      expect(fs.existsSync(path.join(uploadsDir, dropped.file))).toBe(false);
    });
  });

  it('注销：data/uploads/chat_<uid8>_* 清零（此前三条 wipe 路径一条都不覆盖它）', () => {
    makeUpload('a.txt', 'a');
    makeUpload('b.txt', 'b');
    fs.writeFileSync(path.join(uploadsDir, 'chat_otheruser_c.txt'), 'c'); // 别人的，不能删
    const n = wipeUserUploads(U, { uploadsDir });
    expect(n).toBeGreaterThan(0);
    expect(fs.readdirSync(uploadsDir).filter((f) => f.startsWith(`chat_${OWNER}_`))).toHaveLength(0);
    expect(fs.existsSync(path.join(uploadsDir, 'chat_otheruser_c.txt'))).toBe(true);
  });
});
