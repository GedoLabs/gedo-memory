// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 进程内限流桶：十三个桶各自的 burst 与回充节奏（与 rate-limit.mjs 顶部注释逐条对应）。时间用 node:test 的 Date 假钟推。
 * 旧树没有这些桶的单测（路由测试都把 *RateAllow 换成 () => true）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as RL from '../../http/rate-limit.mjs';

// [函数名, burst, 回充 1 个要的毫秒]——改桶先改这张表
const TABLE = [
  ['personaRateAllow', 20, 3_000],
  ['emailCodeRateAllow', 8, 5 * 60_000],
  ['voiceTranscribeAllow', 40, 5_000],
  ['ttsAllow', 120, 1_000],
  ['watchCodeRateAllow', 5, 2 * 60_000],
  ['watchPollRateAllow', 200, 1_000],
  ['widgetTokenRateAllow', 10, 144 * 60_000],
  ['oauthRateAllow', 60, 1_000],
  ['oauthRegisterRateAllow', 10, 6 * 60_000],
  ['a2aPushRateAllow', 120, 500],
  ['inboundFormIpAllow', 5, 12 * 60_000],
  ['inboundFormEmailAllow', 3, 8 * 60 * 60_000],
  ['memoryWriteAllow', 120, 60_000],
];

test('十三个桶都导出了，表里一个不漏', () => {
  const exported = Object.keys(RL).filter((k) => typeof RL[k] === 'function').sort();
  assert.deepEqual(exported, TABLE.map(([n]) => n).sort());
});

for (const [name, cap, refillMs] of TABLE) {
  test(`${name}：burst ${cap}，每 ${refillMs}ms 回充 1 个，回满封顶，key 之间互不影响`, (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const allow = RL[name];
    const key = `${name}:k1`;
    for (let i = 0; i < cap; i++) assert.equal(allow(key), true, `第 ${i + 1} 次应放行`);
    assert.equal(allow(key), false, `第 ${cap + 1} 次应拒绝`);
    t.mock.timers.tick(refillMs - 1);
    assert.equal(allow(key), false, '窗口没到：还是拒');
    t.mock.timers.tick(1);
    assert.equal(allow(key), true, '到点回充 1 个');
    assert.equal(allow(key), false);
    t.mock.timers.tick(refillMs * 3);
    for (let i = 0; i < 3; i++) assert.equal(allow(key), true, `回充 3 个：第 ${i + 1} 个`);
    assert.equal(allow(key), false);
    t.mock.timers.tick(refillMs * cap * 5);
    for (let i = 0; i < cap; i++) assert.equal(allow(key), true, `久不来：回满到 ${cap}`);
    assert.equal(allow(key), false, '封顶：攒不出超过 burst 的额度');
    assert.equal(allow(`${name}:k2`), true, '别的 key 有自己的桶');
  });
}
