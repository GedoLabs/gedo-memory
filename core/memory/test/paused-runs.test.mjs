// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 暂停了记忆的人，自己到点跑的那几趟不把他的记忆交给模型：在新的引擎、新门面上走一遍。用例只有一份：./paused-runs-cases.mjs。
 */
import { afterAll, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

// 这份不测向量：钉成没配置，别去连本机的 Ollama
process.env.EMBEDDING_PROVIDER = 'openai-compatible';
delete process.env.EMBEDDING_API_KEY;
process.env.ENABLE_LLM = 'true';
process.env.DIMENSION_MIN_CONFIDENCE = '0.01';   // 一个人只有几条记忆，八维也评
process.env.VECTOR_JANITOR_BUDGET = '0';   // 不测向量

const model = vi.hoisted(() => ({ calls: [], during: () => {} }));
vi.mock('../src/llm/router.mjs', () => {
  const answer = async (taskId, messages) => {
    const call = { taskId, text: messages.map((m) => m.content).join('\n') };
    model.calls.push(call);
    await model.during(call);
    return { json: { summary: '写好了' }, content: '{"summary":"写好了"}' };
  };
  // 画像那段话、成长轨迹走 chat，没有任务名：按提示词认不出来的一律叫 identity，别的都走 runTask
  return { getLLMRouter: () => ({ isAvailable: () => true, runTask: answer, chat: (messages) => answer('identity', messages) }) };
});

const { Store, ported } = await import('./helpers/ported-host.mjs');
const { createFakePorts } = await import('../host/fake-ports.mjs');
const pats = new Map(); const reviewed = [];
const ports = createFakePorts({
  principal: { listPats: (userId) => pats.get(userId) ?? [] },
  // 会话复盘归待办模块：这里只看夜里那趟叫没叫它
  plugins: { ingestHooks: [{ name: 'review', budget: () => 7, nightly: async (userId) => { reviewed.push(userId); return { segments: 1, windows: 0, candidates: 0, saved: 0 }; } }] },
});
// 选人那一步归账号模块：真的那份滤掉拒绝过把数据交给 AI 的，这里照做
const everyone = ports.users.listForJob;
ports.users.listForJob = (job, opts) => everyone(job, opts).filter((u) => !ports.consent.aiSharingDeclined(u.id));
await ported.rebind({ ports });
const { pausedRunsCases } = await import('./paused-runs-cases.mjs');
const Mem = await import('../src/memory/memory-file.service.mjs');
const Jobs = await import('../src/memory/engines/scheduled-jobs.mjs');

const store = Store();
const users = [];
afterAll(() => { for (const id of users) Mem.wipeUserMemory(id); });
function user() {
  const u = store.createUser({ email: `paused-${randomUUID().slice(0, 8)}@example.com` });
  store.updateSettings(u.id, { language: 'zh' });
  users.push(u.id);
  return u.id;
}

pausedRunsCases({
  store, Mem, Jobs, model, user,
  Summary: await import('../src/memory/entity-summary.service.mjs'),
  ShareTags: await import('../src/memory/share-tags.mjs'),
  Reasons: await import('../src/memory/reason-sweep.mjs'),
  Annotate: await import('../src/memory/annotation-backfill.mjs'),
  Rollups: await import('../src/memory/rollups.mjs'),
  GuessStore: await import('../src/memory/guess-store.mjs'),
  Inbox: await import('../src/memory/inbox.service.mjs'),
  connectAi: (userId) => pats.set(userId, [{ id: `pat_${userId}`, user_id: userId, revoked_at: null }]),
  returning: (userId) => ported.ports.users.setNeedsCatchup(userId, true),
  isReturning: (userId) => ported.ports.users.listNeedsCatchup().some((u) => u.id === userId),
});

it('会话复盘那一趟：停着的人不叫，别人照叫，恢复以后照叫', async () => {
  const open = user(); const off = user();
  store.updateSettings(off, { privacy_settings: { pause_memory: true } });
  reviewed.length = 0;
  await Jobs.runNightlyForAll();
  expect([reviewed.includes(open), reviewed.includes(off)]).toEqual([true, false]);
  store.updateSettings(off, { privacy_settings: { pause_memory: false } });
  await Jobs.runNightlyForAll();
  expect(reviewed).toContain(off);
});
