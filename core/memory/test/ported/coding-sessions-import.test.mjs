// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 编程会话导入 B 期（AI_CODING_SESSIONS_IMPORT_SPEC_2026-10 §3 / §4 / §7）——服务端这一关与管线待遇。
 *
 *   ① 上传那一关（prepareCodingUpload）：只认浏览器洗过的形状；原样的会话文件、多出来的字段一律拒；
 *      凭据再洗一遍；导过的会话 id 跳过（幂等）；没有你说的话的会话不收；
 *   ② 管线：用编程那一版提示词；不进 Twin 语料；不自动收下（开关开着、置信再高也一样）；
 *   ③ 只出记忆候选，原文不进替你翻原文的路：档案检索跳过它（哪怕它带着 collection_id）。
 * ②③ 都带对照：同样的对话以 Claude.ai 导出进来，仍是老样子。
 *
 * 真管线（runSourceIngest），假的只有模型与 Twin 语料收割。
 *
 * Run: npx vitest run test/ported/coding-sessions-import.test.mjs
 *
 * （建账号与自动收下开关落在假端口种子上）；档位表归 account——旧测试的账号落在 cloud 版 free 档（旧 lib/entitlements.mjs:173–174
 * 提取闸每小时 200 块、每月 3000 块），本文件经 ported.rebind 把这两格种进 quota.entitlementsForTier（假端口缺省给 null，
 * 引擎 ingest-budget 拿它做减法算成 0，整份来源判成 monthly_cap）。没有丢的块。
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

const llmCalls = [];
const replies = [];
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    runTask: async (taskId, messages) => {
      llmCalls.push({ taskId, messages });
      const next = replies.length ? replies.shift() : [];
      return { json: next, content: JSON.stringify(next) };
    },
  }),
}));
const harvested = [];
vi.mock('../../src/persona/twin.mjs', async (orig) => ({
  ...(await orig()),
  harvestImportedUserTurns: (userId, text) => { harvested.push({ userId, text }); return 0; },
}));

const { Store, ported } = await import('../helpers/ported-host.mjs');
const { createFakePorts } = await import('../../host/fake-ports.mjs');
// 旧树 free 档的提取闸（旧 lib/entitlements.mjs:173–174）；其余格沿用假端口缺省。
const FREE_EXTRACT = { extractChunksHourly: 200, extractChunksMonthly: 3000 };
const defaultEntitlements = createFakePorts().quota.entitlementsForTier;
await ported.rebind({ ports: createFakePorts({ quota: { entitlementsForTier: (tier) => ({ ...defaultEntitlements(tier), ...FREE_EXTRACT }) } }) });
const SourceStore = await import('../../src/memory/source-store.mjs');
const { runSourceIngest } = await import('../../src/services/source-pipeline.service.mjs');
const { wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');
const { archiveSearch } = await import('../../src/memory/archive-search.mjs');
const Upload = await import('../../src/services/coding-sessions-upload.service.mjs');

const store = Store();
const users = [];
function makeUser({ autoAccept = false } = {}) {
  const u = store.createUser({ email: `coding-${randomUUID().slice(0, 8)}@example.com`, email_verified: true });
  users.push(u.id);
  if (autoAccept) store.updateSettings(u.id, { memory_settings: { auto_accept_imports: true } });
  return u;
}
afterAll(async () => {
  for (const id of users) {
    try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ }
  }
});
beforeEach(() => { llmCalls.length = 0; replies.length = 0; harvested.length = 0; });

/** 浏览器洗过以后传上来的那一行（web/lib/import/codingSessions.ts 的 toUploadNdjson 形状）。 */
const row = (id, messages, extra = {}) => ({
  id, kind: 'chat', title: 'shop-api · Payments refactor',
  created_at: '2026-10-20T08:00:00.000Z', updated_at: '2026-10-20T09:00:00.000Z',
  messages, ...extra,
});
const TALK = [
  { role: 'user', content: 'From now on every new project uses pnpm, not npm.', ts: '2026-10-20T08:00:00.000Z' },
  { role: 'assistant', content: 'Got it. Shall I switch CI to pnpm too?', ts: '2026-10-20T08:01:00.000Z' },
  { role: 'user', content: 'Yes.', ts: '2026-10-20T08:02:00.000Z' },
];
const ndjson = (rows) => Buffer.from(`${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

describe('① 上传那一关', () => {
  it('洗过的形状照收：凭据再洗一遍，形状原样，记下会话 id', () => {
    const r = Upload.prepareCodingUpload(ndjson([
      row('s1', [{ role: 'user', content: 'my key is sk-abcdefghijklmnopqrstuvwx1234', ts: null }, ...TALK]),
    ]));
    expect(r.kept).toBe(1);
    expect(r.sessionIds).toEqual(['s1']);
    expect(r.scrubbed).toBe(1);
    const out = JSON.parse(r.buffer.toString('utf8').trim());
    expect(out.messages[0].content).toBe('my key is [REDACTED]');
    expect(Object.keys(out).sort()).toEqual(['created_at', 'id', 'kind', 'messages', 'title', 'updated_at']);
  });

  it('原样的会话文件（Claude Code / Codex 的记录）一律拒：服务端从不收原件', () => {
    const claudeRaw = Buffer.from([
      JSON.stringify({ type: 'user', sessionId: 'x', uuid: 'u1', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'x', uuid: 'u2', message: { role: 'assistant', content: [{ type: 'tool_use' }] } }),
    ].join('\n'));
    const codexRaw = Buffer.from([
      JSON.stringify({ timestamp: 't', type: 'session_meta', payload: { id: 'c' } }),
      JSON.stringify({ timestamp: 't', type: 'response_item', payload: { type: 'function_call_output', output: 'x' } }),
    ].join('\n'));
    for (const raw of [claudeRaw, codexRaw]) {
      expect(() => Upload.prepareCodingUpload(raw)).toThrow(expect.objectContaining({ code: 'coding_raw_not_allowed' }));
    }
    expect(Upload.sniffRawCodingSession(claudeRaw.toString())).toBe('claude_code');
    expect(Upload.sniffRawCodingSession(codexRaw.toString())).toBe('codex');
    expect(Upload.sniffRawCodingSession(ndjson([row('s1', TALK)]).toString())).toBeNull();
  });

  it('多出来的字段（工具记录、本机路径）拒；一次超过 100 段拒', () => {
    expect(() => Upload.prepareCodingUpload(ndjson([row('s1', TALK, { cwd: '/Users/a/x' })])))
      .toThrow(expect.objectContaining({ code: 'coding_bad_format' }));
    expect(() => Upload.prepareCodingUpload(ndjson([row('s1', [{ ...TALK[0], tool_use_id: 't1' }])])))
      .toThrow(expect.objectContaining({ code: 'coding_bad_format' }));
    const many = Array.from({ length: Upload.MAX_SESSIONS_PER_UPLOAD + 1 }, (_, i) => row(`s${i}`, TALK));
    expect(() => Upload.prepareCodingUpload(ndjson(many))).toThrow(expect.objectContaining({ code: 'coding_too_many_sessions' }));
  });

  it('导过的会话跳过；全都导过就说清楚；只有 AI 在说话的会话不收', () => {
    const r = Upload.prepareCodingUpload(ndjson([row('old', TALK), row('new', TALK), row('new', TALK)]), { already: new Set(['old']) });
    expect(r.sessionIds).toEqual(['new']);
    expect(r.skippedDuplicates).toBe(2);
    expect(() => Upload.prepareCodingUpload(ndjson([row('old', TALK)]), { already: new Set(['old']) }))
      .toThrow(expect.objectContaining({ code: 'coding_all_already_imported' }));
    expect(() => Upload.prepareCodingUpload(ndjson([row('ai-only', [TALK[1]])])))
      .toThrow(expect.objectContaining({ code: 'coding_nothing_to_import' }));
  });

  it('importedSessionIds 只数编程会话来源', () => {
    const u = makeUser();
    SourceStore.createSource(u.id, { type: 'chat_export', platform: 'codex', origin: { session_ids: ['a', 'b'] } }, ndjson([row('a', TALK)]));
    SourceStore.createSource(u.id, { type: 'chat_export', platform: 'claude', origin: { session_ids: ['c'] } }, ndjson([row('c', TALK)]));
    expect([...Upload.importedSessionIds(u.id)].sort()).toEqual(['a', 'b']);
  });
});

/** 一份编程会话来源（路由那一关之后落盘的就是这个形状）。 */
function codingSource(userId, extra = {}) {
  const prep = Upload.prepareCodingUpload(ndjson([row(`s-${randomUUID()}`, TALK)]));
  return SourceStore.createSource(userId, {
    type: 'chat_export', platform: 'claude_code', title: 'Claude Code',
    origin: { channel: 'manual', conv_count: prep.kept, session_ids: prep.sessionIds },
    purposes: { extract: true },
    ...extra,
  }, prep.buffer);
}
/** 对照：同样的对话以 Claude.ai 导出（gedo 形状）进来。 */
function claudeChatSource(userId, extra = {}) {
  return SourceStore.createSource(userId, {
    type: 'chat_export', platform: 'claude', title: 'Claude export',
    origin: { channel: 'manual' }, purposes: { extract: true }, ...extra,
  }, ndjson([row(`c-${randomUUID()}`, TALK)]));
}
const ingest = (userId, src) => runSourceIngest({ id: `job-${src.id}`, user_id: userId, source_id: src.id }, { isCanceled: () => false });
const HIGH = (content) => ({ kind: 'memory', type: 'personal_trait', content, confidence: 0.95 });

describe('② 管线待遇', () => {
  it('编程会话用编程那一版提示；对照（Claude.ai 导出）仍是普通对话那一版', async () => {
    const u = makeUser();
    await ingest(u.id, codingSource(u.id));
    const coding = llmCalls.find((c) => c.taskId === 'memory.import');
    expect(coding.messages[0].content).toContain('AI 编程助手');
    expect(coding.messages[0].content).toContain('AI 说的话不是关于用户的事实');
    llmCalls.length = 0;
    await ingest(u.id, claudeChatSource(u.id));
    const plain = llmCalls.find((c) => c.taskId === 'memory.import');
    expect(plain.messages[0].content).not.toContain('AI 编程助手');
    expect(plain.messages[0].content).toContain('忽略用户没接的 AI 建议');
  });

  it('不进 Twin 语料（导入语料不进任何训练）；对照照常收割', async () => {
    const u = makeUser();
    await ingest(u.id, codingSource(u.id));
    expect(harvested).toEqual([]);
    await ingest(u.id, claudeChatSource(u.id));
    expect(harvested.length).toBeGreaterThan(0);
  });

  it('不自动收下：开关开着、置信 0.95 也留在待确认；对照会自动收下', async () => {
    const u = makeUser({ autoAccept: true });
    replies.push([HIGH('新项目一律用 pnpm')]);
    const src = codingSource(u.id);
    await ingest(u.id, src);
    const caps = store.listCaptures(u.id, { sourceId: src.id, limit: 20 });
    expect(caps).toHaveLength(1);
    expect(caps[0].status).toBe('pending');

    replies.push([HIGH('喝咖啡不加糖')]);
    const ctl = claudeChatSource(u.id);
    await ingest(u.id, ctl);
    const ctlCaps = store.listCaptures(u.id, { sourceId: ctl.id, limit: 20 });
    expect(ctlCaps.map((c) => c.status)).toContain('saved');
  });
});

describe('③ 原文不进替你翻原文的路', () => {
  it('档案检索跳过编程会话，哪怕它带着 collection_id；同一资料集里的对照照常命中', async () => {
    const u = makeUser();
    const col = `col_${randomUUID().slice(0, 8)}`;
    const coding = codingSource(u.id, { collection_id: col });
    const ctl = claudeChatSource(u.id, { collection_id: col });
    await ingest(u.id, coding);
    await ingest(u.id, ctl);
    expect(SourceStore.isCodingSessionSource(SourceStore.getSource(u.id, coding.id))).toBe(true);
    const hits = await archiveSearch(u.id, { q: 'pnpm', collectionId: col });
    expect(hits.map((h) => h.source_id)).toEqual([ctl.id]);
  });
});
