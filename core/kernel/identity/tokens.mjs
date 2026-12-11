// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 账号安全的两种短命令牌，都用**派生密钥**签（同 lib/crypto.mjs
 * deriveTokenSecret 的纪律），带 typ，会话守卫两道都过不去：签名对不上、claim 也不在 SESSION_CLAIMS 里。
 *
 *   mfa_challenge  登录第一步过了、第二步还没过：{ sub, v, typ, jti, ch 第一步走的是哪条路, c 客户端类别, n 是否新建号 }，10 分钟
 *   step_up        敏感操作前的「确认是你」：{ sub, v, typ, jti, sid 签给哪个会话, m 用什么方式验的, sf 算不算第二因子 }，10 分钟
 *
 * 两枚都绑 token_version：改密 / 下线其他所有设备之后，手上的半截登录与二次验证一起作废。
 */
import crypto from 'node:crypto';
import { deriveTokenSecret, signJwt, verifyJwt } from './crypto.mjs';
import { MFA_CHALLENGE_TTL_SEC, STEP_UP_TTL_SEC } from './rules.mjs';

export function createSecurityTokens(rootSecret) {
  const mfaKey = deriveTokenSecret(rootSecret, 'gedo-mfa-challenge-v1');
  const stepKey = deriveTokenSecret(rootSecret, 'gedo-step-up-v1');

  function check(token, key, typ) {
    if (!token || typeof token !== 'string') return null;
    const r = verifyJwt(token, key);
    if (!r.ok || r.payload?.typ !== typ || typeof r.payload.sub !== 'string') return null;
    return r.payload;
  }

  return {
    signMfaChallenge({ user, client = null, channel, isNew = false }) {
      const claims = { sub: user.id, v: user.token_version || 0, typ: 'mfa_challenge', jti: crypto.randomUUID(), ch: channel };
      if (client) claims.c = client;
      if (isNew) claims.n = 1;
      return signJwt(claims, mfaKey, { expiresInSec: MFA_CHALLENGE_TTL_SEC });
    },
    verifyMfaChallenge(token) {
      return check(token, mfaKey, 'mfa_challenge');
    },
    signStepUp({ user, sid = null, method, secondFactor = false }) {
      const claims = { sub: user.id, v: user.token_version || 0, typ: 'step_up', jti: crypto.randomUUID(), m: method };
      if (sid) claims.sid = sid;
      if (secondFactor) claims.sf = 1;
      return signJwt(claims, stepKey, { expiresInSec: STEP_UP_TTL_SEC });
    },
    verifyStepUp(token) {
      return check(token, stepKey, 'step_up');
    },
  };
}
