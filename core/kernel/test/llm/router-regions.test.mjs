// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 按所在地给外部车道换区域兜底车道（llm/regions.mjs + router 的 _regionPrimary / _gedoLane，11-24）：
 *   · 没配兜底车道（没有 BAILIAN_API_KEY）：什么都不换——不拦人；
 *   · 所在地不在 Anthropic / OpenAI 名单里：对话、流式、具名车道都换成 bailian，出错也不兜回外部车道；
 *   · 只有一家不支持（如 AF 只有 OpenAI 认）：主车道换成认它的那一家，Anthropic 那边的辅助车道换成 bailian；
 *   · 所在地不知道、或在名单里：照旧；bailian 不当外部车道出故障时所有人的备胎；
 *   · 自带密钥：那是这个人自己和那一家的合约，不换。
 * 不出网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { LLMRouter } from '../../llm/router.mjs';
import { SUPPORTED_REGIONS, laneAllowedIn, laneFamily } from '../../llm/regions.mjs';
import { registerKeyProvider } from '../../llm/key-provider.mjs';
import { setOutboundGuard } from '../../llm/outbound-guard.mjs';
import { runWithRequestContext, runAsUser, setRequestUser, currentRequestCountry, rememberAccessCountry, setRequestCountry } from '../../identity/request-user.mjs';

setOutboundGuard(() => {});
registerKeyProvider(null);

const quietLog = () => { const { log, error, warn } = console; console.log = () => {}; console.error = () => {}; console.warn = () => {}; return () => { console.log = log; console.error = error; console.warn = warn; }; };

function fakeProvider(name, { fail = false } = {}) {
  const calls = [];
  return {
    name, calls,
    describe: () => ({ provider: name, model: `${name}-model` }),
    supportsVision: () => true,
    async chat(messages, options) { calls.push('chat'); if (fail) throw new Error(`${name} down`); return { content: name }; },
    async *chatStream(messages, options) {
      calls.push('stream');
      if (fail) { yield { type: 'error', error: `${name} down` }; return; }
      yield { type: 'text', text: name }; yield { type: 'done' };
    },
  };
}

function routerWith(providers, primaryChat = 'anthropic') {
  const restore = quietLog();
  try { const r = new LLMRouter({}); r.providers = providers; r.primaryChat = primaryChat; return r; } finally { restore(); }
}

const at = (country, fn) => runWithRequestContext(fn, { country });
async function streamText(iter) { let t = ''; for await (const ev of iter) { if (ev.type === 'text') t += ev.text; if (ev.type === 'error') t += `!${ev.error}`; } return t; }

test('名单：两家都不认中国大陆、香港、澳门、俄罗斯；都认新加坡、日本、美国、台湾；阿富汗只有 OpenAI 认；属地跟着宗主国', () => {
  for (const c of ['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'CU', 'SY']) {
    assert.equal(SUPPORTED_REGIONS.anthropic.has(c), false, `anthropic ${c}`);
    assert.equal(SUPPORTED_REGIONS.openai.has(c), false, `openai ${c}`);
  }
  for (const c of ['SG', 'JP', 'US', 'TW', 'KR', 'GB', 'DE', 'MY']) {
    assert.ok(SUPPORTED_REGIONS.anthropic.has(c), `anthropic ${c}`);
    assert.ok(SUPPORTED_REGIONS.openai.has(c), `openai ${c}`);
  }
  assert.deepEqual(['AF', 'MM', 'YE'].map((c) => [SUPPORTED_REGIONS.anthropic.has(c), SUPPORTED_REGIONS.openai.has(c)]), [[false, true], [false, true], [false, true]]);
  for (const c of ['PR', 'GU', 'GI', 'RE', 'AW', 'GL']) assert.ok(SUPPORTED_REGIONS.anthropic.has(c) && SUPPORTED_REGIONS.openai.has(c), c);
});

test('laneFamily / laneAllowedIn：cheap 缺省算 OpenAI，指到别家就不算；所在地不知道一律可用；自有车道不受名单约束', () => {
  assert.equal(laneFamily('claude_fast'), 'anthropic');
  assert.equal(laneFamily('cheap', {}), 'openai');
  assert.equal(laneFamily('cheap', { CHEAP_BASE_URL: 'https://api.openai.com/v1' }), 'openai');
  assert.equal(laneFamily('cheap', { CHEAP_BASE_URL: 'http://vllm.internal:8000/v1' }), null);
  assert.equal(laneFamily('cheap', { CHEAP_BASE_URL: 'https://notopenai.com.example/v1' }), null);
  assert.equal(laneAllowedIn('anthropic', null), true);
  assert.equal(laneAllowedIn('anthropic', 'hk'), false);
  assert.equal(laneAllowedIn('bailian', 'CN'), true);
  assert.equal(laneAllowedIn('gedo', 'CN'), true);
});

test('请求上下文带所在地；批任务没记过这个人在哪时没有', () => {
  at('HK', () => {
    setRequestUser('u1');
    assert.equal(currentRequestCountry(), 'HK');
  });
  runAsUser('u1', () => assert.equal(currentRequestCountry(), null));
  assert.equal(currentRequestCountry(), null);
});

test('批任务按这个人最近一次的所在地换车道；通话的请求换成打电话的人在哪（11-26）', async () => {
  const anthropic = fakeProvider('anthropic');
  const bailian = fakeProvider('bailian');
  const r = routerWith({ anthropic, bailian });
  await at('HK', async () => { setRequestUser('rr-hk'); rememberAccessCountry('rr-hk'); });
  await runAsUser('rr-hk', async () => {
    assert.equal(r.getChatProvider(), bailian);
    assert.equal((await r.chat([{ role: 'user', content: 'hi' }])).content, 'bailian');
  });
  await runAsUser('rr-unknown', async () => assert.equal(r.getChatProvider(), anthropic));
  // talk-agent 从美国打回来，路由取到这一通后换成开通话那一刻的所在地
  await at('US', async () => {
    assert.equal(r.getChatProvider(), anthropic);
    setRequestCountry('MO');
    assert.equal(r.getChatProvider(), bailian);
  });
});

test('没配兜底车道：什么都不换（不拦人）', async () => {
  const anthropic = fakeProvider('anthropic');
  const openai = fakeProvider('openai');
  const r = routerWith({ anthropic, openai });
  await at('HK', async () => {
    assert.equal(r.getChatProvider(), anthropic);
    assert.equal((await r.chat([{ role: 'user', content: 'hi' }])).content, 'anthropic');
  });
  assert.equal(r.getStatus().region_fallback, null);
});

test('不支持地区：对话、流式、工具续轮都走 bailian；出错不兜回外部车道', async () => {
  const anthropic = fakeProvider('anthropic');
  const openai = fakeProvider('openai');
  const bailian = fakeProvider('bailian');
  const r = routerWith({ anthropic, openai, bailian });
  await at('CN', async () => {
    assert.equal(r.getChatProvider(), bailian);
    assert.equal((await r.chat([{ role: 'user', content: 'hi' }])).content, 'bailian');
    assert.equal(await streamText(r.chatStream([{ role: 'user', content: 'hi' }])), 'bailian');
  });
  assert.equal(anthropic.calls.length + openai.calls.length, 0);
  assert.equal(r.getStatus().region_fallback, 'bailian');

  const down = fakeProvider('bailian', { fail: true });
  const r2 = routerWith({ anthropic, openai, bailian: down });
  await at('MO', async () => {
    await assert.rejects(() => r2.chat([{ role: 'user', content: 'hi' }]), /bailian down/);
    assert.match(await streamText(r2.chatStream([{ role: 'user', content: 'hi' }])), /^!bailian down$/);
  });
  assert.equal(anthropic.calls.length + openai.calls.length, 0, '兜底车道出错也不兜回外部车道');
});

test('只有 Anthropic 不认的地区（AF）：对话换成 OpenAI；Anthropic 家的辅助车道换成 bailian，OpenAI 家的照旧', async () => {
  const anthropic = fakeProvider('anthropic');
  const openai = fakeProvider('openai');
  const bailian = fakeProvider('bailian');
  const cheap = fakeProvider('cheap');
  const claudeFast = fakeProvider('claude_fast');
  const r = routerWith({ anthropic, openai, bailian, cheap, claude_fast: claudeFast });
  await at('AF', async () => {
    assert.equal(r.getChatProvider(), openai);
    assert.equal(r._lane('claude_fast'), bailian);
    assert.equal(r._lane('anthropic'), bailian);
    assert.equal(r._lane('cheap'), cheap);
    assert.equal(r._lane('openai'), openai);
  });
  await at('HK', async () => {
    assert.equal(r._lane('cheap'), bailian);
    assert.equal(r._lane('claude_fast'), bailian);
    assert.equal(r._lane('gedo'), undefined, '自有车道不受名单约束（这里本来就没配）');
  });
});

test('支持地区与所在地不知道：照旧；bailian 不当外部车道出故障时的备胎', async () => {
  const anthropic = fakeProvider('anthropic', { fail: true });
  const openai = fakeProvider('openai');
  const bailian = fakeProvider('bailian');
  const r = routerWith({ anthropic, openai, bailian });
  await at('SG', async () => {
    assert.equal(r.getChatProvider(), anthropic);
    assert.deepEqual(r._buildFallbackChain(), ['openai']);
    assert.equal(await streamText(r.chatStream([{ role: 'user', content: 'hi' }])), 'openai');
  });
  await runAsUser('u1', async () => {
    assert.equal(r.getChatProvider(), anthropic);
    assert.deepEqual(r._buildFallbackChain(), ['openai']);
  });
  assert.equal(bailian.calls.length, 0);
});

test('自带密钥：按这个人自己的合约走，不按地区换', async () => {
  const ownAnthropic = fakeProvider('anthropic');
  registerKeyProvider({ peekScope: (uid) => (uid === 'u-own' ? { providers: { anthropic: ownAnthropic }, errors: {} } : null), async warm() { return null; } }, { by: 'test' });
  try {
    const bailian = fakeProvider('bailian');
    const r = routerWith({ anthropic: fakeProvider('anthropic'), bailian });
    await at('HK', async () => {
      setRequestUser('u-own');
      assert.equal(r.getChatProvider(), ownAnthropic);
      assert.equal(r._lane('anthropic'), ownAnthropic);
    });
  } finally {
    registerKeyProvider(null);
  }
});
