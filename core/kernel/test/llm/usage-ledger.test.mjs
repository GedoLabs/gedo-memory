// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 路由出口的用量账（llm/ledger.mjs + router 的各出站口，运营台统计计划第 4 步）：
 *   · 每一次 provider 调用落一条，归属按 调用方给的 → withUsageAttribution → 请求用户 → 平台；
 *   · provider 没回用量就按字数估（中日韩字 1、其余 4 字符 1），estimated = true；
 *   · ledger: 'caller' 的调用不交 sink，但拿到了却没交出去的那一次（schema 不过、重问前）与 viaText 的流式聚合照记；
 *   · 记账的两个键（ledger / attribution）不交给 provider；sink 抛错 / 拒绝绝不连累调用方。
 * 不出网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { LLMRouter } from '../../llm/router.mjs';
import { setOutboundGuard } from '../../llm/outbound-guard.mjs';
import { registerLlmTasks, _unregisterTasks } from '../../llm/tasks.mjs';
import { runAsUser } from '../../identity/request-user.mjs';
import {
  registerUsageLedger, usageLedgerRegisteredBy, withUsageAttribution, resolveAttribution, estimateTokensFromText,
  buildEntry, entryHasUsage, emitUsage, LEDGER_CALLER, meterUsage, meterEmbedding, EMBED_FEATURE,
} from '../../llm/ledger.mjs';

setOutboundGuard(() => {});

const quietLog = () => { const { log, error, warn } = console; console.log = () => {}; console.error = () => {}; console.warn = () => {}; return () => { console.log = log; console.error = error; console.warn = warn; }; };

/** replies：每次 chat 依次回一个（字符串＝content；对象原样）。 */
function fakeProvider(name, replies = [name], { usage = null, model = `${name}-model` } = {}) {
  const calls = [];
  let i = 0;
  const next = () => replies[Math.min(i++, replies.length - 1)];
  return {
    calls,
    describe: () => ({ provider: name, model }),
    supportsVision: () => true,
    async chat(messages, options) {
      calls.push({ messages, options });
      const r = next();
      // 非流式回的是 provider 原形（Anthropic 形状），router 自己归一；流式的用量块是归一过的
      const raw = usage && { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, cache_read_input_tokens: usage.cacheReadTokens, cache_creation_input_tokens: usage.cacheWriteTokens };
      return typeof r === 'string' ? { content: r, ...(raw ? { usage: raw } : {}) } : r;
    },
    async *chatStream(messages, options) {
      calls.push({ messages, options });
      const r = next();
      yield { type: 'text', text: typeof r === 'string' ? r : r.content };
      if (usage) yield { type: 'usage', usage, model, provider: name, normalized: true };
      yield { type: 'done' };
    },
  };
}

function routerWith(providers, primaryChat = 'anthropic') {
  const restore = quietLog();
  try { const r = new LLMRouter({}); r.providers = providers; r.primaryChat = primaryChat; return r; } finally { restore(); }
}

function capture() {
  const rows = [];
  registerUsageLedger((e) => { rows.push(e); }, { by: 'test' });
  return rows;
}

test.afterEach(() => registerUsageLedger(null));

test('按字数估：中日韩字一个算 1，其余 4 个字符算 1；空串 0', () => {
  assert.equal(estimateTokensFromText(''), 0);
  assert.equal(estimateTokensFromText('abcd'), 1);
  assert.equal(estimateTokensFromText('abcde'), 2);
  assert.equal(estimateTokensFromText('你好'), 2);
  assert.equal(estimateTokensFromText('你好 ab'), 3);
  const e = buildEntry({ attribution: null, route: 'cheap', provider: 'x', inText: 'abcdefgh', outText: () => '好' });
  assert.equal(e.input_tokens, 2);
  assert.equal(e.output_tokens, 1);
  assert.equal(e.estimated, true);
  assert.equal(e.feature, 'llm.chat');
  assert.equal(entryHasUsage(buildEntry({ route: 'x', provider: 'x' })), false, '估出来也是 0 的不记');
});

test('归属：调用方给的 → withUsageAttribution → 请求用户 → null（平台）；userId: null 是明说记平台', async () => {
  assert.deepEqual(resolveAttribution(null, null), { userId: null, feature: 'llm.chat' });
  assert.deepEqual(resolveAttribution(null, 'memory.extract'), { userId: null, feature: 'memory.extract' });
  await runAsUser('u-req', async () => {
    assert.equal(resolveAttribution(null, 't').userId, 'u-req');
    await withUsageAttribution({ userId: 'u-scope', feature: 'nightly' }, async () => {
      assert.deepEqual(resolveAttribution(null, 't'), { userId: 'u-scope', feature: 'nightly' });
      assert.deepEqual(resolveAttribution({ userId: 'u-x', feature: 'chat.turn' }, 't'), { userId: 'u-x', feature: 'chat.turn' });
      await withUsageAttribution({ userId: null }, async () => {
        assert.equal(resolveAttribution(null, 't').userId, null, '内层明说平台，不再往请求用户找');
        assert.equal(resolveAttribution(null, 't').feature, 'nightly', '没给的键沿用外层');
      });
    });
  });
});

test('runTask：一次调用一条，带人、任务名、车道、模型、四种 token；记账的键不交给 provider', async () => {
  const rows = capture();
  registerLlmTasks('t_ledger1', { 'ledgertest.plain': { kind: 'render', route: ['cheap'] } });
  try {
    const cheap = fakeProvider('cheap', ['ok'], { usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 100, cacheWriteTokens: 5 } });
    const r = routerWith({ cheap });
    await runAsUser('u1', () => r.runTask('ledgertest.plain', [{ role: 'user', content: 'hi' }], { attribution: { feature: 'chat.turn' }, options: { lane: 'economy' } }));
    assert.equal(rows.length, 1);
    const e = rows[0];
    assert.equal(e.user_id, 'u1');
    assert.equal(e.feature, 'chat.turn');
    assert.equal(e.task, 'ledgertest.plain');
    assert.equal(e.route, 'cheap');
    assert.equal(e.provider, 'cheap');
    assert.equal(e.model, 'cheap-model');
    assert.equal(e.lane, 'economy');
    assert.deepEqual([e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_write_tokens], [10, 3, 100, 5]);
    assert.equal(e.estimated, false);
    assert.equal(e.max_prompt_tokens, 115);
    assert.equal(usageLedgerRegisteredBy(), 'test');
    const seen = cheap.calls[0].options;
    assert.ok(!('attribution' in seen) && !('ledger' in seen), 'provider 不认识记账的两个键');
  } finally { _unregisterTasks('t_ledger1'); }
});

test('没回用量按字数估；没有人就记平台（null）', async () => {
  const rows = capture();
  const r = routerWith({ anthropic: fakeProvider('anthropic', ['abcdefgh']) });
  await r.chat([{ role: 'user', content: '你好' }], {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, null);
  assert.equal(rows[0].estimated, true);
  assert.equal(rows[0].input_tokens, 2);
  assert.equal(rows[0].output_tokens, 2);
});

test('ledger: caller——成功那次不交 sink；schema 不过的那次（钱已花、调用方拿不到）照记', async () => {
  const rows = capture();
  registerLlmTasks('t_ledger2', {
    'ledgertest.json': { kind: 'perceive', route: ['cheap'], outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } },
  });
  try {
    const cheap = fakeProvider('cheap', ['not json at all', '{"ok":true}'], { usage: { inputTokens: 7, outputTokens: 2 } });
    const r = routerWith({ cheap });
    const res = await runAsUser('u2', () => r.runTask('ledgertest.json', [{ role: 'user', content: 'x' }], { ledger: LEDGER_CALLER }));
    assert.deepEqual(res.json, { ok: true });
    assert.equal(cheap.calls.length, 2);
    assert.equal(rows.length, 1, '只记第一次（坏 JSON）');
    assert.equal(rows[0].user_id, 'u2');
    assert.equal(rows[0].input_tokens, 7);
  } finally { _unregisterTasks('t_ledger2'); }
});

test('ledger 没给：重问那两次各记一条', async () => {
  const rows = capture();
  registerLlmTasks('t_ledger3', {
    'ledgertest.json2': { kind: 'perceive', route: ['cheap'], outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } },
  });
  try {
    const cheap = fakeProvider('cheap', ['nope', '{"ok":false}'], { usage: { inputTokens: 1, outputTokens: 1 } });
    await routerWith({ cheap }).runTask('ledgertest.json2', [{ role: 'user', content: 'x' }]);
    assert.equal(rows.length, 2);
  } finally { _unregisterTasks('t_ledger3'); }
});

test('viaText 任务（主链流式聚合不交 usage）：调用方即使 ledger: caller 也由路由记', async () => {
  const rows = capture();
  registerLlmTasks('t_ledger4', { 'ledgertest.via': { kind: 'reason', route: ['primary'], viaText: true } });
  try {
    const anthropic = fakeProvider('anthropic', ['long answer'], { usage: { inputTokens: 40, outputTokens: 9 }, model: 'claude-sonnet-5-5' });
    const res = await routerWith({ anthropic }).runTask('ledgertest.via', [{ role: 'user', content: 'x' }], { ledger: LEDGER_CALLER, attribution: { userId: 'u3', feature: 'memory.import' } });
    assert.equal(res.content, 'long answer');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, 'u3');
    assert.equal(rows[0].feature, 'memory.import');
    assert.equal(rows[0].model, 'claude-sonnet-5-5');
    assert.equal(rows[0].input_tokens, 40);
  } finally { _unregisterTasks('t_ledger4'); }
});

test('流式：流收口时一条；中途 break 也记；withUsageAttribution 的人带进去', async () => {
  const rows = capture();
  const anthropic = fakeProvider('anthropic', ['streamed text'], { usage: { inputTokens: 12, outputTokens: 4 } });
  const r = routerWith({ anthropic });
  await withUsageAttribution({ userId: 'u4', feature: 'brief.daily' }, async () => {
    for await (const c of r.chatStream([{ role: 'user', content: 'x' }], {})) if (c.type === 'text') break;
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, 'u4');
  assert.equal(rows[0].feature, 'brief.daily');
  assert.equal(rows[0].estimated, true, '用量块在 text 之后，break 时还没到：按字数估');
});

test('流式中途停下：用量只到开头那一个事件时，输出取 max(上游已报的数, 已流出文字的估数)；流完了照上游的数', async () => {
  const rows = capture();
  const text = '这是回答的前半截';
  const early = {
    describe: () => ({ provider: 'anthropic', model: 'm' }),
    supportsVision: () => true,
    async *chatStream() {
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 1 }, model: 'm', provider: 'anthropic', normalized: true };   // message_start
      yield { type: 'text', text };
      yield { type: 'text', text: '还没流完' };
      yield { type: 'done' };
    },
  };
  const r = routerWith({ anthropic: early });
  for await (const c of r.chatStream([{ role: 'user', content: 'x' }], {})) if (c.type === 'text') break;   // 用户按停
  assert.equal(rows.length, 1);
  assert.equal(rows[0].input_tokens, 12);
  assert.equal(rows[0].output_tokens, text.length, '中日韩字一字一个，比上游开头报的 1 大');
  assert.equal(rows[0].estimated, false);
  for await (const _c of r.chatStream([{ role: 'user', content: 'x' }], {})) { /* 读完 */ }
  assert.equal(rows[1].output_tokens, 1, '流完了不改上游的数');
});

test('sink 抛错 / 拒绝：调用照常回，只警告一次', async () => {
  const restore = quietLog();
  try {
    registerUsageLedger(() => { throw new Error('boom'); });
    const r = routerWith({ anthropic: fakeProvider('anthropic', ['fine']) });
    assert.equal((await r.chat([{ role: 'user', content: 'x' }])).content, 'fine');
    registerUsageLedger(async () => { throw new Error('async boom'); });
    assert.equal((await r.chat([{ role: 'user', content: 'x' }])).content, 'fine');
    await new Promise((res) => setImmediate(res));
  } finally { restore(); }
  assert.equal(emitUsage(buildEntry({ route: 'x', provider: 'x', inText: 'abcd' }), { callerAccounts: true }), false);
  registerUsageLedger(null);
  assert.equal(usageLedgerRegisteredBy(), null);
  assert.equal(emitUsage(buildEntry({ route: 'x', provider: 'x', inText: 'abcd' })), false, '没登记 sink 什么都不做');
});

// ── 模型以外的出站花费（meterUsage，第 4 步 ②）────────────────────────────────

test('meterUsage：交同一个 sink；归属同模型调用（作用域 → 请求用户），功能名缺省 <kind>.usage', async () => {
  const rows = capture();
  await withUsageAttribution({ userId: 'u5', feature: 'call.voice' }, async () => {
    assert.equal(meterUsage({ kind: 'stt', provider: 'soniox', quantity: 60, unit: 'second' }), true);
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'stt');
  assert.equal(rows[0].user_id, 'u5');
  assert.equal(rows[0].feature, 'call.voice');
  assert.equal(rows[0].provider, 'soniox');
  assert.equal(rows[0].model, null);
  assert.equal(rows[0].quantity, 60);
  assert.equal(rows[0].unit, 'second');
  assert.equal(rows[0].estimated, false);
  assert.equal('cost_usd' in rows[0], false, '没给成本就不带：由 sink 按价目表折');
  assert.equal(typeof rows[0].at, 'string');
  await runAsUser('u-req', async () => {
    meterUsage({ kind: 'search', provider: 'brave', quantity: 1, unit: 'query' });
    meterUsage({ kind: 'search', provider: 'brave', quantity: 1, unit: 'query', userId: null });
  });
  assert.equal(rows[1].user_id, 'u-req');
  assert.equal(rows[1].feature, 'search.usage');
  assert.equal(rows[2].user_id, null, 'userId: null 是明说记平台');
  meterUsage({ kind: 'image', provider: 'openai', model: 'gpt-image-1', quantity: 1, unit: 'image', costUsd: 0.25, estimated: true, userId: 'u6', feature: 'persona.avatar_generate' });
  assert.equal(rows[3].cost_usd, 0.25);
  assert.equal(rows[3].estimated, true);
  assert.equal(rows[3].feature, 'persona.avatar_generate');
});

test('meterUsage：kind 是 llm / 空 / 不认的、量与成本都是 0 的不记；没登记 sink 不记', () => {
  const rows = capture();
  assert.equal(meterUsage({ kind: 'llm', quantity: 100, unit: 'token' }), false, '没带 tokens 的 llm：模型调用走 router 的 emitUsage');
  assert.equal(meterUsage({ kind: 'llm', tokens: { input: 0, output: 0 } }), false, 'token 全是 0 不记（不按字数估）');
  assert.equal(meterUsage({ kind: '', quantity: 1, unit: 'x' }), false);
  assert.equal(meterUsage({ quantity: 1, unit: 'x' }), false);
  assert.equal(meterUsage({ kind: 'gpu', quantity: 1, unit: 'x' }), false);
  assert.equal(meterUsage({ kind: 'stt', quantity: 0, unit: 'second' }), false);
  assert.equal(meterUsage({ kind: 'stt', quantity: -3, unit: 'second' }), false);
  assert.equal(meterUsage({ kind: 'stt', quantity: Number.NaN, unit: 'second' }), false);
  assert.equal(meterUsage({ kind: 'image', quantity: 0, costUsd: 0 }), false);
  assert.equal(meterUsage(null), false);
  assert.equal(rows.length, 0);
  assert.equal(meterUsage({ kind: 'image', quantity: 0, costUsd: 0.04 }), true, '只给了成本也记');
  registerUsageLedger(null);
  assert.equal(meterUsage({ kind: 'search', quantity: 1, unit: 'query' }), false);
});

test('meterUsage：sink 抛错 / 拒绝不连累调用方', async () => {
  const restore = quietLog();
  try {
    registerUsageLedger(() => { throw new Error('boom'); });
    assert.doesNotThrow(() => meterUsage({ kind: 'tts', provider: 'inworld', quantity: 120, unit: 'char' }));
    assert.equal(meterUsage({ kind: 'tts', provider: 'inworld', quantity: 120, unit: 'char' }), false);
    registerUsageLedger(async () => { throw new Error('async boom'); });
    assert.equal(meterUsage({ kind: 'tts', provider: 'inworld', quantity: 120, unit: 'char' }), true);
    await new Promise((res) => setImmediate(res));
  } finally { restore(); }
});

test('meterUsage kind llm：不经 router 的模型调用交 router 同形的 token 行（对话线，12-17）', () => {
  const rows = [];
  registerUsageLedger((e) => { rows.push(e); }, { by: 'test' });
  assert.equal(meterUsage({ kind: 'llm', provider: 'livekit', model: 'google/gemma-4-31b-it', route: 'livekit-inference', tokens: { input: 1200.4, output: 80, cacheRead: 300 }, userId: 'u9', feature: 'call.voice' }), true);
  assert.equal(rows.length, 1);
  const e = rows[0];
  assert.equal(e.kind, undefined, '不带 kind：account 当模型调用按价目表折');
  assert.equal(e.user_id, 'u9');
  assert.equal(e.feature, 'call.voice');
  assert.equal(e.route, 'livekit-inference');
  assert.equal(e.provider, 'livekit');
  assert.equal(e.model, 'google/gemma-4-31b-it');
  assert.equal(e.input_tokens, 1200);
  assert.equal(e.output_tokens, 80);
  assert.equal(e.cache_read_tokens, 300);
  assert.equal(e.estimated, false);
  assert.equal(meterUsage({ kind: 'llm', tokens: { output: 5 }, userId: null }), true);
  assert.equal(rows[1].user_id, null, '给了 null＝平台');
  assert.equal(rows[1].route, 'external');
});

// ── 嵌入（12-18，运营台 4c）──────────────────────────────────────────────────

test('meterEmbedding：一次一行；回了用量照用、只有输入；没回按 estimateTokensFromText 估（中文按字算）、标估；功能名 memory.embed 不随作用域', async () => {
  const rows = capture();
  assert.equal(meterEmbedding({ provider: 'openai', model: 'text-embedding-3-small', texts: ['a', 'b', 'c'], usage: { prompt_tokens: 12, total_tokens: 12 }, userId: 'u1' }), true);
  assert.equal(rows.length, 1, '一批三条记一行');
  assert.deepEqual(
    { u: rows[0].user_id, f: rows[0].feature, r: rows[0].route, p: rows[0].provider, m: rows[0].model, i: rows[0].input_tokens, o: rows[0].output_tokens, est: rows[0].estimated, local: rows[0].local },
    { u: 'u1', f: EMBED_FEATURE, r: 'embed', p: 'openai', m: 'text-embedding-3-small', i: 12, o: 0, est: false, local: false },
  );
  const texts = ['今天跑了五公里', 'ran 5k today'];
  await withUsageAttribution({ userId: 'u2', feature: 'chat.turn' }, async () => {
    assert.equal(meterEmbedding({ provider: 'ollama', model: 'qwen3-embedding:0.6b', texts, local: true }), true);
  });
  assert.equal(rows[1].user_id, 'u2', '作用域的人');
  assert.equal(rows[1].feature, EMBED_FEATURE, '作用域的功能名不改嵌入行');
  assert.equal(rows[1].input_tokens, estimateTokensFromText(texts.join('\n')));
  assert.ok(rows[1].input_tokens >= 7, '中文七个字至少七个 token（不是字数 ÷ 4）');
  assert.equal(rows[1].estimated, true);
  assert.equal(rows[1].local, true);
  meterEmbedding({ provider: 'ollama', texts: ['x'], usage: { prompt_eval_count: 4 } });
  assert.equal(rows[2].input_tokens, 4, 'Ollama 批量端点的 prompt_eval_count 也认');
  assert.equal(rows[2].user_id, null, '没有人：平台');
  assert.equal(meterEmbedding({ provider: 'openai', texts: [] }), false, '没文字也没用量不记');
  registerUsageLedger(null);
  assert.equal(meterEmbedding({ provider: 'openai', texts: ['x'] }), false, '没登记 sink 不记');
});

test('router.embed / embedBatch：一次请求一行（批量不按条数）；用量经 onUsage 交回；provider 没交按字数估；失败不记；记账的回调不交 provider 别的东西', async () => {
  const rows = capture();
  const seen = [];
  const openai = {
    describe: () => ({ provider: 'openai', model: 'gpt-x', embedModel: 'text-embedding-3-small' }),
    async embed(text, opts) { seen.push(['embed', text, Object.keys(opts || {})]); opts?.onUsage?.({ prompt_tokens: 3, total_tokens: 3 }); return [1, 2]; },
    async embedBatch(texts, opts) { seen.push(['embedBatch', texts.length, Object.keys(opts || {})]); opts?.onUsage?.({ prompt_tokens: 9, total_tokens: 9 }); return texts.map(() => [1, 2]); },
  };
  const r = routerWith({ openai });
  await runAsUser('u-req', async () => {
    assert.deepEqual(await r.embed('hello'), [1, 2]);
    assert.equal((await r.embedBatch(['a', 'b', 'c', 'd', 'e'])).length, 5);
  });
  assert.equal(rows.length, 2, 'embed 一行、五条的 embedBatch 一行');
  assert.deepEqual(rows.map((e) => [e.user_id, e.feature, e.provider, e.model, e.input_tokens, e.estimated]), [
    ['u-req', EMBED_FEATURE, 'openai', 'text-embedding-3-small', 3, false],
    ['u-req', EMBED_FEATURE, 'openai', 'text-embedding-3-small', 9, false],
  ]);
  assert.deepEqual(seen.map((x) => x[2]), [['onUsage'], ['onUsage']], 'provider 只多拿一个 onUsage');

  const quiet = routerWith({ openai: { embedModel: 'text-embedding-3-large', async embedBatch(texts) { return texts.map(() => [0]); } } });
  await quiet.embedBatch(['记忆写入', 'memory']);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].model, 'text-embedding-3-large');
  assert.equal(rows[2].estimated, true);
  assert.equal(rows[2].input_tokens, estimateTokensFromText('记忆写入\nmemory'));
  assert.equal(rows[2].user_id, null);

  const broken = routerWith({ openai: { async embedBatch() { throw new Error('429'); } } });
  await assert.rejects(() => broken.embedBatch(['x']), /429/);
  assert.equal(rows.length, 3, '失败的请求不记');
});
