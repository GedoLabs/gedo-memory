// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/auth.mjs：分发器的鉴权层——内部通道三重闸、计费回调令牌闸（未配置即关闭）、通话 / 对话线通道，以及
 * createAuthGuards 的会话守卫：只认会话 token、token_version 撤销、手表单撤、会话行、widget 围栏、PAT、可选身份；
 * 自带模型密钥的预热经 vault 门面（llmKeys.kick）。改写自旧树 test/auth-token-kinds.test.mjs 与
 * test/billing-webhook-auth.test.mjs 里不碰路由的部分；store 用假的（引擎在提纯）。
 * auth.mjs 经 http/respond.mjs——那边的反向引用没解完时整份 skip 并印出原因。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOffVaultPort, registerVaultPort } from '../../contract/vault-port.mjs';
import { hashPatToken, signJwt } from '../../identity/crypto.mjs';
import { bearerReq, captureWarn, fakeRes, importIdentity, withEnv } from './_support.mjs';

const loaded = await importIdentity('auth.mjs');

if (loaded.blocked) {
  test('identity/auth.mjs（被兄弟车道挡住，整份 skip）', (t) => { t.skip(`blocked: ${loaded.blocked}`); });
} else {
  const {
    BILLING_WEBHOOK_TOKEN_ENV, billingWebhookHealth, createAuthGuards, getBearerToken, requireBillingWebhook, requireCallAgent,
    requireCallCaller, requireInternalCaller, requireTalkCaller, requireTalkInbound,
  } = loaded.mod;
  const SECRET = 'auth-guards-test-secret';
  const future = () => new Date(Date.now() + 3600_000).toISOString();
  const past = () => new Date(Date.now() - 3600_000).toISOString();

  function guardStore({ users = [], sessions = [], pats = [] } = {}) {
    const calls = { touchAuthSession: [], touchPat: [] };
    return {
      calls,
      getUserById: (id) => users.find((u) => u.id === id) || null,
      getAuthSession: (sid) => sessions.find((s) => s.id === sid) || null,
      touchAuthSession: (sid) => { calls.touchAuthSession.push(sid); },
      getPatByHash: (h) => pats.find((p) => p.token_hash === h) || null,
      touchPat: (id) => { calls.touchPat.push(id); },
    };
  }

  // 预热经 vault 门面：装一份记账的实现（模拟 sovereignty 登记），其余照 off
  const kicked = [];
  const off = await createOffVaultPort();
  registerVaultPort({ ...off, llmKeys: { ...off.llmKeys, kick: (id) => { kicked.push(id); } } }, { by: 'test' });

  test('getBearerToken', () => {
    assert.equal(getBearerToken({ headers: { authorization: 'Bearer abc' } }), 'abc');
    assert.equal(getBearerToken({ headers: { authorization: 'Basic abc' } }), null);
    assert.equal(getBearerToken({ headers: {} }), null);
  });

  test('requireInternalCaller：未配置 503 / 带 X-Real-IP 403 / 不对 403 / 对 true', async () => {
    await withEnv({ ADMIN_INTERNAL_TOKEN: undefined }, () => {
      const res = fakeRes();
      assert.equal(requireInternalCaller({ headers: { 'x-admin-internal-token': 'tok' } }, res), false);
      assert.equal(res.status, 503);
      assert.equal(res.body.error, 'internal_channel_disabled');
    });
    await withEnv({ ADMIN_INTERNAL_TOKEN: 'tok' }, () => {
      for (const headers of [{ 'x-real-ip': '1.1.1.1', 'x-admin-internal-token': 'tok' }, { 'x-admin-internal-token': 'tok2' }, { 'x-admin-internal-token': 'to' }, {}]) {
        const res = fakeRes();
        assert.equal(requireInternalCaller({ headers }, res), false, JSON.stringify(headers));
        assert.equal(res.status, 403);
        assert.deepEqual(res.body, { error: 'forbidden' });
      }
      const res = fakeRes();
      assert.equal(requireInternalCaller({ headers: { 'x-admin-internal-token': 'tok' } }, res), true);
      assert.equal(res.status, 0, '放行不写响应');
    });
  });

  test('requireBillingWebhook：未配置（含只有空白）503 并点名变量 / 不对 401 / Bearer 对放行 / 裸令牌只在 allowBare', async () => {
    assert.ok(Object.isFrozen(BILLING_WEBHOOK_TOKEN_ENV));
    assert.deepEqual(BILLING_WEBHOOK_TOKEN_ENV, { stripe: 'STRIPE_WEBHOOK_FORWARD_TOKEN', revenuecat: 'REVENUECAT_WEBHOOK_TOKEN' });
    for (const v of [undefined, '', '   ']) {
      await withEnv({ STRIPE_WEBHOOK_FORWARD_TOKEN: v, REVENUECAT_WEBHOOK_TOKEN: undefined }, () => {
        const res = fakeRes();
        assert.equal(requireBillingWebhook({ headers: { authorization: 'Bearer stripe-tok' } }, res, 'stripe'), false, JSON.stringify(v));
        assert.equal(res.status, 503);
        assert.deepEqual(res.body, { error: 'billing_webhook_disabled', detail: 'STRIPE_WEBHOOK_FORWARD_TOKEN not configured' });
        assert.deepEqual(billingWebhookHealth(), { stripe: false, revenuecat: false });
      });
    }
    await withEnv({ STRIPE_WEBHOOK_FORWARD_TOKEN: 'stripe-tok', REVENUECAT_WEBHOOK_TOKEN: ' rc-tok ' }, () => {
      assert.deepEqual(billingWebhookHealth(), { stripe: true, revenuecat: true });
      for (const authorization of [undefined, '', 'Bearer ', 'Bearer undefined', 'Bearer stripe-to', 'Bearer stripe-tok2', 'stripe-tok']) {
        const res = fakeRes();
        assert.equal(requireBillingWebhook({ headers: authorization === undefined ? {} : { authorization } }, res, 'stripe'), false, String(authorization));
        assert.equal(res.status, 401);
        assert.deepEqual(res.body, { error: 'unauthorized' });
      }
      assert.equal(requireBillingWebhook({ headers: { authorization: 'Bearer stripe-tok' } }, fakeRes(), 'stripe'), true);
      // RevenueCat：令牌两边都 trim；Bearer 与裸写法都收
      assert.equal(requireBillingWebhook({ headers: { authorization: 'Bearer rc-tok' } }, fakeRes(), 'revenuecat', { allowBare: true }), true);
      assert.equal(requireBillingWebhook({ headers: { authorization: 'rc-tok' } }, fakeRes(), 'revenuecat', { allowBare: true }), true);
      assert.equal(requireBillingWebhook({ headers: { authorization: 'rc-tok' } }, fakeRes(), 'revenuecat'), false);
    });
  });

  test('通话通道（call-agent）：未配置关闭、公网来的拒、密钥常量时间比对、单通话令牌只有 requireCallCaller 要', async () => {
    await withEnv({ CALL_INTERNAL_SECRET: undefined }, () => {
      const res = fakeRes();
      assert.equal(requireCallCaller({ headers: { 'x-call-internal-secret': 's', 'x-call-token': 't' } }, res), null);
      assert.equal(res.status, 503);
      assert.equal(res.body.error, 'call_channel_disabled');
      assert.equal(requireCallAgent({ headers: {} }, fakeRes()), null);
    });
    await withEnv({ CALL_INTERNAL_SECRET: 's3cret' }, () => {
      let res = fakeRes();
      assert.equal(requireCallCaller({ headers: { 'x-real-ip': '8.8.8.8', 'x-call-internal-secret': 's3cret', 'x-call-token': 't' } }, res), null);
      assert.equal(res.status, 403);
      res = fakeRes();
      assert.equal(requireCallCaller({ headers: { 'x-call-internal-secret': 'nope', 'x-call-token': 't' } }, res), null);
      assert.equal(res.status, 403);
      res = fakeRes();
      assert.equal(requireCallCaller({ headers: { 'x-call-internal-secret': 's3cret' } }, res), null);
      assert.deepEqual(res.body, { error: 'forbidden', detail: 'missing call token' });
      assert.deepEqual(requireCallCaller({ headers: { 'x-call-internal-secret': 's3cret', 'x-call-token': 'call-1' } }, fakeRes()), { callToken: 'call-1' });
      assert.deepEqual(requireCallAgent({ headers: { 'x-call-internal-secret': 's3cret' } }, fakeRes()), { agent: true });
      res = fakeRes();
      assert.equal(requireCallAgent({ headers: { 'x-real-ip': '8.8.8.8', 'x-call-internal-secret': 's3cret' } }, res), null);
      assert.equal(res.status, 403);
    });
  });

  test('对话线通道（talk-agent，公网经 nginx）：另一把密钥、不看 X-Real-IP；来电进门不要单通话令牌', async () => {
    await withEnv({ CALL_TALK_SECRET: undefined, CALL_INTERNAL_SECRET: 'other' }, () => {
      const res = fakeRes();
      assert.equal(requireTalkCaller({ headers: { 'x-talk-secret': 'other', 'x-call-token': 't' } }, res), null);
      assert.equal(res.status, 503);
      assert.equal(res.body.error, 'talk_channel_disabled');
      assert.equal(requireTalkInbound({ headers: { 'x-talk-secret': 'other' } }, fakeRes()), null);
    });
    await withEnv({ CALL_TALK_SECRET: 'talk-s3cret', CALL_INTERNAL_SECRET: 'other' }, () => {
      assert.deepEqual(requireTalkCaller({ headers: { 'x-real-ip': '8.8.8.8', 'x-talk-secret': 'talk-s3cret', 'x-call-token': 'call-9' } }, fakeRes()), { callToken: 'call-9' });
      let res = fakeRes();
      assert.equal(requireTalkCaller({ headers: { 'x-talk-secret': 'other', 'x-call-token': 'call-9' } }, res), null, 'call-agent 的密钥开不了对话线');
      assert.equal(res.status, 403);
      res = fakeRes();
      assert.equal(requireTalkCaller({ headers: { 'x-talk-secret': 'talk-s3cret' } }, res), null);
      assert.deepEqual(res.body, { error: 'forbidden', detail: 'missing call token' });
      assert.deepEqual(requireTalkInbound({ headers: { 'x-real-ip': '8.8.8.8', 'x-talk-secret': 'talk-s3cret' } }, fakeRes()), { inbound: true });
      res = fakeRes();
      assert.equal(requireTalkInbound({ headers: { 'x-talk-secret': 'nope' } }, res), null);
      assert.equal(res.status, 403);
    });
  });

  test('requireUser：会话 token 放行并挂 claim、打活跃、经门面预热钥匙；无 v 的存量 token 也放行', () => {
    const user = { id: 'u1', token_version: 0, watch_token_version: 0 };
    const store = guardStore({ users: [user] });
    const touched = [];
    const guards = createAuthGuards({ store, jwtSecret: SECRET, touchUser: (id) => touched.push(id) });
    kicked.length = 0;
    for (const token of [signJwt({ sub: 'u1', v: 0 }, SECRET), signJwt({ sub: 'u1' }, SECRET), signJwt({ sub: 'u1', v: 0, c: 'mobile' }, SECRET), signJwt({ sub: 'u1', v: 0, c: 'desktop' }, SECRET)]) {
      const req = bearerReq(token);
      const res = fakeRes();
      assert.equal(guards.requireUser(req, res), user);
      assert.equal(res.status, 0);
      assert.equal(req.authClaim.sub, 'u1');
    }
    assert.deepEqual(touched, ['u1', 'u1', 'u1', 'u1']);
    assert.deepEqual(kicked, ['u1', 'u1', 'u1', 'u1'], 'kick 经 vaultPort().llmKeys，每个请求一次');
  });

  test('requireUser：没带 / 签名不对 / 不是会话 token / 查无此人 / token_version 变了 / 手表单撤', async () => {
    const user = { id: 'u1', token_version: 2, watch_token_version: 1 };
    const store = guardStore({ users: [user] });
    const touched = [];
    const guards = createAuthGuards({ store, jwtSecret: SECRET, touchUser: (id) => touched.push(id) });
    const deny = (token, detail, status = 401) => {
      const req = bearerReq(token);
      const res = fakeRes();
      assert.equal(guards.requireUser(req, res), null, `${token}`.slice(0, 24));
      assert.equal(res.status, status);
      assert.equal(res.body.error, status === 401 ? 'unauthorized' : 'forbidden_scope');
      if (detail === undefined) assert.equal('detail' in res.body, false); else assert.equal(res.body.detail, detail);
      assert.equal(req.authClaim, undefined, '被拒的不挂 claim');
    };
    deny(null, undefined);
    deny(signJwt({ sub: 'u1', v: 2 }, `${SECRET}x`), 'bad_signature');
    deny(signJwt({ sub: 'u1', v: 2 }, SECRET, { expiresInSec: -5 }), 'expired');
    deny(signJwt({ sub: 'nobody', v: 0 }, SECRET), undefined);
    deny(signJwt({ sub: 'u1', v: 1 }, SECRET), 'token_revoked');
    deny(signJwt({ sub: 'u1' }, SECRET), 'token_revoked', 401);
    deny(signJwt({ sub: 'u1', v: 2, c: 'watch', wv: 0 }, SECRET), 'watch_disconnected');
    // 只认会话 token：退订 / MCP / 带 scope / typ / 任何未登记 claim 的都不是（**排在查用户、比 v 之前**）
    const { lines } = await captureWarn(() => {
      deny(signJwt({ sub: 'u1', scope: 'email_unsub' }, SECRET), 'wrong_token_type');
      deny(signJwt({ sub: 'u1', v: 2, typ: 'mcp_at' }, SECRET), 'wrong_token_type');
      deny(signJwt({ sub: 'u1', v: 2, purpose: 'download' }, SECRET), 'wrong_token_type');
      for (let i = 0; i < 3; i++) deny(signJwt({ sub: 'u1', scope: 'email_unsub' }, SECRET), 'wrong_token_type');
      deny(signJwt({ sub: 'u1', scope: 'email_unsub' }, 'some-other-secret'), 'bad_signature');
    });
    const refused = lines.filter((l) => l.startsWith('[auth] non-session token'));
    assert.deepEqual(refused, ['[auth] non-session token refused as bearer: sub=u1 extra_claims=scope'], '同一个账号 10 分钟只记一行；签名不对的不在这条日志里');
    assert.ok(!refused[0].includes('.'), '日志里没有 token');
    assert.deepEqual(touched, [], '被拒的不算活跃');
    assert.equal(guards.requireUser(bearerReq(signJwt({ sub: 'u1', v: 2, c: 'watch', wv: 1 }, SECRET)), fakeRes()), user, 'wv 对得上的手表放行');
  });

  test('requireUser：带 sid 的 token 要对得上一行没撤、没过期、属于本人的 authSessions；最近使用隔一阵才写一次', () => {
    const user = { id: 'u1', token_version: 0 };
    const sessions = [
      { id: 'live', user_id: 'u1', revoked_at: null, expires_at: future(), last_used_at: past() },
      { id: 'fresh', user_id: 'u1', revoked_at: null, expires_at: future(), last_used_at: new Date().toISOString() },
      { id: 'revoked', user_id: 'u1', revoked_at: 'yesterday', expires_at: future() },
      { id: 'expired', user_id: 'u1', revoked_at: null, expires_at: past() },
      { id: 'someone-elses', user_id: 'u2', revoked_at: null, expires_at: future() },
    ];
    const store = guardStore({ users: [user], sessions });
    const guards = createAuthGuards({ store, jwtSecret: SECRET, touchUser: () => {} });
    const tok = (sid) => signJwt({ sub: 'u1', v: 0, sid }, SECRET);
    assert.equal(guards.requireUser(bearerReq(tok('live')), fakeRes()), user);
    assert.equal(guards.requireUser(bearerReq(tok('live')), fakeRes()), user);
    assert.deepEqual(store.calls.touchAuthSession, ['live'], '10 分钟内第二次请求不再写');
    assert.equal(guards.requireUser(bearerReq(tok('fresh')), fakeRes()), user);
    assert.deepEqual(store.calls.touchAuthSession, ['live'], '刚用过的行不写');
    for (const sid of ['revoked', 'expired', 'someone-elses', 'missing']) {
      const res = fakeRes();
      assert.equal(guards.requireUser(bearerReq(tok(sid)), res), null, sid);
      assert.equal(res.status, 401);
      assert.equal(res.body.detail, 'session_revoked');
    }
  });

  test('widget token：面内放行（/api 前缀也认），面外 403 forbidden_scope 而不是 401；方法也要对', () => {
    const user = { id: 'u1', token_version: 0 };
    const guards = createAuthGuards({ store: guardStore({ users: [user] }), jwtSecret: SECRET, touchUser: () => {} });
    const widget = signJwt({ sub: 'u1', v: 0, c: 'widget' }, SECRET);
    assert.equal(guards.requireUser(bearerReq(widget, { url: '/v1/widgets/snapshot' }), fakeRes()), user);
    assert.equal(guards.requireUser(bearerReq(widget, { url: '/api/v1/widgets/snapshot?x=1' }), fakeRes()), user);
    assert.equal(guards.requireUser(bearerReq(widget, { method: 'POST', url: '/v1/tasks/t1/checkin' }), fakeRes()), user);
    for (const [method, url] of [['GET', '/v1/settings'], ['POST', '/v1/widgets/snapshot'], ['GET', '/v1/tasks/t1/checkin'], ['POST', '/v1/chat/stream']]) {
      const res = fakeRes();
      assert.equal(guards.requireUser(bearerReq(widget, { method, url }), res), null, `${method} ${url}`);
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { error: 'forbidden_scope', detail: 'widget_token' });
    }
  });

  test('requireUserOrPatScope：PAT 走哈希查表、要 scope、记最后使用、盖 via:pat；非 PAT 回到会话守卫', () => {
    const user = { id: 'u1', token_version: 0 };
    const plain = 'gedo_pat_test-token-plaintext';
    const revoked = 'gedo_pat_revoked';
    const orphan = 'gedo_pat_orphan';
    const store = guardStore({
      users: [user],
      pats: [
        { id: 'p1', user_id: 'u1', token_hash: hashPatToken(plain), scopes: ['sources.write'], revoked_at: null },
        { id: 'p2', user_id: 'u1', token_hash: hashPatToken(revoked), scopes: ['sources.write'], revoked_at: 'yesterday' },
        { id: 'p3', user_id: 'ghost', token_hash: hashPatToken(orphan), scopes: ['sources.write'], revoked_at: null },
      ],
    });
    const touched = [];
    const guards = createAuthGuards({ store, jwtSecret: SECRET, touchUser: (id) => touched.push(id) });

    let req = bearerReq(plain);
    assert.equal(guards.requireUserOrPatScope(req, fakeRes(), 'sources.write'), user);
    assert.deepEqual(req.gedoAuth, { via: 'pat', patId: 'p1' });
    assert.equal(req.authClaim, undefined, 'PAT 不是 JWT，没有 claim');
    assert.deepEqual(store.calls.touchPat, ['p1']);
    assert.deepEqual(touched, ['u1']);

    let res = fakeRes();
    assert.equal(guards.requireUserOrPatScope(bearerReq(plain), res, 'memory.read'), null);
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { error: 'forbidden_scope', detail: "token lacks the 'memory.read' scope" });
    for (const [token, detail] of [['gedo_pat_unknown', 'unknown_or_revoked_token'], [revoked, 'unknown_or_revoked_token'], [orphan, undefined]]) {
      res = fakeRes();
      assert.equal(guards.requireUserOrPatScope(bearerReq(token), res, 'sources.write'), null, token);
      assert.equal(res.status, 401);
      assert.equal(res.body.detail, detail);
    }
    // 会话 token 照常走 requireUser（不查 PAT 表）
    req = bearerReq(signJwt({ sub: 'u1', v: 0 }, SECRET));
    assert.equal(guards.requireUserOrPatScope(req, fakeRes(), 'sources.write'), user);
    assert.equal(req.gedoAuth, undefined);
    assert.equal(req.authClaim.sub, 'u1');
    res = fakeRes();
    assert.equal(guards.requireUserOrPatScope(bearerReq(signJwt({ sub: 'u1', scope: 'x' }, SECRET)), res, 'sources.write'), null);
    assert.equal(res.status, 401);
  });

  test('optionalUserId：只回会话 token 的本人；PAT / widget / 非会话 / 撤销了的都是 null，从不写响应、不打活跃', () => {
    const user = { id: 'u1', token_version: 1 };
    const store = guardStore({ users: [user], sessions: [{ id: 'gone', user_id: 'u1', revoked_at: 'x', expires_at: future() }, { id: 'ok', user_id: 'u1', revoked_at: null, expires_at: future(), last_used_at: new Date().toISOString() }] });
    const touched = [];
    const guards = createAuthGuards({ store, jwtSecret: SECRET, touchUser: (id) => touched.push(id) });
    assert.equal(guards.optionalUserId(bearerReq(signJwt({ sub: 'u1', v: 1 }, SECRET))), 'u1');
    assert.equal(guards.optionalUserId(bearerReq(signJwt({ sub: 'u1', v: 1, sid: 'ok' }, SECRET))), 'u1');
    assert.equal(guards.optionalUserId(bearerReq(signJwt({ sub: 'u1', v: 1, c: 'mobile' }, SECRET))), 'u1');
    for (const token of [
      null, 'gedo_pat_whatever',
      signJwt({ sub: 'u1', v: 1, c: 'widget' }, SECRET),
      signJwt({ sub: 'u1', scope: 'email_unsub' }, SECRET),
      signJwt({ sub: 'u1', v: 0 }, SECRET),
      signJwt({ sub: 'u1', v: 1, sid: 'gone' }, SECRET),
      signJwt({ sub: 'nobody', v: 1 }, SECRET),
      signJwt({ sub: 'u1', v: 1 }, 'other'),
    ]) assert.equal(guards.optionalUserId(bearerReq(token)), null, String(token).slice(0, 24));
    assert.deepEqual(touched, []);
  });
}
