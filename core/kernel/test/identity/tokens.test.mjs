// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/tokens.mjs：账号安全的两种短命令牌（登录第二步挑战、二次验证），各自派生密钥 + typ、10 分钟、绑 token_version。
 * 钉住：往返、claim 形状、两种互不相认、根密钥验不过（签名空间分开）、篡改 / 乱写 / 非字符串回 null。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSecurityTokens } from '../../identity/tokens.mjs';
import { deriveTokenSecret, signJwt, verifyJwt } from '../../identity/crypto.mjs';
import { MFA_CHALLENGE_TTL_SEC, STEP_UP_TTL_SEC } from '../../identity/rules.mjs';

const ROOT = 'tokens-test-root-secret';
const tokens = createSecurityTokens(ROOT);
const user = { id: 'u1', token_version: 3 };

test('登录第二步挑战：claim 形状、10 分钟、往返', () => {
  const t = tokens.signMfaChallenge({ user, client: 'mobile', channel: 'password', isNew: true });
  const p = tokens.verifyMfaChallenge(t);
  assert.equal(p.sub, 'u1');
  assert.equal(p.v, 3);
  assert.equal(p.typ, 'mfa_challenge');
  assert.match(p.jti, /^[0-9a-f-]{36}$/);
  assert.equal(p.ch, 'password');
  assert.equal(p.c, 'mobile');
  assert.equal(p.n, 1);
  assert.equal(p.exp - p.iat, MFA_CHALLENGE_TTL_SEC);
  const bare = tokens.verifyMfaChallenge(tokens.signMfaChallenge({ user: { id: 'u2' }, channel: 'google' }));
  assert.equal(bare.v, 0);
  assert.equal('c' in bare, false);
  assert.equal('n' in bare, false);
  assert.notEqual(tokens.signMfaChallenge({ user, channel: 'password' }), tokens.signMfaChallenge({ user, channel: 'password' }), 'jti 每枚不同');
});

test('二次验证令牌：会话绑定与第二因子标记只在给了时才写', () => {
  const t = tokens.signStepUp({ user, sid: 'S1', method: 'totp', secondFactor: true });
  const p = tokens.verifyStepUp(t);
  assert.equal(p.typ, 'step_up');
  assert.equal(p.sid, 'S1');
  assert.equal(p.m, 'totp');
  assert.equal(p.sf, 1);
  assert.equal(p.exp - p.iat, STEP_UP_TTL_SEC);
  const loose = tokens.verifyStepUp(tokens.signStepUp({ user, method: 'password' }));
  assert.equal('sid' in loose, false);
  assert.equal('sf' in loose, false);
});

test('两种互不相认；根密钥与别的派生密钥都验不过；篡改 / 乱写 / 非字符串回 null', () => {
  const ch = tokens.signMfaChallenge({ user, channel: 'password' });
  const su = tokens.signStepUp({ user, method: 'password' });
  assert.equal(tokens.verifyStepUp(ch), null);
  assert.equal(tokens.verifyMfaChallenge(su), null);
  assert.equal(verifyJwt(ch, ROOT).ok, false, '会话守卫用根密钥验：签名就对不上');
  assert.equal(verifyJwt(su, ROOT).ok, false);
  assert.equal(verifyJwt(ch, deriveTokenSecret(ROOT, 'gedo-mfa-challenge-v1')).ok, true, '确实是这把派生密钥签的');
  assert.equal(verifyJwt(su, deriveTokenSecret(ROOT, 'gedo-step-up-v1')).ok, true);
  assert.equal(tokens.verifyStepUp(signJwt({ sub: 'u1', typ: 'step_up' }, ROOT)), null, '根密钥直签、带 typ 也不认');
  assert.equal(tokens.verifyStepUp(signJwt({ typ: 'step_up', m: 'x' }, deriveTokenSecret(ROOT, 'gedo-step-up-v1'))), null, '没有 sub 不认');
  assert.equal(tokens.verifyStepUp(`${su.slice(0, -2)}xx`), null);
  assert.equal(tokens.verifyStepUp('garbage'), null);
  assert.equal(tokens.verifyStepUp(''), null);
  assert.equal(tokens.verifyStepUp(null), null);
  assert.equal(tokens.verifyStepUp(123), null);
  assert.equal(createSecurityTokens(`${ROOT}x`).verifyStepUp(su), null, '换了根密钥整体作废');
});
