// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 别家 AI 的官方导出（10-27）：DeepSeek / Grok / Perplexity / Copilot / Mistral Vibe（原 Le Chat）。
 *
 * 这五家此前全落到「把字符串拼起来」（JSON_FLATTENED）或只读了一部分：问答边界、时间全丢，
 * DeepSeek 的推理过程混进正文，Mistral 一百段只进来一段。样例按各解析器模块头写的形状造
 * （出处见模块头），只留解析用得到的字段。
 *
 * Run: npx vitest run test/ported/ai-chat-exports.test.mjs
 *
 */
import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { parseSourceInput, WARNINGS } from '../../src/services/source-parsers/index.mjs';

async function zipOf(files) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}

const fromJson = (json, extra = {}) =>
  parseSourceInput({ buffer: Buffer.from(JSON.stringify(json)), filename: 'export.json', ...extra });

describe('DeepSeek', () => {
  const conv = {
    id: 'c1',
    title: '搬家清单',
    inserted_at: '2026-10-01T09:00:00.000+08:00',
    updated_at: '2026-10-01T09:05:00.000+08:00',
    mapping: {
      root: { id: 'root', parent: null, children: ['1'], message: null },
      1: { id: '1', parent: 'root', children: ['2'], message: { inserted_at: '2026-10-01T09:00:00.000+08:00', fragments: [{ type: 'REQUEST', content: '我下个月搬去新加坡，帮我列清单' }] } },
      2: { id: '2', parent: '1', children: ['3a', '3b'], message: { inserted_at: '2026-10-01T09:00:05.000+08:00', fragments: [
        { type: 'THINK', content: '用户要搬家，我先想想……' },
        { type: 'SEARCH', results: [{ url: 'https://example.com', cite_index: 1 }] },
        { type: 'RESPONSE', content: '好的，先办准证[citation:1]，再找房。' },
      ] } },
      '3a': { id: '3a', parent: '2', children: [], message: { inserted_at: '2026-10-01T09:01:00.000+08:00', fragments: [{ type: 'REQUEST', content: '（旧的一版提问）' }] } },
      '3b': { id: '3b', parent: '2', children: [], message: { inserted_at: '2026-10-01T09:02:00.000+08:00', fragments: [{ type: 'REQUEST', content: '我带一只猫' }] } },
    },
  };

  it('沿主线读出问答：推理过程、搜索结果、引用角标都不进正文，编辑前的旧版不读', async () => {
    const r = await fromJson([conv]);
    expect(r.kind).toBe('conversations');
    expect(r.convs).toHaveLength(1);
    const c = r.convs[0];
    expect(c.title).toBe('搬家清单');
    expect(c.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', '我下个月搬去新加坡，帮我列清单'],
      ['assistant', '好的，先办准证，再找房。'],
      ['user', '我带一只猫'],
    ]);
    expect(c.text).not.toMatch(/我先想想|citation|旧的一版/);
    expect(c.updated_at).toBe(Date.parse('2026-10-01T09:05:00.000+08:00'));
  });

  it('整包上传（zip 里的 conversations.json）同样认得', async () => {
    const r = await parseSourceInput({ buffer: await zipOf({ 'conversations.json': JSON.stringify([conv]) }), filename: 'deepseek.zip' });
    expect(r.kind).toBe('conversations');
    expect(r.convs[0].messages).toHaveLength(3);
  });

  it('ChatGPT 导出照旧走 ChatGPT 的解析（两家都是 mapping 树）', async () => {
    const chatgpt = [{ title: 't', create_time: 1, mapping: { a: { message: { author: { role: 'user' }, content: { parts: ['问'] }, create_time: 1 } } } }];
    const r = await fromJson(chatgpt);
    expect(r.kind).toBe('conversations');
    expect(r.convs[0].messages).toEqual([{ role: 'user', text: '问', at: 1000, id: null }]);
  });
});

describe('Grok', () => {
  const backend = {
    conversations: [{
      conversation: { id: 'g1', title: 'Marathon plan', create_time: '2025-09-01T00:00:00Z', modify_time: '2025-09-01T00:00:00Z' },
      responses: [
        // 文件里的顺序不可信；同一毫秒时用户在前
        { response: { _id: 'r2', sender: 'ASSISTANT', model: 'grok-4', message: 'Start with 3 easy runs a week.<grok:render card_id="x"><argument name="id">1</argument></grok:render>', create_time: { $date: { $numberLong: '1756684800500' } } } },
        { response: { _id: 'r1', sender: 'human', model: 'grok-4', message: 'I want to run my first marathon in March', create_time: { $date: { $numberLong: '1756684800500' } } } },
        { response: { _id: 'r3', sender: 'assistant', message: '', create_time: { $date: { $numberLong: '1756684900000' } } } },
      ],
    }],
    projects: [{ name: 'p', instructions: 'some project instructions' }],
    tasks: [{ text: 'a scheduled task' }],
  };

  it('只看 sender 判作者；Mongo 形的时间；卡片标签去掉；空回答跳过', async () => {
    const r = await fromJson(backend);
    expect(r.kind).toBe('conversations');
    const c = r.convs[0];
    expect(c.title).toBe('Marathon plan');
    expect(c.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'I want to run my first marathon in March'],
      ['assistant', 'Start with 3 easy runs a week.'],
    ]);
    expect(c.messages[0].at).toBe(1756684800500);
    // modify_time 落后于最后一条消息：取较晚的
    expect(c.updated_at).toBe(1756684800500);
  });

  it('整包：只读 prod-grok-backend.json，账号与账单文件不碰，也不报「只挑了一个文件」', async () => {
    const buf = await zipOf({
      'ttl/30d/export_data/u1/prod-grok-backend.json': JSON.stringify(backend),
      'ttl/30d/export_data/u1/prod-mc-auth-mgmt-api.json': JSON.stringify({ email: 'me@example.com', phone: '+6500000000'.repeat(500) }),
      'ttl/30d/export_data/u1/prod-mc-billing.json': JSON.stringify({ card: 'xxxx' }),
    });
    const r = await parseSourceInput({ buffer: buf, filename: 'grok.zip' });
    expect(r.kind).toBe('conversations');
    expect(r.convs).toHaveLength(1);
    expect(r.warnings || []).not.toContain(WARNINGS.ZIP_PICKED_ONE);
    expect(JSON.stringify(r)).not.toMatch(/me@example\.com/);
  });

  it('projects / tasks 不会被当成「成品记忆」直接入库', async () => {
    const r = await fromJson(backend);
    expect(r.kind).not.toBe('memories');
  });
});

describe('Perplexity', () => {
  const exp = {
    conversations: [{
      context_uuid: 'p1',
      context_title: 'Best laptop for a nurse who travels\nunder 1kg',
      created_at: '2026-08-01T10:00:00Z',
      updated_at: '2026-08-01T10:00:00Z',
      mode: 'CONCISE',
      entries: [
        { entry_uuid: 'e2', query: 'And battery life?', answer: 'Around 15 hours [2].', created_at: '2026-08-01T10:03:00Z' },
        { entry_uuid: 'e1', query: 'Best laptop for a nurse who travels\nunder 1kg', answer: 'Consider the X1 [1][3]. See [docs](https://example.com) and [1](https://example.com/a).', created_at: '2026-08-01T10:00:00Z' },
      ],
    }],
  };

  it('一条 entry 拆成一问一答；角标去掉，链接不动；标题取第一行', async () => {
    const r = await fromJson(exp);
    expect(r.kind).toBe('conversations');
    const c = r.convs[0];
    expect(c.title).toBe('Best laptop for a nurse who travels');
    expect(c.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(c.messages[1].text).toBe('Consider the X1. See [docs](https://example.com) and [1](https://example.com/a).');
    expect(c.messages[3].text).toBe('Around 15 hours.');
    expect(c.updated_at).toBe(Date.parse('2026-08-01T10:03:00Z'));
  });

  it('整包：认得 conversations-<日期>_<时间>-<哈希>.json', async () => {
    const buf = await zipOf({
      'conversations-20261020_081500-3fa2c1.json': JSON.stringify(exp),
      'notes.txt': 'not part of the export',
    });
    const r = await parseSourceInput({ buffer: buf, filename: 'user_data_export.zip' });
    expect(r.kind).toBe('conversations');
    expect(r.warnings || []).not.toContain(WARNINGS.ZIP_PICKED_ONE);
  });
});

describe('Copilot（CSV）', () => {
  const csv = '﻿Conversation,Time,Author,Message\r\n'
    + '"Trip to Kyoto",2026-07-26T23:21:10,AI,"Book the ryokan early, it fills up in autumn."\r\n'
    + '"Trip to Kyoto",2026-07-26T23:21:10,Human,"Where should we stay, with two kids?"\r\n'
    + '"Trip to Kyoto",2026-07-26T23:20:56,AI,"**Short answer:** late November,\nwhen the leaves turn."\r\n'
    + '"Trip to Kyoto",2026-07-26T23:20:56,Human,"When is the best time to visit Kyoto?"\r\n'
    + '"Résumé, again",2026-07-20T08:00:00,Human,"Make my summary shorter"\r\n';

  it('按会话标题分组；行是新的在前，倒过来；多行、带逗号的正文不断开', async () => {
    const r = await parseSourceInput({ buffer: Buffer.from(csv), filename: 'CopilotActivityHistory.csv' });
    expect(r.kind).toBe('conversations');
    expect(r.convs.map((c) => c.title)).toEqual(['Trip to Kyoto', 'Résumé, again']);
    const kyoto = r.convs[0];
    expect(kyoto.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(kyoto.messages[0].text).toBe('When is the best time to visit Kyoto?');
    expect(kyoto.messages[1].text).toBe('**Short answer:** late November,\nwhen the leaves turn.');
    expect(kyoto.messages[0].at).toBe(Date.parse('2026-07-26T23:20:56Z'));
  });

  it('粘贴进来也认得', async () => {
    const r = await parseSourceInput({ text: csv, type: 'text' });
    expect(r.kind).toBe('conversations');
  });

  it('别的 CSV 不受影响', async () => {
    const r = await parseSourceInput({ text: 'Name,Email\nA,a@example.com', type: 'text' });
    expect(r.kind).toBe('doc');
  });
});

describe('Mistral Vibe（原 Le Chat）', () => {
  const chat = (id, ask) => [
    { id: `${id}-u`, version: 0, chatId: id, role: 'user', createdAt: '2026-06-01T08:00:00Z', content: ask, contentChunks: null },
    { id: `${id}-a`, version: 0, chatId: id, role: 'assistant', createdAt: '2026-06-01T08:00:02Z', content: 'old answer', contentChunks: [{ type: 'text', text: 'old answer' }] },
    // 同一条回答编辑过：留版本大的
    { id: `${id}-a`, version: 1, chatId: id, role: 'assistant', createdAt: '2026-06-01T08:00:03Z', content: 'Sure, here is a plan.', contentChunks: [{ type: 'text', text: 'Sure, here is a plan.' }] },
  ];

  it('整包：每个 chat-<id>.json 都读，不是只读最大的那个', async () => {
    const buf = await zipOf({
      'chat-aaa.json': JSON.stringify(chat('aaa', 'Plan my week\nwith gym on Tuesday')),
      'chat-bbb.json': JSON.stringify(chat('bbb', 'Help me write a toast for my sister')),
      'uploads/chat-aaa/photo.png': 'x',
    });
    const r = await parseSourceInput({ buffer: buf, filename: 'chat-export-1761500000000.zip' });
    expect(r.kind).toBe('conversations');
    expect(r.convs).toHaveLength(2);
    expect(r.convs[0].title).toBe('Plan my week');
    expect(r.convs[0].messages.map((m) => m.text)).toEqual(['Plan my week\nwith gym on Tuesday', 'Sure, here is a plan.']);
    expect(r.warnings || []).not.toContain(WARNINGS.ZIP_PICKED_ONE);
  });

  it('单个 chat-<id>.json 直接传也认得，有标题', async () => {
    const r = await fromJson(chat('ccc', 'What should I cook tonight'));
    expect(r.kind).toBe('conversations');
    expect(r.convs[0].title).toBe('What should I cook tonight');
  });

  it('包里的 chat-*.json 不是 Mistral 的形状：不认领，照旧往下走', async () => {
    const buf = await zipOf({ 'chat-notes.json': JSON.stringify({ a: 'some unrelated settings value' }) });
    const r = await parseSourceInput({ buffer: buf, filename: 'misc.zip' });
    expect(r.kind).toBe('doc');
  });
});
