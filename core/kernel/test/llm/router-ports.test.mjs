// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * router 的两个端口与同意闸：
 *   · registerKeyProvider：自带钥匙的 scope 怎么换车道（对话两家只用你的、辅助车道有就用、没登记 = 没钥匙）、warm 在出站入口被调、函数形式；
 *   · options.dialect 取代 personaDialect（personaDialect: true 单独给已经不起作用）；
 *   · setOutboundGuard：闸抛了 provider 一次都不被调。
 * 不出网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { LLMRouter } from '../../llm/router.mjs';
import { registerKeyProvider, keyProvider, keyProviderRegisteredBy, peekOwnKeyScope, warmOwnKeys } from '../../llm/key-provider.mjs';
import { setOutboundGuard } from '../../llm/outbound-guard.mjs';
import { runAsUser } from '../../identity/request-user.mjs';

setOutboundGuard(() => {});

const quietLog = () => { const { log, error, warn } = console; console.log = () => {}; console.error = () => {}; console.warn = () => {}; return () => { console.log = log; console.error = error; console.warn = warn; }; };

function fakeProvider(name, text = name) {
  const calls = [];
  return {
    name, calls,
    describe: () => ({ provider: name, model: `${name}-model` }),
    supportsVision: () => true,
    async chat(messages, options) { calls.push({ messages, options }); return { content: text }; },
    async *chatStream(messages, options) { calls.push({ messages, options }); yield { type: 'text', text }; yield { type: 'done' }; },
  };
}

function routerWith(providers, primaryChat = 'anthropic') {
  const restore = quietLog();
  try { const r = new LLMRouter({}); r.providers = providers; r.primaryChat = primaryChat; return r; } finally { restore(); }
}

async function collect(iter) { const out = []; for await (const ev of iter) out.push(ev); return out; }

test('没登记端口：peek / warm 都回 null，router 用自己的 provider', async () => {
  registerKeyProvider(null);
  assert.equal(keyProvider(), null);
  assert.equal(peekOwnKeyScope('u1'), null);
  assert.equal(await warmOwnKeys('u1'), null);
  const anthropic = fakeProvider('anthropic');
  const r = routerWith({ anthropic });
  await runAsUser('u1', async () => {
    assert.equal(r.getChatProvider(), anthropic);
    assert.equal(r._noProviderMessage(), 'No LLM provider available');
  });
});

test('对象形式（与 vault-port 的 llmKeys 同名）：出站入口先 warm；对话两家只用你的，辅助车道有就用没就用 Gedo 的', async () => {
  const ownAnthropic = fakeProvider('anthropic', 'own');
  const ownCheap = fakeProvider('cheap', 'own-cheap');
  const warmed = [];
  const scope = { providers: { anthropic: ownAnthropic, cheap: ownCheap }, errors: {} };
  registerKeyProvider({ peekScope: (uid) => (uid === 'u1' ? scope : null), async warm(uid) { warmed.push(uid); return uid === 'u1' ? scope : null; } }, { by: 'test' });
  assert.equal(keyProviderRegisteredBy(), 'test');
  const anthropic = fakeProvider('anthropic', 'gedo-key');
  const openai = fakeProvider('openai', 'gedo-openai');
  const cheap = fakeProvider('cheap', 'gedo-cheap');
  const claudeFast = fakeProvider('claude_fast', 'gedo-fast');
  const r = routerWith({ anthropic, openai, cheap, claude_fast: claudeFast });
  await runAsUser('u1', async () => {
    const out = await collect(r.chatStream([{ role: 'user', content: 'hi' }], {}));
    assert.deepEqual(warmed, ['u1']);
    assert.equal(out[0].text, 'own', 'the chat goes out on the user\'s own key');
    assert.equal(anthropic.calls.length, 0);
    assert.equal(r._lane('openai'), null, 'no own openai key → that vendor does not exist for this user');
    assert.equal(r._lane('cheap'), ownCheap);
    assert.equal(r._lane('claude_fast'), claudeFast, 'preferred lane falls back to Gedo\'s key');
    assert.equal(r.getProvider('gedo'), undefined);
  });
  // 别的人 / 没有请求上下文：照旧
  await runAsUser('u2', async () => {
    assert.equal(r.getChatProvider(), anthropic);
    assert.equal(r._lane('openai'), openai);
  });
  assert.equal(r.getChatProvider(), anthropic);
  registerKeyProvider(null);
});

test('自带了钥匙却取不到：报 own_key_unavailable 带原因码 / not_loaded；chat 抛、chatStream 吐 error 块', async () => {
  registerKeyProvider({ peekScope: () => ({ providers: {}, errors: { anthropic: 'safe_unavailable' } }), warm: async () => null });
  const r = routerWith({ anthropic: fakeProvider('anthropic') });
  await runAsUser('u1', async () => {
    assert.equal(r.getChatProvider(), null);
    assert.equal(r._noProviderMessage(), 'own_key_unavailable: safe_unavailable');
    await assert.rejects(r.chat([{ role: 'user', content: 'hi' }]), /own_key_unavailable: safe_unavailable/);
    const out = await collect(r.chatStream([{ role: 'user', content: 'hi' }], {}));
    assert.deepEqual(out, [{ type: 'error', error: 'own_key_unavailable: safe_unavailable' }]);
  });
  registerKeyProvider({ peekScope: () => ({ providers: {}, errors: {}, cold: true }), warm: async () => null });
  await runAsUser('u1', async () => assert.equal(r._noProviderMessage(), 'own_key_unavailable: not_loaded'));
  registerKeyProvider({ peekScope: () => ({ providers: {}, errors: {} }), warm: async () => null });
  await runAsUser('u1', async () => assert.equal(r._noProviderMessage(), 'own_key_unavailable: no_key_for_provider'));
  // 实现抛了：当没有钥匙，不炸 router
  registerKeyProvider({ peekScope: () => { throw new Error('broker down'); }, warm: async () => { throw new Error('broker down'); } });
  await runAsUser('u1', async () => { assert.equal(peekOwnKeyScope('u1'), null); assert.equal(await warmOwnKeys('u1'), null); });
  registerKeyProvider(null);
});

test('函数形式：warm 记结果、peek 读结果；非对象结果当没钥匙；坏的 impl 抛', async () => {
  const own = fakeProvider('anthropic', 'fn-own');
  registerKeyProvider(async (uid) => (uid === 'u1' ? { providers: { anthropic: own } } : null));
  assert.equal(peekOwnKeyScope('u1'), null, 'nothing warmed yet');
  const s = await warmOwnKeys('u1');
  assert.equal(s.providers.anthropic, own);
  assert.deepEqual(s.errors, {});
  assert.equal(peekOwnKeyScope('u1').providers.anthropic, own);
  assert.equal(await warmOwnKeys('u2'), null);
  assert.equal(peekOwnKeyScope('u2'), null);
  assert.throws(() => registerKeyProvider({ peekScope: () => null }), /must be \{ peekScope\(userId\), warm\(userId\) \}/);
  assert.throws(() => registerKeyProvider('nope'), /must be/);
  registerKeyProvider(null);
});

test('方言：options.dialect 贴进 system（无 _blocks 时贴整串末尾）；personaDialect: true 单独给不再起作用', async () => {
  const anthropic = fakeProvider('anthropic');
  const r = routerWith({ anthropic });
  await r.chat([{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }], { dialect: 'PATCH' });
  assert.equal(anthropic.calls[0].messages[0].content, 'SYS\n\nPATCH');
  await r.chat([{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }], { personaDialect: true });
  assert.equal(anthropic.calls[1].messages[0].content, 'SYS', 'the old flag has no renderer in the kernel: callers pass dialect');
  await r.chat([{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }], { dialect: (name) => `for-${name}` });
  assert.equal(anthropic.calls[2].messages[0].content, 'SYS\n\nfor-anthropic');
  // 兜底切到另一家时按那一家渲染
  const restore = quietLog();
  try {
    const failing = { describe: () => ({ provider: 'anthropic', model: 'm' }), async chat() { throw new Error('529'); } };
    const openai = fakeProvider('openai');
    const r2 = routerWith({ anthropic: failing, openai });
    await r2.chat([{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }], { dialect: (name) => `for-${name}` });
    assert.equal(openai.calls[0].messages[0].content, 'SYS\n\nfor-openai');
  } finally { restore(); }
});

test('出站同意闸：闸抛了，provider 一次都不被调；chat / chatStream / runTask 都在闸后', async () => {
  const anthropic = fakeProvider('anthropic');
  const r = routerWith({ anthropic });
  const refused = () => { const e = new Error('ai_consent_required'); e.code = 'ai_consent_required'; throw e; };
  setOutboundGuard(refused);
  try {
    await assert.rejects(r.chat([{ role: 'user', content: 'hi' }]), (e) => e.code === 'ai_consent_required');
    await assert.rejects(collect(r.chatStream([{ role: 'user', content: 'hi' }], {})), (e) => e.code === 'ai_consent_required');
    await assert.rejects(r.runTask('any.task', [{ role: 'user', content: 'hi' }]), (e) => e.code === 'ai_consent_required');
    await assert.rejects(collect(r.streamTask('any.task', [{ role: 'user', content: 'hi' }])), (e) => e.code === 'ai_consent_required');
    assert.equal(anthropic.calls.length, 0);
  } finally { setOutboundGuard(() => {}); }
  await r.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(anthropic.calls.length, 1);
});

// ── 钉死钥匙模式──

function ownProvider(name) {
  const p = fakeProvider(name, `own-${name}`);
  p.ownKey = true;
  p.ownKeyProvider = name;
  return p;
}

test('ownKey only：用给定那个人的钥匙（不看请求上下文），结果带 own_key 与那一家', async () => {
  const ownOpenai = ownProvider('openai');
  const scope = { providers: { openai: ownOpenai }, errors: {} };
  const warmed = [];
  registerKeyProvider({ peekScope: (uid) => (uid === 'u1' ? scope : null), async warm(uid) { warmed.push(uid); return uid === 'u1' ? scope : null; } });
  const anthropic = fakeProvider('anthropic', 'gedo');
  const r = routerWith({ anthropic });
  try {
    // 请求上下文是别人（或没有）：照样用 u1 的
    const res = await runAsUser('u2', () => r.runTask('any.task', [{ role: 'user', content: 'hi' }], { ownKey: { mode: 'only', userId: 'u1' } }));
    assert.equal(res.content, 'own-openai');
    assert.equal(res.own_key, true);
    assert.equal(res.own_key_provider, 'openai');
    assert.ok(warmed.includes('u1'));
    assert.equal(anthropic.calls.length, 0, 'never Gedo\'s key');
  } finally { registerKeyProvider(null); }
});

test('ownKey only：没有钥匙 → no_key；冷着 / 取不到 → not_loaded；从不退回 Gedo 的钥匙', async () => {
  const anthropic = fakeProvider('anthropic', 'gedo');
  const cheap = fakeProvider('cheap', 'gedo-cheap');
  const gedo = fakeProvider('gedo', 'gedo-local');
  const r = routerWith({ anthropic, cheap, gedo });
  const restore = quietLog();
  try {
    registerKeyProvider({ peekScope: () => null, async warm() { return null; } });
    await assert.rejects(r.runTask('any.task', [{ role: 'user', content: 'hi' }], { ownKey: { mode: 'only', userId: 'u1' } }),
      (e) => e.code === 'own_key_unavailable' && e.reason === 'no_key' && e.name === 'OwnKeyUnavailable');
    const cold = { providers: {}, errors: { anthropic: 'broker_unreachable' } };
    registerKeyProvider({ peekScope: () => cold, async warm() { return cold; } });
    await assert.rejects(r.runTask('any.task', [{ role: 'user', content: 'hi' }], { ownKey: { mode: 'only', userId: 'u1' } }),
      (e) => e.code === 'own_key_unavailable' && e.reason === 'not_loaded' && e.provider === 'anthropic');
    // 辅助车道与 Gedo 自己的端点也不算
    await ownKeyRun(r, () => {
      assert.equal(r._lane('cheap'), null);
      assert.equal(r._lane('gedo'), null);
      assert.equal(r.getChatProvider(), null);
    });
    assert.equal(anthropic.calls.length + cheap.calls.length + gedo.calls.length, 0);
  } finally { restore(); registerKeyProvider(null); }
});

/** 借 runTask 进到 only 模式里看同步口（任务本身跑什么不要紧）。 */
async function ownKeyRun(r, fn) {
  const orig = r._runTaskMeasured;
  r._runTaskMeasured = async () => { fn(); return { content: '' }; };
  try { await r.runTask('any.task', [], { ownKey: { mode: 'only', userId: 'u1' } }); } finally { r._runTaskMeasured = orig; }
}

test('ownKey only：那一家拒了钥匙 → rejected、没余额 → no_credit；超时这类照普通错误抛', async () => {
  const anthropic = fakeProvider('anthropic', 'gedo');
  const failing = (msg) => { const p = ownProvider('anthropic'); p.chat = async () => { throw new Error(msg); }; return p; };
  const r = routerWith({ anthropic });
  const restore = quietLog();
  try {
    for (const [msg, reason] of [['own_key_rejected: 401 invalid x-api-key', 'rejected'], ['own_key_no_credit: credit balance is too low', 'no_credit']]) {
      const scope = { providers: { anthropic: failing(msg) }, errors: {} };
      registerKeyProvider({ peekScope: () => scope, async warm() { return scope; } });
      await assert.rejects(r.runTask('any.task', [{ role: 'user', content: 'hi' }], { ownKey: { mode: 'only', userId: 'u1' } }),
        (e) => e.code === 'own_key_unavailable' && e.reason === reason && e.provider === 'anthropic' && !/sk-/.test(e.message));
    }
    const scope = { providers: { anthropic: failing('ETIMEDOUT') }, errors: {} };
    registerKeyProvider({ peekScope: () => scope, async warm() { return scope; } });
    await assert.rejects(r.runTask('any.task', [{ role: 'user', content: 'hi' }], { ownKey: { mode: 'only', userId: 'u1' } }),
      (e) => e.code !== 'own_key_unavailable' && /ETIMEDOUT/.test(e.message));
    assert.equal(anthropic.calls.length, 0);
  } finally { restore(); registerKeyProvider(null); }
});

test('ownKey off：请求上下文里的人有钥匙，这一次也用 Gedo 的；Batch 交与取同样不认他的', async () => {
  const ownAnthropic = ownProvider('anthropic');
  const scope = { providers: { anthropic: ownAnthropic }, errors: {} };
  registerKeyProvider({ peekScope: (uid) => (uid === 'u1' ? scope : null), async warm(uid) { return uid === 'u1' ? scope : null; } });
  const anthropic = fakeProvider('anthropic', 'gedo');
  anthropic.supportsBatch = () => true;
  anthropic.submitBatch = async () => ({ batch_id: 'b1', models: {} });
  const r = routerWith({ anthropic });
  try {
    await runAsUser('u1', async () => {
      const res = await r.runTask('any.task', [{ role: 'user', content: 'hi' }], { ownKey: { mode: 'off' } });
      assert.equal(res.content, 'gedo');
      assert.equal(res.own_key, undefined);
      assert.equal(ownAnthropic.calls.length, 0);
      // 不钉：照旧用他的（现状不变）
      const auto = await r.runTask('any.task', [{ role: 'user', content: 'hi' }]);
      assert.equal(auto.content, 'own-anthropic');
      assert.equal(auto.own_key, undefined, 'unpinned results keep their old shape');
      assert.equal(await r.submitTaskBatch('any.task', [{ role: 'user', content: 'hi' }]), null, 'unpinned: own key → no Batch');
      const ref = await r.submitTaskBatch('any.task', [{ role: 'user', content: 'hi' }], { ownKey: { mode: 'off' } });
      assert.equal(ref?.batch_id, 'b1');
      assert.equal(await r.submitTaskBatch('any.task', [{ role: 'user', content: 'hi' }], { ownKey: { mode: 'only', userId: 'u1' } }), null);
    });
  } finally { registerKeyProvider(null); }
});

test('ownKey 形状不对就报错（不猜）', async () => {
  const r = routerWith({ anthropic: fakeProvider('anthropic') });
  await assert.rejects(r.runTask('any.task', [], { ownKey: 'only' }), TypeError);
  await assert.rejects(r.runTask('any.task', [], { ownKey: { mode: 'only' } }), TypeError);
  await assert.rejects(r.runTask('any.task', [], { ownKey: { mode: 'auto' } }), TypeError);
});
