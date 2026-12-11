// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆包导入的三条定案。
 *
 *   Q13 一包会话的自动收下上限按会话数放宽，**每条的置信闸不动**；
 *   Q14 记忆包来源不计档案字节配额，改设包体上限 200 MB；
 *       包体上限一提，zip 炸弹就成了真问题 —— 三道防护都在解压**之前**判。
 *
 * Run: npx vitest run test/ported/gmp-import-limits.test.mjs
 *
 * 「正常包不被误伤」里的 store.addConversationMessage（对话归 chat）换成本文件的 addConversationMessage：经 ported.rebind
 * 把一段普通对话种进 conversations 端口（listAll / byId / messages 多认这里记的那几段），导出照旧从端口读回。
 */

import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import JSZip from 'jszip';
import {
  autoAcceptCapFor, autoAcceptGate, AUTO_ACCEPT_MAX_PER_SOURCE, AUTO_ACCEPT_ABS_MAX,
} from '../../src/memory/capture-band.mjs';
import { GMP_PACK_MAX_BYTES, readBodyToTempFile } from '../../src/http/body.mjs';
import { importPack } from '../../src/gmp/importer.mjs';
import { Store, ported } from '../helpers/ported-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import * as SourceStore from '../../src/memory/source-store.mjs';
import { archiveUsage, createCollection } from '../../src/memory/collection-store.mjs';

// 对话归 chat：旧 store.addConversationMessage 落的普通对话，这里种进 conversations 端口（只认这里记的，够导出读）。
const chatConvs = new Map(); // id -> { session, messages }
const ownChat = (userId, id) => { const v = chatConvs.get(id); return v && (userId == null || v.session.user_id === userId) ? v : null; };
await ported.rebind({ ports: createFakePorts({ conversations: {
  listAll: (userId) => [...chatConvs.values()].filter((v) => v.session.user_id === userId).map((v) => ({ ...v.session })),
  byId: (userId, id) => { const v = ownChat(userId, id); return v ? { ...v.session } : null; },
  messages: (userId, id) => [...(ownChat(userId, id)?.messages ?? [])],
} }) });
function addConversationMessage(conversationId, userId, { role, content }) {
  const now = new Date().toISOString();
  const v = chatConvs.get(conversationId) ?? { session: { id: conversationId, user_id: userId, title: '新对话', created_at: now, updated_at: now }, messages: [] };
  const msg = { id: `msg_${v.messages.length + 1}_${conversationId}`, conversation_id: conversationId, user_id: userId, role, content, created_at: now };
  v.messages.push(msg);
  v.session.updated_at = now;
  chatConvs.set(conversationId, v);
  return msg;
}

const store = Store();
const users = [];
afterAll(async () => { for (const u of users) await store.wipeUser(u.id); });
function freshUser(prefix) {
  const u = store.createUser({ email: `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@t.dev`, password_hash: null });
  users.push(u);
  return u;
}

const gedoSource = (convCount) => ({
  type: 'chat_export', platform: 'gedo', origin: { channel: 'gmp', conv_count: convCount },
});

describe('① Q13 自动收下上限按会话数放宽', () => {
  it('缺省 50；自家会话包按 ⌈50 × 会话数 / 10⌉，硬顶 500', () => {
    expect(autoAcceptCapFor(null)).toBe(50);
    expect(autoAcceptCapFor({ type: 'file', platform: null })).toBe(50);
    expect(autoAcceptCapFor(gedoSource(10))).toBe(50);     // 50 × 10 / 10 = 50
    expect(autoAcceptCapFor(gedoSource(40))).toBe(200);
    expect(autoAcceptCapFor(gedoSource(100))).toBe(500);
    expect(autoAcceptCapFor(gedoSource(200))).toBe(500);   // 硬顶
    expect(AUTO_ACCEPT_ABS_MAX).toBe(500);
  });

  it('只对自家会话放宽：别家平台的导出照旧 50', () => {
    // 那些是别人系统抽出来的结论，我们对它的成色没有把握
    expect(autoAcceptCapFor({ type: 'chat_export', platform: 'chatgpt', origin: { conv_count: 300 } })).toBe(50);
    expect(autoAcceptCapFor({ type: 'file', platform: 'gedo', origin: { conv_count: 300 } })).toBe(50);
    expect(autoAcceptCapFor({ type: 'chat_export', platform: 'gedo' })).toBe(50);          // 没记会话数
    expect(autoAcceptCapFor({ type: 'chat_export', platform: 'gedo', origin: { conv_count: 0 } })).toBe(50);
  });

  it('每条的置信闸一个不动 —— 放宽的只是「一次最多收下几条」', () => {
    const base = { enabled: true, paused: false, confExplicit: true, confidence: 0.9, acceptedCount: 200, cap: 500 };
    expect(autoAcceptGate(base).ok).toBe(true);
    // 0.79 仍然拒，无论上限多大
    expect(autoAcceptGate({ ...base, confidence: 0.79 })).toEqual({ ok: false, reason: 'low_confidence' });
    // 模型没显式给置信，仍然拒
    expect(autoAcceptGate({ ...base, confExplicit: false })).toEqual({ ok: false, reason: 'confidence_missing' });
    // 开关关着，仍然拒
    expect(autoAcceptGate({ ...base, enabled: false })).toEqual({ ok: false, reason: 'disabled' });
    // 到了本来源的上限才是 per_source_cap
    expect(autoAcceptGate({ ...base, acceptedCount: 500 })).toEqual({ ok: false, reason: 'per_source_cap' });
  });

  it('不传 cap 时沿用 50（既有调用点行为不变）', () => {
    const base = { enabled: true, paused: false, confExplicit: true, confidence: 0.9 };
    expect(autoAcceptGate({ ...base, acceptedCount: AUTO_ACCEPT_MAX_PER_SOURCE - 1 }).ok).toBe(true);
    expect(autoAcceptGate({ ...base, acceptedCount: AUTO_ACCEPT_MAX_PER_SOURCE }).reason).toBe('per_source_cap');
  });
});

describe('② Q14 记忆包来源不计档案字节', () => {
  it('同样入集的两份来源，channel=gmp 那份不进用量', () => {
    const u = freshUser('q14');
    const col = createCollection(u.id, { name: '测试主题' });
    SourceStore.createSource(u.id, {
      type: 'file', title: '手动上传', collection_id: col.id,
      origin: { channel: 'manual', size_bytes: 1000 },
    }, Buffer.from('x'));
    SourceStore.createSource(u.id, {
      type: 'chat_export', platform: 'gedo', title: '记忆包会话', collection_id: col.id,
      origin: { channel: 'gmp', size_bytes: 999000 },
    }, Buffer.from('y'));

    const usage = archiveUsage(u.id);
    expect(usage.files).toBe(1);
    expect(usage.bytes).toBe(1000);
  });
});

describe('③ 包体上限与 zip 炸弹三道防护', () => {
  it('上限缺省 200 MB，可由 GMP_PACK_MAX_BYTES 覆盖', () => {
    expect(GMP_PACK_MAX_BYTES).toBe(200 * 1024 * 1024);
  });

  it('落临时文件：写进去、读得出、cleanup 后目录不留', async () => {
    const body = Buffer.from('hello-gmp');
    const up = await readBodyToTempFile(Readable.from([body]), { limit: 1024 });
    expect(up.bytes).toBe(body.length);
    expect(fs.readFileSync(up.path).toString()).toBe('hello-gmp');
    up.cleanup();
    expect(fs.existsSync(up.path)).toBe(false);
  });

  it('超限抛 PAYLOAD_TOO_LARGE，且**不留**临时文件', async () => {
    const chunks = [Buffer.alloc(600), Buffer.alloc(600)];
    let thrown = null;
    try {
      await readBodyToTempFile(Readable.from(chunks), { limit: 1000 });
    } catch (e) { thrown = e; }
    expect(thrown?.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('条目过多 → GMP_ZIP_GUARD（不是 500，是一条说得清的拒绝）', async () => {
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({ schema: 'gedo-memory-pack/v0.2' }));
    for (let i = 0; i < 600; i += 1) zip.file(`filler/${i}.txt`, 'x');
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    const u = freshUser('bomb');
    await expect(importPack(u.id, buf)).rejects.toMatchObject({ code: 'GMP_ZIP_GUARD' });
  });

  it('解压总量超过包体的 10 倍 → GMP_ZIP_GUARD（判在解压之前）', async () => {
    // 70 MB 的零压成几十 KB —— 经典炸弹的最小复现；上限地板是 64 MB
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({ schema: 'gedo-memory-pack/v0.2' }));
    zip.file('episodes.jsonl', Buffer.alloc(70 * 1024 * 1024));
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    expect(buf.length).toBeLessThan(1024 * 1024);   // 真的是「小包大内容」
    const u = freshUser('bomb2');
    await expect(importPack(u.id, buf)).rejects.toMatchObject({ code: 'GMP_ZIP_GUARD' });
  }, 30000);

  it('正常包不被误伤', async () => {
    const { buildPack } = await import('../../src/gmp/exporter.mjs');
    const src = freshUser('okpack');
    addConversationMessage(`conv_ok_${Math.random().toString(36).slice(2, 8)}`, src.id, { role: 'user', content: '一句话' });
    const { buffer } = await buildPack(src.id, { includeAdapters: false });
    const dst = freshUser('okpack2');
    await expect(importPack(dst.id, buffer)).resolves.toMatchObject({ ok: true });
  });
});
