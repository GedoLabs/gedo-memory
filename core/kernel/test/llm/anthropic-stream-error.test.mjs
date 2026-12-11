// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * anthropic.provider 的 chatStream：上游写了半句之后报错（SSE `event: error`）——不管消费方读得快还是慢，都要吐 { type: 'error' }、
 * 不吐 done（11-16 runtime 车道查到：SDK 迭代器只把错交给正在等的读者，慢消费者会把半句当成正常答完）。假端点不出网。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AnthropicProvider } from '../../llm/anthropic.provider.mjs';

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } }));
    res.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '写了半句' } }));
    setTimeout(() => { res.write(sse('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })); res.end(); }, 5);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(() => server.close());

const provider = () => new AnthropicProvider({ apiKey: 'test-key-not-real', baseURL: `http://127.0.0.1:${server.address().port}`, model: 'claude-sonnet-5-5' });

async function run(delayMs) {
  const types = [];
  const saved = console.error; console.error = () => {};
  try {
    for await (const c of provider().chatStream([{ role: 'user', content: 'hi' }], {})) {
      types.push(c.type);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    }
  } finally { console.error = saved; }
  return types.filter((t) => t !== 'activity');
}

test('读得快：半句之后吐 error、不吐 done', async () => {
  const t = await run(0);
  assert.deepEqual(t.filter((x) => x === 'text' || x === 'error' || x === 'done'), ['text', 'error']);
});

test('读得慢（两块之间等 50ms）：同样吐 error、不吐 done', async () => {
  const t = await run(50);
  assert.deepEqual(t.filter((x) => x === 'text' || x === 'error' || x === 'done'), ['text', 'error']);
});
