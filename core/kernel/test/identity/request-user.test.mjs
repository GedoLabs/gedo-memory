// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/request-user.mjs：「这次出站是替谁发的」——请求级用户上下文（AsyncLocalStorage）。
 * 钉住：请求外是 null、设置只在上下文里生效、异步派生看得见、两个并发请求互不串、runAsUser 嵌套后还原；
 * 所在地：通话的请求换得回打电话的人在哪，批任务用这个人最近一次的（11-26）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import requestUser, {
  currentRequestCountry, currentUserId, lastAccessCountry, rememberAccessCountry, runAsUser, runWithRequestContext,
  setAccessCountrySeed, setRequestCountry, setRequestUser,
} from '../../identity/request-user.mjs';

test('请求外：null；setRequestUser 在上下文外什么都不做', () => {
  assert.equal(currentUserId(), null);
  setRequestUser('ghost');
  assert.equal(currentUserId(), null);
  assert.equal(requestUser.currentUserId, currentUserId, '默认导出是同一组函数');
});

test('请求内：鉴权前 null，鉴权后是这个人，异步派生（定时器）仍看得见', async () => {
  await runWithRequestContext(async () => {
    assert.equal(currentUserId(), null);
    setRequestUser('u1');
    assert.equal(currentUserId(), 'u1');
    await sleep(1);
    assert.equal(currentUserId(), 'u1');
    await new Promise((resolve) => setTimeout(() => { assert.equal(currentUserId(), 'u1'); resolve(); }, 1));
    setRequestUser(null);
    assert.equal(currentUserId(), null);
  });
  assert.equal(currentUserId(), null);
});

test('两个并发请求各看各的（不用 enterWith，keep-alive 连接上不串）', async () => {
  const seen = { a: [], b: [] };
  await Promise.all([
    runWithRequestContext(async () => { setRequestUser('a'); await sleep(2); seen.a.push(currentUserId()); await sleep(2); seen.a.push(currentUserId()); }),
    runWithRequestContext(async () => { await sleep(1); setRequestUser('b'); seen.b.push(currentUserId()); await sleep(3); seen.b.push(currentUserId()); }),
  ]);
  assert.deepEqual(seen, { a: ['a', 'a'], b: ['b', 'b'] });
});

test('runAsUser：批任务里替某人跑；嵌套退出后还原；返回值透传', async () => {
  const r = await runWithRequestContext(async () => {
    setRequestUser('u1');
    const inner = await runAsUser('u2', async () => { await sleep(1); return currentUserId(); });
    assert.equal(inner, 'u2');
    assert.equal(currentUserId(), 'u1');
    assert.equal(runAsUser(undefined, () => currentUserId()), null);
    return 'done';
  });
  assert.equal(r, 'done');
  assert.equal(runAsUser('u3', () => currentUserId()), 'u3');
  assert.equal(currentUserId(), null);
});

// ── 所在地：通话换回打电话的人在哪；批任务用这个人最近一次的 ──

test('setRequestCountry：只在上下文里生效，认不出的码当 null', async () => {
  setRequestCountry('HK');
  assert.equal(currentRequestCountry(), null, '上下文外什么都不做');
  await runWithRequestContext(async () => {
    assert.equal(currentRequestCountry(), 'US');
    setRequestCountry('hk');
    await sleep(1);
    assert.equal(currentRequestCountry(), 'HK', '异步派生也看得见换过的');
    setRequestCountry('XX1');
    assert.equal(currentRequestCountry(), null);
    setRequestCountry(null);
    assert.equal(currentRequestCountry(), null);
  }, { country: 'US' });
});

test('批任务：用这个人最近一次登录态请求的所在地；没记过就是 null；后来的覆盖先前的', async () => {
  assert.equal(runAsUser('ru-none', () => currentRequestCountry()), null);
  await runWithRequestContext(async () => { setRequestUser('ru-1'); rememberAccessCountry('ru-1'); }, { country: 'HK' });
  assert.equal(runAsUser('ru-1', () => currentRequestCountry()), 'HK');
  assert.equal(lastAccessCountry('ru-1'), 'HK');
  await runWithRequestContext(async () => { rememberAccessCountry('ru-1'); }, { country: 'SG' });
  assert.equal(runAsUser('ru-1', () => currentRequestCountry()), 'SG');
  // 不知道所在地的请求（本地直连、XX）不抹掉记下的
  await runWithRequestContext(async () => { rememberAccessCountry('ru-1'); }, {});
  assert.equal(runAsUser('ru-1', () => currentRequestCountry()), 'SG');
  // 只有 setRequestUser、没有 rememberAccessCountry（令牌 PAT 那条）不记
  await runWithRequestContext(async () => { setRequestUser('ru-pat'); }, { country: 'MO' });
  assert.equal(runAsUser('ru-pat', () => currentRequestCountry()), null);
  assert.equal(lastAccessCountry(null), null);
});

test('批任务：本进程没见过的人看最近一次登录会话的国家（按建行时间取最新），内存里的优先', async (t) => {
  t.after(() => setAccessCountrySeed(null));
  let reads = 0;
  setAccessCountrySeed(() => {
    reads += 1;
    return [
      { user_id: 'rs-1', country: 'SG', created_at: '2026-11-01T00:00:00.000Z' },
      { user_id: 'rs-1', country: 'HK', created_at: '2026-11-20T00:00:00.000Z' },
      { user_id: 'rs-2', country: 'bad', created_at: '2026-11-20T00:00:00.000Z' },
      { user_id: null, country: 'JP', created_at: '2026-11-20T00:00:00.000Z' },
    ];
  });
  assert.equal(runAsUser('rs-1', () => currentRequestCountry()), 'HK');
  assert.equal(runAsUser('rs-2', () => currentRequestCountry()), null);
  assert.equal(runAsUser('rs-3', () => currentRequestCountry()), null);
  assert.equal(reads, 1, '一小时内只读一次');
  await runWithRequestContext(async () => { rememberAccessCountry('rs-1'); }, { country: 'JP' });
  assert.equal(runAsUser('rs-1', () => currentRequestCountry()), 'JP');

  setAccessCountrySeed(() => { throw new Error('store down'); });
  assert.equal(runAsUser('rs-4', () => currentRequestCountry()), null, '读不到就当不知道，不抛');
  setAccessCountrySeed(null);
  assert.equal(runAsUser('rs-5', () => currentRequestCountry()), null);
});
