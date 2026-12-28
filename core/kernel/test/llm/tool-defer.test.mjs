// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 工具表二段式在 provider 这一层：
 *   ① Claude 直连 + 模型支持：打了 defer 标的换成 defer_loading、加常驻 load_tools、tool_reference 原样透传；
 *   ② 走网关（或模型不支持）：剥标、发全量、历史里 load_tools 那一对丢掉；
 *   ③ OpenAI（百炼 / gedo 同一套转换）：剥标、不发 load_tools、丢那一对；
 *   ④ 同一轮里 Claude → OpenAI（回退）→ Claude 交替：每一跳各发各的；
 *   ⑤ 被点名强制的那件（toolChoice.tool / forcedTool）不收。
 * 另有纯函数（名单、模型单子、历史清理）与运行时适配器（stream.mjs）把标记带下去。假上游不出网。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicProvider } from '../../llm/anthropic.provider.mjs';
import { OpenAIEnhancedProvider } from '../../llm/openai-enhanced.provider.mjs';
import { BailianProvider } from '../../llm/bailian.provider.mjs';
import { LLMRouter } from '../../llm/router.mjs';
import { registerKeyProvider } from '../../llm/key-provider.mjs';
import { setOutboundGuard } from '../../llm/outbound-guard.mjs';
import { supportsToolDefer } from '../../llm/lanes.mjs';
import { toRouterTools, toRouterMessages } from '../../llm/stream.mjs';
import {
  LOAD_TOOLS, toolDeferFor, deferToolList, withoutToolDefer, sanitizeToolReferences, toolReferenceContent,
  isToolReferenceContent, loadToolsDefinition,
} from '../../llm/tool-defer.mjs';
import * as llm from '../../llm/index.mjs';

setOutboundGuard(() => {});
registerKeyProvider(null);

const quiet = async (fn) => {
  const { log, error, warn } = console;
  console.log = () => {}; console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.log = log; console.error = error; console.warn = warn; }
};

// ── 假上游：每次请求把 body 记下来，按队列回话 ──────────────────────────────────

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Anthropic Messages 的流：tool_use 一件或一段文字。 */
function anthropicReply(res, reply) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(sse('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } }));
  if (reply.tool) {
    res.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: reply.id || 'toolu_1', name: reply.tool, input: {} } }));
    res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.input || {}) } }));
  } else {
    res.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text || 'ok' } }));
  }
  res.write(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
  res.write(sse('message_delta', { type: 'message_delta', delta: { stop_reason: reply.tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } }));
  res.write(sse('message_stop', { type: 'message_stop' }));
  res.end();
}

/** OpenAI Chat Completions 的流：tool_calls 一件或一段文字。 */
function openaiReply(res, reply) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (choices, extra = {}) => res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'gpt-6-sol', choices, ...extra })}\n\n`);
  if (reply.tool) {
    chunk([{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: reply.id || 'call_1', type: 'function', function: { name: reply.tool, arguments: '' } }] } }]);
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(reply.input || {}) } }] } }]);
    chunk([{ index: 0, delta: {}, finish_reason: 'tool_calls' }]);
  } else {
    chunk([{ index: 0, delta: { role: 'assistant', content: reply.text || 'ok' } }]);
    chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]);
  }
  chunk([], { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

async function fakeUpstream(kind) {
  const bodies = [];
  const queue = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      bodies.push({ body: JSON.parse(raw || '{}'), headers: req.headers });
      const reply = queue.shift() || { text: 'ok' };
      if (reply.status) {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'scripted failure' } }));
        return;
      }
      (kind === 'anthropic' ? anthropicReply : openaiReply)(res, reply);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, bodies, queue, close: () => server.close() };
}

const A = await fakeUpstream('anthropic');
const O = await fakeUpstream('openai');
after(() => { A.close(); O.close(); });

/** 直连：isDirect() 为真（没配 baseURL），但 SDK 客户端指到假上游。 */
function directClaude(model = 'claude-sonnet-5-5') {
  const p = new AnthropicProvider({ apiKey: 'test-key-not-real', model });
  p.baseURL = null;
  p.client = new Anthropic({ apiKey: 'test-key-not-real', baseURL: A.url, maxRetries: 0 });
  return p;
}
/** 经网关：baseURL 不是 api.anthropic.com。 */
const gatewayClaude = (model = 'claude-sonnet-5-5') => new AnthropicProvider({ apiKey: 'test-key-not-real', baseURL: A.url, model });
const openai = () => new OpenAIEnhancedProvider({ apiKey: 'test-key-not-real', baseURL: O.url, model: 'gpt-6-sol' });

async function drain(iter) { const out = []; await quiet(async () => { for await (const c of iter) out.push(c); }); return out; }
const lastBody = (up) => up.bodies.at(-1).body;

// ── 一轮主对话的素材 ─────────────────────────────────────────────────────────

const schema = { type: 'object', properties: { period_type: { type: 'string' } } };
const TOOLS = [
  { name: 'create_task', description: '建任务', input_schema: schema },
  { name: 'generate_review', description: '复盘', input_schema: schema, defer: true },
  { name: 'show_snapshot', description: '状态快照', input_schema: schema, defer: true },
];
const SYSTEM = {
  role: 'system',
  content: '稳定提示\n\n易变提示',   // 整串：不认 _blocks 的端点读它，里面没有索引
  _blocks: [{ text: '稳定提示', cache: true }, { text: '可装载的工具：generate_review、show_snapshot', deferIndex: true }, { text: '易变提示' }],
};
const USER = { role: 'user', content: '帮我做一下这周的复盘' };
const LOAD_CALL = { role: 'assistant', content: [{ type: 'text', text: '我先把复盘工具装上。' }, { type: 'tool_use', id: 'toolu_load', name: LOAD_TOOLS, input: { names: ['generate_review'] } }] };
const LOAD_RESULT = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_load', content: toolReferenceContent(['generate_review']) }] };
const REVIEW_CALL = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_review', name: 'generate_review', input: { period_type: 'weekly' } }] };
const REVIEW_RESULT = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_review', content: '{"success":true}' }] };

const byName = (tools) => Object.fromEntries(tools.map((t) => [t.name || t.function?.name, t]));
const noMarkLeft = (body) => !JSON.stringify(body.tools || []).includes('"defer"');

// ── ① Claude 直连：收起 ─────────────────────────────────────────────────────

test('① Claude 直连 + Sonnet 5.5：打标的换成 defer_loading、加 load_tools、索引块渲染、tool_reference 原样透传', async () => {
  A.queue.push({ tool: 'generate_review', input: { period_type: 'weekly' } });
  const out = await drain(directClaude().chatStream([SYSTEM, USER, LOAD_CALL, LOAD_RESULT], { tools: TOOLS, cacheConversation: true }));
  assert.ok(out.some((c) => c.type === 'tool_call' && c.toolCall.name === 'generate_review'));
  const body = lastBody(A);
  const t = byName(body.tools);
  assert.equal(t.create_task.defer_loading, undefined, '没打标的常驻');
  assert.equal(t.generate_review.defer_loading, true);
  assert.equal(t.show_snapshot.defer_loading, true);
  assert.ok(t[LOAD_TOOLS], 'load_tools 常驻');
  assert.equal(t[LOAD_TOOLS].defer_loading, undefined);
  assert.deepEqual(t[LOAD_TOOLS].input_schema.properties.names.items.enum, ['generate_review', 'show_snapshot']);
  assert.ok(noMarkLeft(body), '内部标记 defer 不出站');
  assert.ok(body.system.some((b) => b.text.startsWith('可装载的工具')), '真收起时索引块渲染');
  const loadResult = body.messages[2].content[0];
  assert.equal(loadResult.type, 'tool_result');
  assert.ok(Array.isArray(loadResult.content), 'tool_reference 没被 stringify');
  assert.deepEqual(loadResult.content.map(({ type, tool_name }) => ({ type, tool_name })), [{ type: 'tool_reference', tool_name: 'generate_review' }]);
  assert.equal(body.messages[1].content[1].name, LOAD_TOOLS, 'load_tools 那次调用留在历史里');
});

test('① chatStreamWithToolResults：load_tools 的块数组结果原样交下去（不串成字符串）', async () => {
  A.queue.push({ text: '好' });
  await drain(directClaude().chatStreamWithToolResults([SYSTEM, USER, LOAD_CALL], [{ id: 'toolu_load', result: toolReferenceContent(['generate_review']) }], { tools: TOOLS }));
  const tr = lastBody(A).messages.at(-1).content[0];
  assert.deepEqual(tr.content, [{ type: 'tool_reference', tool_name: 'generate_review' }]);
});

test('① 没打标的请求：与从前同一份（没有 load_tools、没有 defer_loading、索引块不渲染）', async () => {
  A.queue.push({ text: 'ok' });
  await drain(directClaude().chatStream([SYSTEM, USER], { tools: TOOLS.map(({ defer: _d, ...t }) => t) }));
  const body = lastBody(A);
  assert.deepEqual(body.tools.map((t) => t.name), ['create_task', 'generate_review', 'show_snapshot']);
  assert.ok(!JSON.stringify(body.tools).includes('defer_loading'));
  assert.ok(!body.system.some((b) => b.text.startsWith('可装载的工具')));
});

// ── ② 走网关 / 模型不支持：不收 ─────────────────────────────────────────────

for (const [label, make] of [['走网关', () => gatewayClaude()], ['直连但模型不在单子上（Sonnet 4.5）', () => directClaude('claude-sonnet-4-5')]]) {
  test(`② ${label}：剥标、发全量、丢 load_tools 那一对、索引块不渲染`, async () => {
    A.queue.push({ text: 'ok' });
    await drain(make().chatStream([SYSTEM, USER, LOAD_CALL, LOAD_RESULT, REVIEW_CALL, REVIEW_RESULT], { tools: TOOLS }));
    const body = lastBody(A);
    assert.deepEqual(body.tools.map((t) => t.name), ['create_task', 'generate_review', 'show_snapshot']);
    assert.ok(!JSON.stringify(body.tools).includes('defer_loading'));
    assert.ok(noMarkLeft(body));
    assert.ok(!JSON.stringify(body.messages).includes(LOAD_TOOLS), 'load_tools 的调用不留');
    assert.ok(!JSON.stringify(body.messages).includes('tool_reference'), 'tool_reference 不留');
    assert.equal(body.messages[1].content.find((b) => b.type === 'text')?.text, '我先把复盘工具装上。', '那条 assistant 里的话还在');
    assert.ok(!body.system.some((b) => b.text.startsWith('可装载的工具')));
  });
}

test('② 非流式 chat()（含 Batch 的请求体）不收起：调用方没有装载循环', async () => {
  const p = directClaude();
  const { params } = p._buildChatParams([SYSTEM, USER, LOAD_CALL, LOAD_RESULT], { tools: TOOLS });
  assert.deepEqual(params.tools.map((t) => t.name), ['create_task', 'generate_review', 'show_snapshot']);
  assert.ok(!JSON.stringify(params).includes('defer'));
  assert.ok(!JSON.stringify(params.messages).includes(LOAD_TOOLS));
});

// ── ③ OpenAI / 百炼：剥标 ───────────────────────────────────────────────────

test('③ OpenAI：剥标、不发 load_tools、历史里 load_tools 那一对丢掉、索引不进 system', async () => {
  O.queue.push({ text: 'ok' });
  await drain(openai().chatStream([SYSTEM, USER, LOAD_CALL, LOAD_RESULT, REVIEW_CALL, REVIEW_RESULT], { tools: [...TOOLS, loadToolsDefinition(['generate_review'])] }));
  const body = lastBody(O);
  assert.deepEqual(body.tools.map((t) => t.function.name), ['create_task', 'generate_review', 'show_snapshot']);
  assert.ok(noMarkLeft(body));
  const text = JSON.stringify(body.messages);
  assert.ok(!text.includes(LOAD_TOOLS) && !text.includes('toolu_load') && !text.includes('tool_reference'));
  assert.ok(body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'toolu_review'), '别的工具结果照留');
  assert.ok(!body.messages[0].content.includes('可装载的工具'));
});

test('③ 百炼（OpenAI 兼容）走同一套转换：剥标、不带 load_tools', async () => {
  O.queue.push({ text: 'ok' });
  const p = new BailianProvider({ apiKey: 'test-key-not-real', baseURL: O.url, model: 'qwen4-max' });
  await drain(p.chatStream([SYSTEM, USER, LOAD_CALL, LOAD_RESULT], { tools: TOOLS }));
  const body = lastBody(O);
  assert.ok(noMarkLeft(body));
  assert.ok(!JSON.stringify(body).includes(LOAD_TOOLS));
});

// ── ④ 同一轮里 Claude 与 OpenAI 交替（router 的回退按每次调用判）──────────────

test('④ 同一轮：Claude 收起 → 下一跳 Claude 失手回退到 OpenAI（剥标、丢那一对）→ 再下一跳回到 Claude（照收、引用照留）', async () => {
  const anthropic = directClaude();
  const oa = openai();
  const r = await quiet(() => { const x = new LLMRouter({}); x.providers = { anthropic, openai: oa }; x.primaryChat = 'anthropic'; return x; });
  const opts = { tools: TOOLS, thinking: true, cacheConversation: true };

  // 第 1 跳：Claude，模型先装载
  A.queue.push({ tool: LOAD_TOOLS, id: 'toolu_load', input: { names: ['generate_review'] } });
  const a1 = A.bodies.length;
  const hop1 = await drain(r.chatStream([SYSTEM, USER], opts));
  assert.equal(hop1.find((c) => c.type === 'tool_call')?.toolCall.name, LOAD_TOOLS);
  assert.equal(byName(A.bodies[a1].body.tools).generate_review.defer_loading, true);

  // 第 2 跳：Claude 400 → OpenAI 接手
  A.queue.push({ status: 400 });
  O.queue.push({ tool: 'generate_review', id: 'call_review', input: { period_type: 'weekly' } });
  const o2 = O.bodies.length;
  const hop2 = await drain(r.chatStream([SYSTEM, USER, LOAD_CALL, LOAD_RESULT], opts));
  assert.equal(hop2.find((c) => c.type === 'tool_call')?.toolCall.name, 'generate_review');
  const ob = O.bodies[o2].body;
  assert.ok(noMarkLeft(ob));
  assert.ok(!JSON.stringify(ob).includes(LOAD_TOOLS), 'OpenAI 这一跳看不见 load_tools');
  assert.ok(!JSON.stringify(ob.messages).includes('tool_reference'));

  // 第 3 跳：回到 Claude，历史里那一对还在、引用原样
  A.queue.push({ text: '这周你完成了 5 件事。' });
  const a3 = A.bodies.length;
  const history = [SYSTEM, USER, LOAD_CALL, LOAD_RESULT,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_review', name: 'generate_review', input: { period_type: 'weekly' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_review', content: '{"success":true}' }] }];
  const hop3 = await drain(r.chatStream(history, opts));
  assert.ok(hop3.some((c) => c.type === 'text'));
  const ab = A.bodies[a3].body;
  assert.equal(byName(ab.tools).show_snapshot.defer_loading, true);
  assert.deepEqual(ab.messages[2].content[0].content.map((b) => b.type), ['tool_reference']);
  assert.ok(noMarkLeft(ab));
});

// ── ⑤ 被点名的那件不收 ──────────────────────────────────────────────────────

test('⑤ toolChoice 点名 generate_review（Sonnet 5.5 软化成 auto）：它不收，别的照收，load_tools 的取值不变', async () => {
  A.queue.push({ tool: 'generate_review', input: { period_type: 'weekly' } });
  const out = await drain(directClaude().chatStream([SYSTEM, USER], { tools: TOOLS, toolChoice: { tool: 'generate_review' } }));
  assert.ok(out.some((c) => c.type === 'tool_choice_softened'));
  const body = lastBody(A);
  const t = byName(body.tools);
  assert.equal(t.generate_review.defer_loading, undefined, '点名的那件常驻');
  assert.equal(t.show_snapshot.defer_loading, true);
  assert.deepEqual(t[LOAD_TOOLS].input_schema.properties.names.items.enum, ['generate_review', 'show_snapshot'], '声明字节稳：点名不改它');
  assert.deepEqual(body.tool_choice, { type: 'auto' });
});

test('⑤ 后面几跳没有 toolChoice、带着 forcedTool：照旧不收；历史里指向它的 tool_reference 换成一句话', async () => {
  A.queue.push({ text: 'ok' });
  await drain(directClaude().chatStream([SYSTEM, USER, LOAD_CALL, LOAD_RESULT], { tools: TOOLS, forcedTool: 'generate_review' }));
  const body = lastBody(A);
  const t = byName(body.tools);
  assert.equal(t.generate_review.defer_loading, undefined);
  assert.equal(t.show_snapshot.defer_loading, true);
  const inner = body.messages[2].content[0].content;
  assert.equal(inner[0].type, 'text');
  assert.match(inner[0].text, /generate_review/);
});

test('⑤ 点名的就是唯一打标的那件：一件都没收起 → 不加 load_tools、索引块不渲染', async () => {
  A.queue.push({ text: 'ok' });
  const tools = TOOLS.map((x) => (x.name === 'show_snapshot' ? { ...x, defer: undefined } : x));
  await drain(directClaude().chatStream([SYSTEM, USER], { tools, toolChoice: { tool: 'generate_review' } }));
  const body = lastBody(A);
  assert.ok(!body.tools.some((x) => x.name === LOAD_TOOLS));
  assert.ok(!JSON.stringify(body.tools).includes('defer'));
  assert.ok(!body.system.some((b) => b.text.startsWith('可装载的工具')));
});

// ── 纯函数 ──────────────────────────────────────────────────────────────────

test('模型单子：5 系与 4.5 起点名的收，Sonnet 4.5、3.x、别家不收', () => {
  for (const m of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-sonnet-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-5-20251101', 'claude-sonnet-4-6']) {
    assert.equal(supportsToolDefer(m), true, m);
  }
  for (const m of ['claude-sonnet-4-5', 'claude-3-5-sonnet-20241022', 'gpt-6-sol', 'qwen4-max', '', null]) {
    assert.equal(supportsToolDefer(m), false, String(m));
  }
});

test('灰度 TOOL_DEFER_USERS：空＝谁都不开；id / 邮箱 / * / beta 与别的名单同一写法', () => {
  const u = { id: 'u1', email: 'a@example.com' };
  assert.equal(toolDeferFor(u, {}), false);
  assert.equal(toolDeferFor(u, { TOOL_DEFER_USERS: '' }), false);
  assert.equal(toolDeferFor(u, { TOOL_DEFER_USERS: 'u2, U1' }), true);
  assert.equal(toolDeferFor(u, { TOOL_DEFER_USERS: 'a@example.com' }), true);
  assert.equal(toolDeferFor(u, { TOOL_DEFER_USERS: '*' }), true);
  assert.equal(toolDeferFor(null, { TOOL_DEFER_USERS: '*' }), false);
  assert.equal(toolDeferFor({ id: 'u3' }, { TOOL_DEFER_USERS: 'beta' }, { isBeta: (id) => id === 'u3' }), true);
  assert.equal(toolDeferFor({ id: 'u4' }, { TOOL_DEFER_USERS: 'beta' }, { isBeta: () => false }), false);
});

test('deferToolList：带 cache_control 的、服务端工具不收；调用方自带 load_tools 不重复加', () => {
  const tools = [
    { name: 'a', input_schema: schema },
    { name: 'b', input_schema: schema, cache_control: { type: 'ephemeral' } },
    { name: 'web_search', type: 'web_search_20250305' },
    { name: 'c', input_schema: schema },
  ];
  const { tools: out, deferred } = deferToolList(tools, new Set(['b', 'web_search', 'c']));
  assert.deepEqual(deferred, ['c']);
  assert.equal(out.filter((t) => t.name === LOAD_TOOLS).length, 1);
  const again = deferToolList([...tools, loadToolsDefinition(['c'])], new Set(['c']));
  assert.equal(again.tools.filter((t) => t.name === LOAD_TOOLS).length, 1);
  assert.deepEqual(deferToolList(tools, new Set()).deferred, []);
});

test('withoutToolDefer：没有可改的原样回同一个数组；只剩思考块的 assistant 整条不要；OpenAI 形状也认', () => {
  const plain = [SYSTEM, USER, REVIEW_CALL, REVIEW_RESULT];
  assert.equal(withoutToolDefer(plain), plain);
  const thinkingOnly = [USER,
    { role: 'assistant', content: [{ type: 'thinking', thinking: '想', signature: 's' }, { type: 'tool_use', id: 't1', name: LOAD_TOOLS, input: { names: ['x'] } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: toolReferenceContent(['x']) }] },
    REVIEW_CALL, REVIEW_RESULT];
  assert.deepEqual(withoutToolDefer(thinkingOnly), [USER, REVIEW_CALL, REVIEW_RESULT]);
  const oa = [USER,
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: LOAD_TOOLS, arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '[]' },
    { role: 'assistant', content: 'done' }];
  assert.deepEqual(withoutToolDefer(oa), [USER, { role: 'assistant', content: 'done' }]);
});

test('sanitizeToolReferences：只留指向这次收起了的；这次没有的工具说「没有」', () => {
  const msgs = [USER, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: toolReferenceContent(['kept', 'loaded_already', 'gone']) }] }];
  const out = sanitizeToolReferences(msgs, { deferred: new Set(['kept']), available: new Set(['kept', 'loaded_already']) });
  const inner = out[1].content[0].content;
  assert.deepEqual(inner[0], { type: 'tool_reference', tool_name: 'kept' });
  assert.match(inner[1].text, /loaded_already/);
  assert.match(inner[2].text, /not available: gone/);
  assert.equal(sanitizeToolReferences([USER], { deferred: new Set(), available: new Set() }).length, 1);
  assert.equal(isToolReferenceContent(toolReferenceContent(['a'])), true);
  assert.equal(isToolReferenceContent([{ type: 'text', text: 'x' }]), false);
});

test('运行时适配器（stream.mjs）把 defer 与 deferIndex 带下去，别的键照旧不带', () => {
  const tools = toRouterTools([{ name: 'a', description: 'd', input_schema: schema, defer: true, scope: 'x' }, { name: 'b', input_schema: schema }]);
  assert.deepEqual(tools[0], { name: 'a', description: 'd', input_schema: schema, defer: true });
  assert.equal('defer' in tools[1], false);
  const msgs = toRouterMessages({ system: [{ text: 's', cache: true }, { text: 'idx', deferIndex: true }], messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(msgs[0]._blocks, [{ text: 's', cache: true }, { text: 'idx', deferIndex: true }]);
});

test('公开面：编排层要用的几件从 @gedo/kernel/llm 拿得到', () => {
  for (const k of ['LOAD_TOOLS', 'DEFER_MARK', 'toolReferenceContent', 'isToolReferenceContent', 'toolDeferFor', 'supportsToolDefer']) assert.ok(k in llm, k);
});
