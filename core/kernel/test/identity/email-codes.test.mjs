// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/email-codes.mjs：内核门面 emailCodes { issue, consume }——旧 store.createEmailCode / consumeEmailCode 同算法。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmailCodes } from '../../identity/email-codes.mjs';
import { hashToken } from '../../identity/crypto.mjs';

function bench({ start = 1_000_000 } = {}) {
  let t = start;
  const doc = { email_codes: [] };
  const codes = createEmailCodes({
    mutate: (fn) => fn(doc),
    now: () => t,
    iso: () => new Date(t).toISOString(),
  });
  return {
    codes,
    doc,
    advance(ms) { t += ms; },
    at: () => t,
  };
}

test('issue：回明文码；只存哈希；同址冷却；新码作废旧码', () => {
  const b = bench();
  const a = b.codes.issue({ purpose: 'persona_request', email: 'A@Ex.com', digits: 6 });
  assert.ok(a.code && /^\d{6}$/.test(a.code));
  assert.equal(a.row.email, 'a@ex.com');
  assert.equal(a.row.code_hash, hashToken(a.code));
  assert.equal(a.row.consumed_at, null);
  assert.equal(b.doc.email_codes.length, 1);

  const cool = b.codes.issue({ purpose: 'persona_request', email: 'a@ex.com' });
  assert.deepEqual(cool, { error: 'cooldown', retry_after: 60 });

  b.advance(60_000);
  const b2 = b.codes.issue({ purpose: 'persona_request', email: 'a@ex.com', cooldownMs: 60_000 });
  assert.ok(b2.code);
  assert.equal(b.doc.email_codes.filter((c) => !c.consumed_at).length, 1, '旧未用码作废');
  assert.notEqual(b2.code, a.code);
});

test('consume：一次性；错码累计；过期 / 锁死', () => {
  const b = bench();
  const { code } = b.codes.issue({ purpose: 'signup', email: 'u@x.com', cooldownMs: 0 });
  assert.equal(b.codes.consume({ purpose: 'signup', email: 'u@x.com', code: '' }).error, 'missing_code');
  assert.equal(b.codes.consume({ purpose: 'login', email: 'u@x.com', code }).error, 'invalid_code');

  for (let i = 0; i < 4; i += 1) {
    assert.equal(b.codes.consume({ purpose: 'signup', email: 'u@x.com', code: '000000', maxAttempts: 5 }).error, 'invalid_code');
  }
  assert.equal(b.codes.consume({ purpose: 'signup', email: 'u@x.com', code: '000000', maxAttempts: 5 }).error, 'too_many_attempts');
  assert.equal(b.codes.consume({ purpose: 'signup', email: 'u@x.com', code, maxAttempts: 5 }).error, 'too_many_attempts');

  const next = b.codes.issue({ purpose: 'signup', email: 'u@x.com', cooldownMs: 0 });
  const row = b.codes.consume({ purpose: 'signup', email: '  U@X.COM ', code: next.code });
  assert.equal(row.error, undefined);
  assert.ok(row.consumed_at);
  assert.equal(b.codes.consume({ purpose: 'signup', email: 'u@x.com', code: next.code }).error, 'invalid_code');

  const late = b.codes.issue({ purpose: 'signup', email: 'u@x.com', cooldownMs: 0, ttlMs: 1_000 });
  b.advance(1_001);
  assert.equal(b.codes.consume({ purpose: 'signup', email: 'u@x.com', code: late.code }).error, 'expired_code');
});

test('createEmailCodes：没给 mutate 即抛', () => {
  assert.throws(() => createEmailCodes({}), /mutate required/);
});
