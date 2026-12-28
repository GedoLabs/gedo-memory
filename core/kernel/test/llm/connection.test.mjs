// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 第三方模型接入：模型名归一、传输层（请求头、怪癖、报错不带原文、思考回传、花费）、provider、router 换车道。
 * 不出网：上游是 fetchImpl 桩；地址校验那几条走真的 guardedFetch 判定（在拨号之前就拒）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { canonicalModelName, classifyConnectionFailure, connectionCostUsd, connectionPortAllowed } from '../../contract/model-connection.mjs';
import { createConnectionProvider } from '../../llm/connection.provider.mjs';
import { supportsForcedToolChoice, supportsEffort } from '../../llm/lanes.mjs';
import { usesCompletionTokens, _resetLearned } from '../../llm/openai-model-quirks.mjs';
import { LLMRouter, withoutOwnKeys, stepwise } from '../../llm/router.mjs';
import { registerKeyProvider } from '../../llm/key-provider.mjs';
import { registerUsageLedger } from '../../llm/ledger.mjs';
import { setOutboundGuard } from '../../llm/outbound-guard.mjs';
import { runAsUser } from '../../identity/request-user.mjs';

setOutboundGuard(() => {});
const KEY = 'sk-or-v1-secret-value-000';
const TOOL = { name: 'save', description: 'd', input_schema: { type: 'object', properties: {} } };
const sse = (...events) => new Response(events.map((e) => (typeof e === 'string' ? e : `data: ${JSON.stringify(e)}\n\n`)).join(''), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
const asse = (...events) => sse(...events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const collect = async (it) => { const out = []; for await (const x of it) out.push(x); return out; };

/** 期间打的日志都收下来，断言里查有没有漏东西。 */
async function captured(fn) {
  const keep = {}; const lines = [];
  for (const k of ['log', 'warn', 'error']) { keep[k] = console[k]; console[k] = (...a) => lines.push(a.map((x) => (x instanceof Error ? `${x.stack} ${JSON.stringify(x)}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); }
  try { return { out: await fn(), logs: lines.join('\n') }; } finally { Object.assign(console, keep); }
}

function rig(replies, over = {}) {
  const calls = []; const errors = [];
  const queue = [...replies];
  const provider = createConnectionProvider({
    platform: 'openrouter', protocol: 'openai', baseURL: 'https://openrouter.ai/api/v1', apiKey: KEY, model: 'openai/gpt-6-sol', caps: { tools: true }, onError: (c) => errors.push(c),
    transport: { egress: { fetchImpl: async (url, init) => { calls.push({ url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null, init }); const r = queue.shift(); if (r instanceof Error) throw r; return typeof r === 'function' ? r(init) : r; } }, ...(over.transport || {}) },
    ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'transport')),
  });
  return { provider, calls, errors };
}

test('模型名归一：前缀、小数点、后缀去掉之后，现有的判据都认得', () => {
  assert.equal(canonicalModelName('anthropic/claude-sonnet-5.5'), 'claude-sonnet-5-5');
  assert.equal(canonicalModelName('~anthropic/Claude-Opus-5.5:batch'), 'claude-opus-5-5');
  assert.equal(canonicalModelName('Pro/deepseek-ai/DeepSeek-V4.1'), 'deepseek-v4.1');
  assert.equal(canonicalModelName('us.anthropic.claude-haiku-5.5@us-east-1'), 'claude-haiku-5-5');
  assert.equal(supportsForcedToolChoice(canonicalModelName('anthropic/claude-sonnet-5.5')), false);
  assert.equal(supportsEffort(canonicalModelName('anthropic/claude-sonnet-4.5')), false);
  assert.equal(usesCompletionTokens(canonicalModelName('openai/gpt-6-sol')), true);
});

test('报错归类：各平台的口径', () => {
  for (const [status, text, code] of [
    [401, '', 'rejected'], [403, 'forbidden', 'rejected'], [403, '{"code":"insufficient_user_quota"}', 'no_credit'], [402, '', 'no_credit'],
    [429, 'slow down', 'rate_limited'], [429, 'insufficient_quota', 'no_credit'], [404, '', 'model_not_found'], [400, '{"code":20012}', 'model_not_found'],
    [503, 'no available channel for model x', 'model_not_found'], [503, '', 'upstream_error'], [302, '', 'blocked_address'], [400, 'x', 'bad_request'],
  ]) assert.equal(classifyConnectionFailure(status, text), code, `${status} ${text}`);
});

test('花费：平台回的优先，其次平台单价，都没有就是 null', () => {
  assert.equal(connectionCostUsd({ prompt_tokens: 10, completion_tokens: 1, cost: 0.5 }, { input: 1, output: 1 }), 0.5);
  assert.equal(connectionCostUsd({ prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 500_000 } }, { input: 2, output: 10, cache_read: 0.2 }), 1 + 1 + 0.1);
  assert.equal(connectionCostUsd({ input_tokens: 1_000_000, output_tokens: 0 }, { input: 2, output: 10 }), 2);
  assert.equal(connectionCostUsd({ prompt_tokens: 10, completion_tokens: 1 }, null), null);
});

test('OpenAI 兼容：发平台原名、参数按归一后的名字、请求头只有白名单里的', async () => {
  const saved = { ...process.env };
  process.env.OPENAI_ORG_ID = 'org-gedo'; process.env.OPENAI_PROJECT_ID = 'proj-gedo';
  try {
    const { provider, calls } = rig([sse(
      { choices: [{ delta: { content: '你好' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, cost: 0.002 } },
      'data: [DONE]\n\n',
    )]);
    const out = await collect(provider.chatStream([{ role: 'user', content: 'hi' }], { model: 'claude-haiku-5-5', lane: 'deep', tools: [TOOL], maxTokens: 300 }));
    const { body, headers, url } = calls[0];
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(body.model, 'openai/gpt-6-sol');
    assert.equal(body.max_completion_tokens, 300);
    assert.equal('max_tokens' in body || 'temperature' in body || 'reasoning_effort' in body, false);
    assert.deepEqual(body.reasoning, { effort: 'none' });
    assert.deepEqual(Object.keys(headers).sort(), ['accept', 'authorization', 'content-type', 'user-agent']);
    assert.equal(headers.authorization, `Bearer ${KEY}`);
    assert.equal(JSON.stringify(headers).includes('gedo'), false);
    assert.equal(out.map((c) => c.type).join(), 'text,usage,done');
    assert.equal(out[1].usage.costUsd, 0.002);
    assert.equal(out[1].provider, 'openrouter');
    assert.equal(inspect(provider, { depth: 8, showHidden: true }).includes(KEY), false, '整个 provider 打印出来也没有密钥');
  } finally { process.env = saved; }
});

test('怪癖自学：重发一次就好，而且不写进全进程共用的那张表', async () => {
  _resetLearned();
  const { provider, calls } = rig([
    json({ error: { message: "Unsupported parameter: use 'max_completion_tokens'" } }, 400),
    json({ error: { message: 'temperature is not supported' } }, 400),
    json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
  ], { model: 'acme/gpt-4o' });
  assert.equal((await provider.chat([{ role: 'user', content: 'x' }], { maxTokens: 50 })).content, 'ok');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.max_completion_tokens, 50);
  await provider.chat([{ role: 'user', content: 'x' }], { maxTokens: 50 });
  assert.equal(calls.length, 4, '第二次一次就对');
  assert.equal(usesCompletionTokens('gpt-4o'), false);
});

test('上游报错：只剩枚举码，正文、密钥都不进报错也不进日志；不重试', async () => {
  const secret = 'INTERNAL-PAGE root:x:0:0';
  for (const [status, code] of [[401, 'rejected'], [402, 'no_credit'], [429, 'rate_limited'], [500, 'upstream_error']]) {
    for (const protocol of ['openai', 'anthropic']) {
      const { provider, calls, errors } = rig([json({ error: { message: `${secret} ${KEY}` } }, status)], { protocol, platform: 'custom', model: 'm' });
      const { out, logs } = await captured(async () => {
        const chunks = await collect(provider.chatStream([{ role: 'user', content: 'x' }], {}));
        return chunks.at(-1);
      });
      assert.equal(out.type, 'error');
      assert.match(out.error, new RegExp(`own_key_${code}`));
      assert.equal(calls.length, 1, `${protocol} ${status} 不重试`);
      assert.deepEqual(errors, [code]);
      assert.equal(`${JSON.stringify(out)}${logs}`.includes('INTERNAL-PAGE'), false);
      assert.equal(`${JSON.stringify(out)}${logs}`.includes(KEY), false);
    }
  }
});

test('流到一半报错、没收尾就断：都算出错，不当成说完', async () => {
  for (const tail of [{ error: { code: 402, message: 'LEAK' }, choices: [{ delta: {}, finish_reason: 'error' }] }, null]) {
    const { provider, errors } = rig([sse({ choices: [{ delta: { content: '半' } }] }, ...(tail ? [tail] : []))]);
    const { out, logs } = await captured(() => collect(provider.chatStream([{ role: 'user', content: 'x' }], {})));
    assert.deepEqual(out.map((c) => c.type), ['text', 'error']);
    assert.match(out[1].error, tail ? /own_key_no_credit/ : /own_key_upstream_error/);
    assert.deepEqual(errors, [tail ? 'no_credit' : 'upstream_error']);   // 记到条目上的也是真码
    assert.equal(`${JSON.stringify(out)}${logs}`.includes('LEAK'), false);
  }
});

test('调了工具却报 stop：照样交出工具；下一轮把思考内容原样带回', async () => {
  const { provider, calls } = rig([
    sse(
      { choices: [{ delta: { reasoning_content: '先' } }] }, { choices: [{ delta: { reasoning_content: '想' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'save', arguments: '{"a":1}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ),
    sse({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] }),
  ], { platform: 'custom', model: 'deepseek-chat' });
  const first = await collect(provider.chatStream([{ role: 'user', content: 'x' }], { tools: [TOOL] }));
  assert.deepEqual(first.find((c) => c.type === 'tool_call').toolCall, { id: 'c1', name: 'save', arguments: { a: 1 } });
  await collect(provider.chatStream([
    { role: 'user', content: 'x' }, { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'save', input: { a: 1 } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
  ], { tools: [TOOL] }));
  assert.equal(calls[1].body.messages[1].reasoning_content, '先想');
});

test('Claude 走 Messages：强制工具改成 auto 并告诉调用方，官方独有的字段和 beta 头不发，旧回合的思考块不带', async () => {
  const { provider, calls } = rig([asse(
    { type: 'message_start', message: { content: [], usage: { input_tokens: 1_000_000, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } }, { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 100_000 } }, { type: 'message_stop' },
  )], { protocol: 'anthropic', baseURL: 'https://openrouter.ai/api', model: 'anthropic/claude-opus-5.5', prices: { input: 2, output: 10 } });
  const think = (t) => ({ type: 'thinking', thinking: t, signature: 's' });
  const out = await collect(provider.chatStream([
    { role: 'system', content: 's', _blocks: [{ text: 's', cache: true }] },
    { role: 'user', content: '1' }, { role: 'assistant', content: [think('旧'), { type: 'text', text: 'a' }] },
    { role: 'user', content: '2' }, { role: 'assistant', content: [think('新'), { type: 'tool_use', id: 't', name: 'save', input: { cache_control: { type: 'x', ttl: '1h' } } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] },
  ], { tools: [TOOL], toolChoice: { tool: 'save' }, thinking: true }));
  const { body, headers, url } = calls[0];
  assert.equal(url, 'https://openrouter.ai/api/v1/messages');
  assert.equal(body.model, 'anthropic/claude-opus-5.5');
  assert.deepEqual(body.tool_choice, { type: 'auto' });
  assert.equal(out[0].type, 'tool_choice_softened');
  assert.equal('fallbacks' in body || 'block_binding' in (body.thinking || {}) || 'temperature' in body, false);
  assert.equal('anthropic-beta' in headers, false);
  assert.equal(JSON.stringify(body.messages).includes('旧'), false);
  assert.equal(JSON.stringify(body.messages).includes('新'), true);
  assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(body.messages[3].content[1].input, { cache_control: { type: 'x', ttl: '1h' } }, '工具参数是数据，不动');
  const usage = out.find((c) => c.type === 'usage');
  assert.equal(usage.usage.costUsd, 3);
  assert.equal(usage.provider, 'openrouter');
});

test('地址：http、内网、元数据、低端口、跳转都不许，密钥没有发出去', async () => {
  assert.deepEqual(['', '443', '8443', '22', '80'].map(connectionPortAllowed), [true, true, true, false, false]);
  for (const baseURL of ['http://api.example.com/v1', 'https://127.0.0.1/v1', 'https://169.254.169.254/v1', 'https://[::1]/v1', 'https://localhost/v1', 'https://api.example.com:22/v1']) {
    const { provider, calls, errors } = rig([], { platform: 'custom', baseURL });
    const { out } = await captured(() => collect(provider.chatStream([{ role: 'user', content: 'x' }], {})));
    assert.match(out.at(-1).error, /own_key_blocked_address/, baseURL);
    assert.equal(calls.length, 0, baseURL);
    assert.deepEqual(errors, ['blocked_address']);
  }
  const { provider, calls } = rig([new Response(null, { status: 307, headers: { location: 'https://evil.example/v1' } })], { platform: 'custom' });
  const { out } = await captured(() => collect(provider.chatStream([{ role: 'user', content: 'x' }], {})));
  assert.match(out.at(-1).error, /own_key_blocked_address/);
  assert.equal(calls.length, 1, '不跟跳转');
});

test('DNS 指到内网：拨号层拒绝（真的走解析钩子）', async () => {
  const provider = createConnectionProvider({
    platform: 'custom', protocol: 'openai', baseURL: 'https://looks-fine.example/v1', apiKey: KEY, model: 'm',
    transport: { egress: { proxyUrl: undefined, dnsLookup: (_h, _o, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]) } },
  });
  const { out } = await captured(() => collect(provider.chatStream([{ role: 'user', content: 'x' }], {})));
  assert.match(out.at(-1).error, /own_key_blocked_address/);
});

test('太大、太久都停；用户按停照旧是 aborted', async () => {
  const big = rig([sse({ choices: [{ delta: { content: 'x'.repeat(4000) } }] })], { transport: { limits: { bodyBytes: 1000 } } });
  const a = await captured(() => collect(big.provider.chatStream([{ role: 'user', content: 'x' }], {})));
  assert.match(a.out.at(-1).error, /own_key_unreachable/);
  const hang = () => new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/event-stream' } });
  const slow = rig([hang()], { transport: { limits: { idleMs: 30 } } });
  const b = await captured(() => collect(slow.provider.chatStream([{ role: 'user', content: 'x' }], {})));
  assert.match(b.out.at(-1).error, /own_key_unreachable/);
  const ac = new AbortController();
  const stop = rig([(init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason)))]);
  setTimeout(() => ac.abort(), 20);
  assert.deepEqual((await collect(stop.provider.chatStream([{ role: 'user', content: 'x' }], { signal: ac.signal }))).map((c) => c.type), ['aborted']);
  assert.deepEqual(stop.errors, []);
});

test('router：接入开着时对话只走它、不互备；小活没选用 Gedo 的；世界（only）看不见它；账上带花费', async () => {
  const fake = (name) => { const calls = []; return { name, calls, describe: () => ({ provider: name, model: `${name}-m` }), supportsVision: () => true, async chat() { calls.push(1); return { content: name, usage: { prompt_tokens: 1, completion_tokens: 1 } }; } }; };
  const main = { ...fake('openrouter'), ownKeyProvider: 'openrouter' };
  main.chat = async () => { main.calls.push(1); return { content: 'main', usage: { prompt_tokens: 5, completion_tokens: 1, own_cost_usd: 0.01 } }; };
  const light = fake('light'); const official = fake('own-anthropic');
  const gedo = { anthropic: fake('anthropic'), openai: fake('openai'), cheap: fake('cheap'), claude_fast: fake('claude_fast') };
  let connection = { main, light: null };
  const scope = () => ({ providers: { anthropic: official }, errors: {}, connection });
  registerKeyProvider({ peekScope: scope, warm: async () => scope() }, { by: 'test' });
  const rows = []; registerUsageLedger((e) => rows.push(e), { by: 'test' });
  const { out: r } = await captured(async () => new LLMRouter({}));
  r.providers = gedo; r.primaryChat = 'anthropic';
  await runAsUser('u1', async () => {
    assert.equal(r.getChatProvider(), main);
    assert.equal(r._lane('anthropic'), null);
    assert.equal(r._lane('cheap'), gedo.cheap);
    connection = { main, light };
    assert.equal(r._lane('claude_fast'), light);
    assert.equal((await r.chat([{ role: 'user', content: 'x' }])).content, 'main');
    assert.equal(rows[0].route, 'own:connection');
    assert.equal(rows[0].own_key, true);
    assert.equal(rows[0].own_cost_usd, 0.01);
    main.chat = async () => { throw new Error('own_key_no_credit'); };
    await captured(() => assert.rejects(r.chat([{ role: 'user', content: 'x' }]), /own_key_no_credit/));
    assert.equal(gedo.anthropic.calls.length + gedo.openai.calls.length + official.calls.length, 0, '出错不换别家');
    connection = { main: null };
    assert.equal(r.getChatProvider(), null, '取不到钥匙：报错，不换 Gedo 的');
  });
  const pinned = await r._runPinned({ mode: 'only', userId: 'u1' }, async () => ({ got: r.getChatProvider() }));
  assert.equal(pinned.got, official);
  registerKeyProvider(null); registerUsageLedger(null);
});

test('withoutOwnKeys：通话只避开第三方接入、官方的钥匙照用；「这一句用 Gedo 的」全避开；流逐步包着跑', async () => {
  const stub = (name) => ({ name, describe: () => ({ provider: name }), supportsVision: () => false, async chat() { return { content: name }; }, async *chatStream() { yield { type: 'text', text: name }; } });
  const gedo = stub('anthropic'); const official = stub('own-anthropic'); const main = stub('openrouter');
  const r = new LLMRouter(); r.providers = { anthropic: gedo }; r.primaryChat = 'anthropic';
  let scope;
  registerKeyProvider({ peekScope: () => scope, warm: async () => scope });
  const say = (wrap) => runAsUser('u1', async () => (await collect(wrap(r.chatStream([{ role: 'user', content: 'x' }])))).filter((c) => c.type === 'text').map((c) => c.text).join(''));
  const call = (src) => stepwise((fn) => withoutOwnKeys(fn, { connectionOnly: true }), src);
  const once = (src) => stepwise((fn) => withoutOwnKeys(fn), src);
  try {
    scope = { providers: { anthropic: official }, errors: {}, connection: { main } };
    assert.equal(await say((s) => s), 'openrouter');
    assert.equal(await say(call), 'anthropic');
    assert.equal(await say(once), 'anthropic');
    scope = { providers: { anthropic: official }, errors: {} };
    assert.equal(await say(call), 'own-anthropic');
    assert.equal(await say(once), 'anthropic');
    scope = { providers: {}, errors: { connection: 'paused' }, connection: { main: null } };
    await assert.rejects(runAsUser('u1', () => r.chat([{ role: 'user', content: 'x' }])), /own_key_paused/);
  } finally { registerKeyProvider(null); }
});
