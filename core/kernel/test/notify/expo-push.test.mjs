// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isExpoPushToken, chunk, buildPushRequest, sendPushMessages, getPushReceipts, CHUNK_SIZE, RECEIPT_CHUNK_SIZE,
} from '../../notify/expo-push.client.mjs';

// Expo Push HTTP 客户端的请求构造与分片。fetch 可注入——这里全是假实现，零网络；红线：token 不进日志，这里也不打印。

/** 假 fetch：记每次请求（url / init / 解开的 body），按队列回预设响应；队列只剩一个就一直回它。响应可以是 (第几次) => 响应。 */
function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = responses.length > 1 ? responses.shift() : responses[0];
    const res = typeof r === 'function' ? r(calls.length) : r;
    return { status: res.status, ok: res.status >= 200 && res.status < 300, json: async () => res.json };
  };
  fn.calls = calls;
  return fn;
}

const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';

test('isExpoPushToken：只认 ExponentPushToken[…] / ExpoPushToken[…] 的字符串', () => {
  assert.equal(isExpoPushToken('ExponentPushToken[abc-123]'), true);
  assert.equal(isExpoPushToken('ExpoPushToken[abc]'), true);
  for (const bad of ['ExponentPushToken[]', 'exponentpushtoken[abc]', 'ExponentPushToken', 'abc', '', null, undefined, 42, { token: 'ExponentPushToken[x]' }]) {
    assert.equal(isExpoPushToken(bad), false, String(bad));
  }
});

test('chunk：按上限切片、顺序不变、空数组为空；上限常量 100 / 1000', () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 3), []);
  assert.deepEqual(chunk([1], 100), [[1]]);
  assert.deepEqual(chunk([1, 2], 2), [[1, 2]]);
  assert.equal(CHUNK_SIZE, 100);
  assert.equal(RECEIPT_CHUNK_SIZE, 1000);
});

test('请求构造：POST、JSON 头与体；只有设了 EXPO_ACCESS_TOKEN 才带 Bearer；不读别的环境变量', () => {
  const plain = buildPushRequest([{ to: 'x' }], {});
  assert.equal(plain.method, 'POST');
  assert.deepEqual(plain.headers, { 'content-type': 'application/json', accept: 'application/json' });
  assert.equal(plain.body, '[{"to":"x"}]');
  const withToken = buildPushRequest({ ids: ['a'] }, { EXPO_ACCESS_TOKEN: 'secret-1', HTTPS_PROXY: 'http://nope' });
  assert.equal(withToken.headers.authorization, 'Bearer secret-1');
  assert.equal(withToken.body, '{"ids":["a"]}');
  assert.equal(buildPushRequest({}, { EXPO_ACCESS_TOKEN: '' }).headers.authorization, undefined);
});

test('sendPushMessages：≤100 条一请求，250 条切成 100/100/50，ticket 按序拼回、与消息等长；空数组不发请求', async () => {
  const messages = Array.from({ length: 250 }, (_, i) => ({ to: `ExponentPushToken[t${i}]`, title: 'x' }));
  const fetchImpl = fakeFetch([(n) => ({ status: 200, json: { data: fetchImpl.calls[n - 1].body.map((m) => ({ status: 'ok', id: `tk-${m.to}` })) } })]);
  const tickets = await sendPushMessages(messages, { fetchImpl });
  assert.equal(fetchImpl.calls.length, 3);
  assert.deepEqual(fetchImpl.calls.map((c) => c.body.length), [100, 100, 50]);
  for (const c of fetchImpl.calls) {
    assert.equal(c.url, SEND_URL);
    assert.equal(c.init.method, 'POST');
    assert.equal(c.init.headers['content-type'], 'application/json');
    assert.equal(c.init.dispatcher, undefined);                 // 没配 EXPO_PUSH_PROXY_URL 就不建代理
  }
  assert.equal(fetchImpl.calls[2].body[0].to, 'ExponentPushToken[t200]');
  assert.equal(tickets.length, 250);
  assert.equal(tickets[0].id, 'tk-ExponentPushToken[t0]');
  assert.equal(tickets[99].id, 'tk-ExponentPushToken[t99]');
  assert.equal(tickets[100].id, 'tk-ExponentPushToken[t100]');
  assert.equal(tickets[249].id, 'tk-ExponentPushToken[t249]');

  const none = fakeFetch([{ status: 200, json: { data: [] } }]);
  assert.deepEqual(await sendPushMessages([], { fetchImpl: none }), []);
  assert.equal(none.calls.length, 0);
  // 回包没有 data 也不炸（拼回空）
  const odd = fakeFetch([{ status: 200, json: {} }]);
  assert.deepEqual(await sendPushMessages([{ to: 'ExponentPushToken[a]' }], { fetchImpl: odd }), []);
});

test('getPushReceipts：≤1000 个 id 一请求，1500 个切成 1000/500，回执合成一张表', async () => {
  const ids = Array.from({ length: 1500 }, (_, i) => `tk-${i}`);
  const fetchImpl = fakeFetch([(n) => ({ status: 200, json: { data: Object.fromEntries(fetchImpl.calls[n - 1].body.ids.map((id) => [id, { status: 'ok' }])) } })]);
  const receipts = await getPushReceipts(ids, { fetchImpl });
  assert.equal(fetchImpl.calls.length, 2);
  assert.deepEqual(fetchImpl.calls.map((c) => c.body.ids.length), [1000, 500]);
  assert.ok(fetchImpl.calls.every((c) => c.url === RECEIPTS_URL && Object.keys(c.body).join() === 'ids'));
  assert.equal(Object.keys(receipts).length, 1500);
  assert.deepEqual(receipts['tk-0'], { status: 'ok' });
  assert.deepEqual(receipts['tk-1499'], { status: 'ok' });
  const none = fakeFetch([{ status: 200, json: { data: {} } }]);
  assert.deepEqual(await getPushReceipts([], { fetchImpl: none }), {});
  assert.equal(none.calls.length, 0);
});

test('重试：5xx / 429 退避后重发同一请求体，第三次成功；回包 4xx 抛的错带上 Expo 的 errors（旧树连 4xx 也重试满 3 次——搬入不改语义）', async () => {
  const after500 = fakeFetch([{ status: 500, json: {} }, { status: 200, json: { data: [{ status: 'ok', id: 'a' }] } }]);
  assert.deepEqual(await sendPushMessages([{ to: 'ExponentPushToken[a]' }], { fetchImpl: after500 }), [{ status: 'ok', id: 'a' }]);
  assert.equal(after500.calls.length, 2);
  assert.equal(after500.calls[0].init.body, after500.calls[1].init.body);

  const after429 = fakeFetch([{ status: 429, json: {} }, { status: 200, json: { data: [{ status: 'ok', id: 'b' }] } }]);
  assert.deepEqual(await sendPushMessages([{ to: 'ExponentPushToken[b]' }], { fetchImpl: after429 }), [{ status: 'ok', id: 'b' }]);
  assert.equal(after429.calls.length, 2);

  const bad = fakeFetch([{ status: 400, json: { errors: [{ code: 'VALIDATION_ERROR', message: 'bad to' }] } }]);
  await assert.rejects(sendPushMessages([{ to: 'nope' }], { fetchImpl: bad }), /expo push HTTP 400: .*VALIDATION_ERROR/);
  assert.equal(bad.calls.length, 3);
});
