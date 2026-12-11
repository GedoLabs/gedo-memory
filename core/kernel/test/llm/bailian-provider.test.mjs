// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 百炼 provider（区域兜底车道，11-24）：缺省端点是新加坡、主力模型 qwen4-max、请求体按百炼 OpenAI 兼容接口的写法拼（对着 2026-11 的文档）。
 * 不出网：把 SDK 的 chat.completions.create 换成记录请求体的假函数。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { BailianProvider, DEFAULT_BASE_URL, DEFAULT_MODEL, createStreamThinkFilter } from '../../llm/bailian.provider.mjs';

/** 临时改环境变量跑 fn；fn 是 async 时等它跑完再还原（否则还原会抢在 await 之后的代码前面）。 */
function withEnv(patch, fn) {
  const before = {};
  for (const k of Object.keys(patch)) { before[k] = process.env[k]; if (patch[k] == null) delete process.env[k]; else process.env[k] = patch[k]; }
  const restore = () => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  let out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(restore);
  restore();
  return out;
}

function capture(provider) {
  const sent = [];
  provider.client = {
    chat: {
      completions: {
        async create(params) {
          sent.push(params);
          if (params.stream) {
            return (async function* () { yield { choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] }; })();
          }
          return { choices: [{ message: { content: '<think>想一想</think>好的' }, finish_reason: 'stop' }] };
        },
      },
    },
  };
  return sent;
}

const IMAGE_MSG = [{ role: 'user', content: [{ type: 'text', text: '这是什么' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }];

test('缺省端点是新加坡共享域名，不是北京；BAILIAN_BASE_URL 给业务空间专属域名时用它', () => {
  withEnv({ BAILIAN_BASE_URL: null, BAILIAN_VISION: null }, () => {
    const p = new BailianProvider({ apiKey: 'sk-test' });
    assert.equal(DEFAULT_BASE_URL, 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1');
    assert.equal(p.client.baseURL, DEFAULT_BASE_URL);
    assert.ok(!String(p.client.baseURL).includes('dashscope.aliyuncs.com/'), '不落到北京地域');
  });
  withEnv({ BAILIAN_BASE_URL: 'https://ws-example.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1' }, () => {
    assert.equal(new BailianProvider({ apiKey: 'sk-test' }).client.baseURL, 'https://ws-example.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1');
  });
});

test('主力模型缺省 qwen4-max；BAILIAN_MODEL 可改', () => {
  withEnv({ BAILIAN_MODEL: null }, () => {
    assert.equal(DEFAULT_MODEL, 'qwen4-max');
    assert.equal(new BailianProvider({ apiKey: 'sk-test' }).describe().model, 'qwen4-max');
  });
  withEnv({ BAILIAN_MODEL: 'qwen3.8-flash' }, () => assert.equal(new BailianProvider({ apiKey: 'sk-test' }).describe().model, 'qwen3.8-flash'));
});

test('缺省认图（主力模型自己认图）；BAILIAN_VISION=false 时不认', () => {
  withEnv({ BAILIAN_VISION: null }, () => assert.equal(new BailianProvider({ apiKey: 'sk-test' }).supportsVision(), true));
  withEnv({ BAILIAN_VISION: 'false' }, () => assert.equal(new BailianProvider({ apiKey: 'sk-test' }).supportsVision(), false));
});

test('每次请求都带 enable_thinking:false（非流式、流式、JSON 都是；不发 reasoning_effort）；输出剥掉思考段；调用方可覆盖', async () => {
  const p = new BailianProvider({ apiKey: 'sk-test' });
  const sent = capture(p);
  const res = await p.chat([{ role: 'user', content: 'hi' }], { json: true });
  assert.equal(sent[0].enable_thinking, false);
  assert.equal(sent[0].reasoning_effort, undefined);
  assert.deepEqual(sent[0].response_format, { type: 'json_object' });
  assert.equal(res.content, '好的');
  await p.chat([{ role: 'user', content: 'hi' }], {});
  assert.equal(sent[1].enable_thinking, false, '普通对话也关：开着思考时多轮要回传 reasoning_content');
  for await (const _ of p.chatStream([{ role: 'user', content: 'hi' }], {})) { /* 读完 */ }
  assert.equal(sent[2].enable_thinking, false, '流式也关');
  await p.chat([{ role: 'user', content: 'hi' }], { extraParams: { enable_thinking: true } });
  assert.equal(sent[3].enable_thinking, true, '调用方显式要思考时可以覆盖');
});

test('带图：缺省不换模型（qwen4-max 自己认图）；设了 BAILIAN_VISION_MODEL 才换，流式同样', async () => {
  await withEnv({ BAILIAN_VISION_MODEL: null, BAILIAN_MODEL: null }, async () => {
    const p = new BailianProvider({ apiKey: 'sk-test' });
    const sent = capture(p);
    await p.chat(IMAGE_MSG, {});
    assert.equal(sent[0].model, 'qwen4-max');
    for await (const _ of p.chatStream(IMAGE_MSG, {})) { /* 读完 */ }
    assert.equal(sent[1].model, 'qwen4-max');
  });
  await withEnv({ BAILIAN_VISION_MODEL: 'qwen3-vl-plus' }, async () => {
    const p = new BailianProvider({ apiKey: 'sk-test' });
    const sent = capture(p);
    await p.chat(IMAGE_MSG, {});
    for await (const _ of p.chatStream(IMAGE_MSG, {})) { /* 读完 */ }
    assert.deepEqual(sent.map((x) => x.model), ['qwen3-vl-plus', 'qwen3-vl-plus']);
  });
});

test("tool_choice：'any'（必须调一个工具）降成 'auto'——Qwen 不支持 required；指定工具照旧", async () => {
  const p = new BailianProvider({ apiKey: 'sk-test' });
  const sent = capture(p);
  const tools = [{ name: 'add_task', description: 'x', input_schema: { type: 'object', properties: {} } }];
  await p.chat([{ role: 'user', content: 'hi' }], { tools, toolChoice: 'any' });
  assert.equal(sent[0].tool_choice, 'auto');
  for await (const _ of p.chatStream([{ role: 'user', content: 'hi' }], { tools, toolChoice: 'any' })) { /* 读完 */ }
  assert.equal(sent[1].tool_choice, 'auto');
  for await (const _ of p.chatStream([{ role: 'user', content: 'hi' }], { tools, toolChoice: { tool: 'add_task' } })) { /* 读完 */ }
  assert.deepEqual(sent[2].tool_choice, { type: 'function', function: { name: 'add_task' } });
});

test('流式的思考段过滤：跨 chunk 删 <think>…</think>，不吃 chunk 边上的空格（逐 chunk trim 会把英文粘成一串）', () => {
  const f = createStreamThinkFilter();
  assert.deepEqual(['The', ' to-do', ' has been', ' added. '].map((t) => f(t)), ['The', ' to-do', ' has been', ' added. ']);
  const g = createStreamThinkFilter();
  assert.deepEqual(['Hi <think>plan', ' still thinking', ' more</think> there', ' friend'].map((t) => g(t)), ['Hi ', '', ' there', ' friend']);
});

test('流式：provider 吐出来的正文 chunk 原样拼回（空格不丢），整段思考的 chunk 不往外吐', async () => {
  const p = new BailianProvider({ apiKey: 'sk-test' });
  const pieces = ['<think>x</think>', 'The', ' to-do', ' has been added.'];
  p.client = { chat: { completions: { async create() {
    return (async function* () { for (const t of pieces) yield { choices: [{ delta: { content: t }, finish_reason: null }] }; yield { choices: [{ delta: {}, finish_reason: 'stop' }] }; })();
  } } } };
  const texts = [];
  for await (const ev of p.chatStream([{ role: 'user', content: 'hi' }], {})) if (ev.type === 'text') texts.push(ev.text);
  assert.equal(texts.join(''), 'The to-do has been added.');
  assert.ok(!texts.includes(''), '空 chunk 不往外吐');
});
