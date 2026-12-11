// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 运行时契约的 stream 适配器：假 provider 塞进真 router，断言事件序列以**恰好一个** stop 收尾且带 usage；
 * 停止原因的映射与推断；error / aborted 的抛法；请求形状的转换（system 块、工具、toolChoice、方言）；具名车道的降级。
 * 不出网；出站同意闸换成空操作（platform/ai-consent 要 store 引擎）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { LLMRouter } from '../../llm/router.mjs';
import { createStream, mapStopReason, toRouterMessages, toRouterTools, toRouterToolChoice, LLM_STOP_REASONS } from '../../llm/stream.mjs';
import { setOutboundGuard } from '../../llm/outbound-guard.mjs';
import { registerLlmTasks, _unregisterTasks } from '../../llm/tasks.mjs';

setOutboundGuard(() => {});

const quietLog = () => { const { log, error, warn } = console; console.log = () => {}; console.error = () => {}; console.warn = () => {}; return () => { console.log = log; console.error = error; console.warn = warn; }; };

function fakeProvider(name, script, { model = `${name}-model` } = {}) {
  const calls = [];
  return {
    calls,
    describe: () => ({ provider: name, model }),
    supportsVision: () => true,
    async *chatStream(messages, options) { calls.push({ messages, options }); yield* script(messages, options); },
  };
}

function routerWith(providers, primaryChat = 'anthropic') {
  const restore = quietLog();
  try {
    const r = new LLMRouter({});
    r.providers = providers;
    r.primaryChat = primaryChat;
    return r;
  } finally { restore(); }
}

async function collect(iter) {
  const events = [];
  let error = null;
  try { for await (const ev of iter) events.push(ev); } catch (e) { error = e; }
  return { events, error };
}

const REQ = {
  system: [{ text: 'S', cache: true }, { text: 'V' }],
  messages: [{ role: 'user', content: 'hi' }],
  tools: [{ name: 'memory_search', description: 'search', input_schema: { type: 'object', properties: { q: { type: 'string' } } }, scope: 'all', classify: () => 'read', execute: async () => ({}) }],
};

// Anthropic 形状：thinking（字段 text）→ text → tool_call → stop（在 usage 之前）→ usage → done
const anthropicLike = async function* () {
  yield { type: 'activity' };
  yield { type: 'thinking', text: 'let me think' };
  yield { type: 'thinking_block', block: { type: 'thinking', thinking: 'let me think', signature: 'sig' } };
  yield { type: 'text', text: 'Hel' };
  yield { type: 'text', text: 'lo' };
  yield { type: 'text', text: '' };
  yield { type: 'tool_call', toolCall: { id: 'toolu_1', name: 'memory_search', arguments: { q: 'x' } } };
  yield { type: 'stop', reason: 'tool_use' };
  yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 600, cacheWriteTokens: 30 }, model: 'claude-sonnet-5-5', provider: 'anthropic', normalized: true };
  yield { type: 'done' };
};

test('事件序列：thinking / text / tool_use 按序，恰好一个 stop 收尾且带 usage；契约外的块不透出', async () => {
  const anthropic = fakeProvider('anthropic', anthropicLike);
  const stream = createStream(routerWith({ anthropic }));
  const { events, error } = await collect(stream('runtime.turn', REQ, {}));
  assert.equal(error, null);
  assert.deepEqual(events.map((e) => e.type), ['thinking', 'text', 'text', 'tool_use', 'stop']);
  assert.deepEqual(events[0], { type: 'thinking', thinking: 'let me think' });
  assert.deepEqual(events[3], { type: 'tool_use', id: 'toolu_1', name: 'memory_search', input: { q: 'x' } });
  const stop = events.at(-1);
  assert.equal(stop.reason, 'tool_use');
  assert.deepEqual(stop.usage, { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 600, cache_creation_input_tokens: 30, model: 'claude-sonnet-5-5', provider: 'anthropic' });
  assert.equal(events.filter((e) => e.type === 'stop').length, 1);
  for (const e of events) assert.ok(['text', 'thinking', 'tool_use', 'stop'].includes(e.type), e.type);
});

test('请求形状：system 块 → 一条带 _blocks 的 system 消息；工具只带三个键；toolChoice { name } → { tool }；signal 透传', async () => {
  const anthropic = fakeProvider('anthropic', anthropicLike);
  const r = routerWith({ anthropic });
  const ac = new AbortController();
  await collect(createStream(r)('runtime.turn', { ...REQ, toolChoice: { name: 'memory_search' } }, { signal: ac.signal }));
  const [{ messages, options }] = anthropic.calls;
  assert.deepEqual(messages[0], { role: 'system', content: 'S\n\nV', _blocks: [{ text: 'S', cache: true }, { text: 'V' }] });
  assert.deepEqual(messages[1], { role: 'user', content: 'hi' });
  assert.deepEqual(options.tools, [{ name: 'memory_search', description: 'search', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }]);
  assert.deepEqual(options.toolChoice, { tool: 'memory_search' });
  assert.equal(options.signal, ac.signal);
  assert.equal(toRouterToolChoice('any'), 'any');
  assert.equal(toRouterToolChoice('none'), 'none');
  assert.equal(toRouterToolChoice(undefined), undefined);
  assert.throws(() => toRouterToolChoice('tool'), /toolChoice must be/);
  assert.deepEqual(toRouterTools(undefined), []);
  assert.throws(() => toRouterTools([{ description: 'no name' }]), /tools\[0\]\.name/);
  assert.throws(() => toRouterMessages({ system: [], messages: [{ role: 'system', content: 'x' }] }), /role must be user \| assistant/);
  assert.throws(() => toRouterMessages({ messages: [] }), /at least one message/);
  assert.throws(() => toRouterMessages({ messages: [{ role: 'user', content: 5 }] }), /content must be a string or a block array/);
  // 没有 system 块：第一条就是用户消息；空 text 的块不出现
  assert.deepEqual(toRouterMessages({ system: [{ text: '' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }] }] }), [{ role: 'user', content: [{ type: 'text', text: 'a' }] }]);
});

test('OpenAI 形状：tool_calls 收口时没有 stop / done → 推断 tool_use；未归一的 usage 过 normalizeUsage', async () => {
  const openai = fakeProvider('openai', async function* () {
    yield { type: 'text', text: 'ok' };
    yield { type: 'tool_call', toolCall: { id: 'call_1', name: 'memory_search', arguments: { q: 'y' } } };
    yield { type: 'usage', usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } }, model: 'gpt-6-sol', provider: 'openai' };
  });
  const { events, error } = await collect(createStream(routerWith({ openai }, 'openai'))('runtime.turn', REQ, {}));
  assert.equal(error, null);
  const stop = events.at(-1);
  assert.equal(stop.type, 'stop');
  assert.equal(stop.reason, 'tool_use');
  assert.equal(stop.usage.input_tokens, 60);
  assert.equal(stop.usage.cache_read_input_tokens, 40);
  assert.equal(stop.usage.output_tokens, 20);
});

test('停止原因映射：end_turn → end；length / max_tokens → max_tokens；refusal 带 details；没有 usage 时给零', async () => {
  const cases = [
    [async function* () { yield { type: 'text', text: 'a' }; yield { type: 'stop', reason: 'end_turn' }; yield { type: 'done' }; }, 'end'],
    [async function* () { yield { type: 'text', text: 'a' }; yield { type: 'stop', reason: 'max_tokens' }; yield { type: 'done' }; }, 'max_tokens'],
    [async function* () { yield { type: 'text', text: 'a' }; yield { type: 'stop', reason: 'length' }; }, 'max_tokens'],
    [async function* () { yield { type: 'stop', reason: 'refusal', details: { category: 'cyber' } }; yield { type: 'done' }; }, 'refusal'],
    [async function* () { yield { type: 'text', text: 'a' }; yield { type: 'done' }; }, 'end'],
  ];
  for (const [script, expected] of cases) {
    const { events, error } = await collect(createStream(routerWith({ anthropic: fakeProvider('anthropic', script) }))('runtime.turn', REQ, {}));
    assert.equal(error, null);
    const stops = events.filter((e) => e.type === 'stop');
    assert.equal(stops.length, 1, expected);
    assert.equal(stops[0].reason, expected);
    assert.equal(events.at(-1).type, 'stop');
    assert.deepEqual(Object.keys(stops[0].usage).sort(), ['cache_creation_input_tokens', 'cache_read_input_tokens', 'input_tokens', 'output_tokens']);
    if (expected === 'refusal') assert.deepEqual(stops[0].details, { category: 'cyber' });
  }
  assert.equal(mapStopReason('stop_sequence', false), 'end');
  assert.equal(mapStopReason('pause_turn', true), 'end');
  assert.equal(mapStopReason('tool_calls', false), 'tool_use');
  assert.equal(mapStopReason('content_filter', false), 'refusal');
  assert.equal(mapStopReason(undefined, true), 'tool_use');
  assert.equal(mapStopReason('something-new', false), 'end');
  assert.deepEqual([...LLM_STOP_REASONS], ['end', 'tool_use', 'max_tokens', 'refusal']);
});

test('error 块 → 抛 Error（code llm_error），已经吐出的事件在前；aborted → 抛 AbortError；都不吐 stop', async () => {
  const restore = quietLog();
  try {
    const failing = fakeProvider('anthropic', async function* () { yield { type: 'text', text: 'partial' }; yield { type: 'error', error: '529 overloaded' }; });
    const { events, error } = await collect(createStream(routerWith({ anthropic: failing }))('runtime.turn', REQ, {}));
    assert.deepEqual(events, [{ type: 'text', text: 'partial' }]);
    assert.equal(error?.code, 'llm_error');
    assert.match(error.message, /529 overloaded/);

    const aborted = fakeProvider('anthropic', async function* () { yield { type: 'text', text: 'a' }; yield { type: 'aborted' }; });
    const res = await collect(createStream(routerWith({ anthropic: aborted }))('runtime.turn', REQ, {}));
    assert.equal(res.error?.name, 'AbortError');
    assert.equal(res.events.filter((e) => e.type === 'stop').length, 0);

    // 主端点失败且什么都没吐、没有兜底：error 块来自 chatStream → 抛
    const dead = fakeProvider('anthropic', async function* () { yield { type: 'error', error: 'boom' }; });
    const r3 = await collect(createStream(routerWith({ anthropic: dead }))('runtime.turn', REQ, {}));
    assert.equal(r3.events.length, 0);
    assert.match(r3.error?.message, /boom/);
  } finally { restore(); }
});

test('主端点在吐出任何东西之前失败 → chatStream 的兜底链接手（openai），输出只来自一家', async () => {
  const restore = quietLog();
  try {
    const anthropic = fakeProvider('anthropic', async function* () { yield { type: 'error', error: '529 overloaded' }; });
    const openai = fakeProvider('openai', async function* () { yield { type: 'text', text: '备用端点' }; yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: 'gpt-6-sol', provider: 'openai', normalized: true }; yield { type: 'done' }; });
    const { events, error } = await collect(createStream(routerWith({ anthropic, openai }))('runtime.turn', REQ, {}));
    assert.equal(error, null);
    assert.equal(anthropic.calls.length, 1);
    assert.equal(openai.calls.length, 1);
    assert.deepEqual(events.map((e) => e.type), ['text', 'stop']);
    assert.equal(events[0].text, '备用端点');
    assert.equal(events[1].usage.model, 'gpt-6-sol');
  } finally { restore(); }
});

test('具名车道按任务路由直连：第一条车道没吐东西就失败 → 下一条；车道不可用 → 跳过', async () => {
  const restore = quietLog();
  try {
    registerLlmTasks('t_stream', { 'streamtest.lanes': { kind: 'render', route: ['claude_fast', 'cheap', 'primary'], options: { temperature: 0, maxTokens: 77 } } });
    const cheap = fakeProvider('cheap', async function* () { yield { type: 'error', error: 'cheap down' }; });
    const anthropic = fakeProvider('anthropic', async function* () { yield { type: 'text', text: 'primary wins' }; yield { type: 'stop', reason: 'end_turn' }; yield { type: 'done' }; });
    const r = routerWith({ cheap, anthropic });
    const { events, error } = await collect(createStream(r)('streamtest.lanes', REQ, { options: { temperature: 0.5 } }));
    assert.equal(error, null);
    assert.equal(cheap.calls.length, 1, 'claude_fast is unavailable → skipped; cheap tried first');
    assert.equal(anthropic.calls.length, 1);
    assert.deepEqual(events.map((e) => e.type), ['text', 'stop']);
    assert.equal(events[0].text, 'primary wins');
    // 任务定义的 options 进了 provider，调用方 options 覆盖
    assert.equal(cheap.calls[0].options.maxTokens, 77);
    assert.equal(cheap.calls[0].options.temperature, 0.5);
    assert.equal(anthropic.calls[0].options.maxTokens, 77);
    // 全部车道都失败：抛 all routes failed
    const r2 = routerWith({ cheap }, 'anthropic');
    const res2 = await collect(createStream(r2)('streamtest.lanes', REQ, {}));
    assert.match(res2.error?.message, /all routes failed.*cheap: cheap down.*primary: No LLM provider available/);
  } finally { _unregisterTasks('t_stream'); restore(); }
});

test('方言补丁按实际执行端点渲染，贴进 system 的第一块（函数 / 字符串 / 查表三种写法）', async () => {
  const seen = [];
  const anthropic = fakeProvider('anthropic', async function* (messages) { seen.push(messages[0]); yield { type: 'text', text: 'x' }; yield { type: 'done' }; });
  const r = routerWith({ anthropic });
  await collect(createStream(r)('runtime.turn', REQ, { dialect: (p) => (p === 'anthropic' ? '## 本轮补充要求\n- 短句' : null) }));
  assert.equal(seen[0]._blocks[0].text, 'S\n\n## 本轮补充要求\n- 短句');
  assert.equal(seen[0]._blocks[1].text, 'V');
  assert.equal(seen[0].content, 'S\n\n## 本轮补充要求\n- 短句\n\nV');
  await collect(createStream(r)('runtime.turn', REQ, { dialect: { openai: 'nope', '*': 'ANY' } }));
  assert.equal(seen[1]._blocks[0].text, 'S\n\nANY');
  await collect(createStream(r)('runtime.turn', REQ, { dialect: 'PLAIN' }));
  assert.equal(seen[2]._blocks[0].text, 'S\n\nPLAIN');
  await collect(createStream(r)('runtime.turn', REQ, {}));
  assert.equal(seen[3]._blocks[0].text, 'S', 'no dialect → untouched');
  // 没有 system 消息时无处可贴：消息原样
  const noSys = { messages: [{ role: 'user', content: 'hi' }] };
  await collect(createStream(r)('runtime.turn', noSys, { dialect: 'PLAIN' }));
  assert.deepEqual(seen[4], { role: 'user', content: 'hi' });
});

test('参数校验：没有任务名、没有 router 都抛', async () => {
  assert.throws(() => createStream(null), /router with streamTask/);
  const r = routerWith({ anthropic: fakeProvider('anthropic', anthropicLike) });
  await assert.rejects(collect(createStream(r)('', REQ, {})).then(({ error }) => { if (error) throw error; }), /task name is required/);
});

test('activity 心跳块缺省丢掉；第三参 activity: true 才透出（语音回合的停摆看门狗要它）', async () => {
  const anthropic = fakeProvider('anthropic', anthropicLike);
  const stream = createStream(routerWith({ anthropic }));
  const { events, error } = await collect(stream('runtime.turn', REQ, { activity: true }));
  assert.equal(error, null);
  assert.deepEqual(events.map((e) => e.type), ['activity', 'thinking', 'text', 'text', 'tool_use', 'stop']);
  assert.deepEqual(events[0], { type: 'activity' });
});

test('调用方给的 options.model 原样到端点（盖过任务定义与档位）；stop 的 usage 带实际执行的模型（avatar 账号巡检点名，内核第 2 轮核）', async () => {
  registerLlmTasks('test-round2', { 'test.round2.model': { kind: 'perceive', route: ['anthropic'], options: { model: 'from-task', lane: 'fast' } } });
  try {
    const anthropic = fakeProvider('anthropic', async function* (_m, options) {
      yield { type: 'text', text: 'ok' };
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 }, model: options.model, provider: 'anthropic', normalized: true };
      yield { type: 'done' };
    });
    const { events, error } = await collect(createStream(routerWith({ anthropic }))('test.round2.model', REQ, { options: { model: 'claude-opus-5-5' } }));
    assert.equal(error, null);
    assert.equal(anthropic.calls[0].options.model, 'claude-opus-5-5');
    assert.equal(anthropic.calls[0].options.lane, 'fast', '档位照任务定义，模型名由调用方定');
    assert.equal(events.at(-1).usage.model, 'claude-opus-5-5');
  } finally { _unregisterTasks?.('test-round2'); }
});

test('thinkingBlocks: true 时整块思考透出来（增量照发、顺序不变）；缺省不透', async () => {
  const anthropic = fakeProvider('anthropic', anthropicLike);
  const stream = createStream(routerWith({ anthropic }));
  const on = await collect(stream('runtime.turn', REQ, { thinkingBlocks: true }));
  assert.equal(on.error, null);
  assert.deepEqual(on.events.map((e) => e.type), ['thinking', 'thinking_block', 'text', 'text', 'tool_use', 'stop']);
  assert.deepEqual(on.events[1], { type: 'thinking_block', block: { type: 'thinking', thinking: 'let me think', signature: 'sig' } });
  const off = await collect(stream('runtime.turn', REQ, {}));
  assert.ok(!off.events.some((e) => e.type === 'thinking_block'));
});

test('强制 toolChoice 被软化：收尾的 stop 带 softened 与原来的要求；没软化不带这两个键', async () => {
  const anthropic = fakeProvider('anthropic', async function* () {
    yield { type: 'tool_choice_softened', requested: { tool: 'memory_search' }, model: 'm' };
    yield { type: 'text', text: '好' };
    yield { type: 'stop', reason: 'end_turn' };
  });
  const { events, error } = await collect(createStream(routerWith({ anthropic }))('runtime.turn', { ...REQ, toolChoice: { name: 'memory_search' } }, {}));
  assert.equal(error, null);
  assert.deepEqual(events.map((e) => e.type), ['text', 'stop']);
  assert.equal(events.at(-1).softened, true);
  assert.deepEqual(events.at(-1).softenedRequested, { tool: 'memory_search' });
  const plain = await collect(createStream(routerWith({ anthropic: fakeProvider('anthropic', anthropicLike) }))('runtime.turn', REQ, {}));
  assert.ok(!('softened' in plain.events.at(-1)) && !('softenedRequested' in plain.events.at(-1)));
});

test('systemText / turnContext（11-16 runtime 点名）：整串 content 用 systemText、_blocks 照旧；只有 user 消息的非空 turnContext 进 _turnContext；都不给与以前一样', () => {
  const out = toRouterMessages({
    system: [{ text: 'S', cache: true }, { text: 'V' }], systemText: 'S\n\nV\n\nTURN',
    messages: [{ role: 'user', content: 'hi', turnContext: '今天 11-16' }, { role: 'assistant', content: 'ok', turnContext: 'x' }, { role: 'user', content: 'go', turnContext: '' }],
  });
  assert.deepEqual(out[0], { role: 'system', content: 'S\n\nV\n\nTURN', _blocks: [{ text: 'S', cache: true }, { text: 'V' }] });
  assert.deepEqual(out[1], { role: 'user', content: 'hi', _turnContext: '今天 11-16' });
  assert.deepEqual(out[2], { role: 'assistant', content: 'ok' });
  assert.deepEqual(out[3], { role: 'user', content: 'go' });
  assert.deepEqual(toRouterMessages({ system: [], systemText: 'ONLY', messages: [{ role: 'user', content: 'a' }] })[0], { role: 'system', content: 'ONLY' });
  assert.deepEqual(toRouterMessages({ system: [{ text: 'A' }, { text: 'B' }], messages: [{ role: 'user', content: 'a' }] })[0], { role: 'system', content: 'A\n\nB', _blocks: [{ text: 'A' }, { text: 'B' }] });
});

test('stop.usage 带一小时档的缓存写入（有才带，是 cache_creation 的一部分）', async () => {
  const anthropic = fakeProvider('anthropic', async function* () {
    yield { type: 'text', text: 'x' };
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 500, cacheWrite1hTokens: 300 }, normalized: true };
  });
  const { events } = await collect(createStream(routerWith({ anthropic }))('runtime.turn', REQ, {}));
  const u = events.at(-1).usage;
  assert.equal(u.cache_creation_input_tokens, 500);
  assert.equal(u.cache_creation_1h_input_tokens, 300);
  const plain = await collect(createStream(routerWith({ anthropic: fakeProvider('anthropic', anthropicLike) }))('runtime.turn', REQ, {}));
  assert.ok(!('cache_creation_1h_input_tokens' in plain.events.at(-1).usage));
});
