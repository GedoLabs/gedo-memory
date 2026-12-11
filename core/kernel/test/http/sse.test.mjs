// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * SSE 出口与连接账本。老家：test/http/sse.test.mjs（type 判别字段）；beginSSE 旧树没单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeRes } from './_helpers.mjs';

process.env.CORS_ORIGIN = 'https://app.example';
const { sendSSE, beginSSE, activeSseConns } = await import('../../http/sse.mjs');

test('sendSSE 帧格式：event 行 + data 行 + 空行；对象载荷末尾追加 type = event（v2 C1）', () => {
  const res = fakeRes();
  sendSSE(res, 'thinking', { thinking: 'x' });
  assert.equal(res.body, 'event: thinking\ndata: {"thinking":"x","type":"thinking"}\n\n');
});

test('event 名是唯一判别源：载荷自带的 type 被覆盖；非对象载荷（串 / 数组 / null）原样写出', () => {
  const res = fakeRes();
  sendSSE(res, 'done', { type: 'bogus', conversation_id: 'c' });
  assert.equal(JSON.parse(res.body.split('data: ')[1]).type, 'done');
  const raw = fakeRes();
  sendSSE(raw, 'raw', 'plain');
  sendSSE(raw, 'list', [1, 2]);
  sendSSE(raw, 'nil', null);
  assert.equal(raw.body, 'event: raw\ndata: "plain"\n\nevent: list\ndata: [1,2]\n\nevent: nil\ndata: null\n\n');
});

test('已结束 / 已销毁的连接不写；write 抛了也吞掉（客户端走了不该把回合带下去）', () => {
  const ended = fakeRes(); ended.writableEnded = true;
  sendSSE(ended, 'text', { text: 'x' });
  assert.equal(ended.body, '');
  const gone = fakeRes(); gone.destroyed = true;
  sendSSE(gone, 'text', { text: 'x' });
  assert.equal(gone.body, '');
  const throwing = fakeRes(); throwing.write = () => { throw new Error('EPIPE'); };
  assert.doesNotThrow(() => sendSSE(throwing, 'text', { text: 'x' }));
});

test('beginSSE：200 + SSE 头（含 CORS 回显）、立刻刷出 `: open` 注释帧、登进连接账本、close 时销账', () => {
  const req = { headers: { origin: 'https://app.example' } };
  const res = fakeRes(req);
  const before = activeSseConns.size;
  beginSSE(req, res);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^text\/event-stream/);
  assert.ok(String(res.headers['cache-control']).includes('no-transform'));
  assert.equal(res.headers['x-accel-buffering'], 'no');
  assert.equal(res.headers['access-control-allow-origin'], 'https://app.example');
  assert.equal(res.body, ': open\n\n');
  assert.equal(res.flushed, 1, '头要立刻刷出去，不等 15s 的全局 ping');
  assert.equal(activeSseConns.has(res), true);
  assert.equal(activeSseConns.size, before + 1);
  res.emit('close');
  assert.equal(activeSseConns.has(res), false);
  assert.equal(activeSseConns.size, before);
});

test('beginSSE：第一帧 write 抛（客户端已走）也不炸，仍登账、close 仍销账', () => {
  const res = fakeRes({ headers: {} });
  res.write = () => { throw new Error('EPIPE'); };
  assert.doesNotThrow(() => beginSSE({ headers: {} }, res));
  assert.equal(activeSseConns.has(res), true);
  res.emit('close');
  assert.equal(activeSseConns.has(res), false);
});
