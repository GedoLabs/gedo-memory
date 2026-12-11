// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/mfa.mjs：两步验证因子的读写与校验。密封经 vault 门面的 secrets 组（反向引用 ⑤ 的解法）：
 *   · `await useOffVaultPort()` 之后：TOTP 不可用、密封拒绝（secrets_unavailable）、拆封回 null——绝不降级成明文；
 *   · 登记一份会密封的实现之后（registerVaultPort，模拟 sovereignty）：验证器全程走通（seal → open → 校验 → 记时间片）。
 * 状态与方式、恢复码、短信分支用假 store。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOffVaultPort, registerVaultPort, useOffVaultPort } from '../../contract/vault-port.mjs';
import { issueRecoveryCodes, mfaMethods, mfaState, openTotpSecret, sealTotpSecret, totpAvailable, verifySecondFactor } from '../../identity/mfa.mjs';
import { generateTotpSecret, hashRecoveryCode, totpCode, totpCounter } from '../../identity/totp.mjs';
import { RECOVERY_CODE_COUNT, RECOVERY_CODE_LOW } from '../../identity/rules.mjs';
import { captureWarn } from './_support.mjs';

/** 够 mfa.mjs 用的内存 store：authFactors（totp / recovery）与几次写的记录。 */
function fakeStore({ totp = null, recoveryHashes = null } = {}) {
  const calls = { touchTotpFactor: [], setRecoveryCodes: [], consumeRecoveryCode: [] };
  let recovery = recoveryHashes ? { codes: recoveryHashes.map((h) => ({ hash: h, used_at: null })) } : null;
  return {
    calls,
    getTotpFactor(_userId, { confirmed } = {}) { return totp && (!confirmed || totp.confirmed_at) ? totp : null; },
    listAuthFactors(_userId, kind) { return kind === 'recovery' && recovery ? [recovery] : []; },
    touchTotpFactor(id, counter) { calls.touchTotpFactor.push([id, counter]); if (totp) totp.last_counter = counter; },
    setRecoveryCodes(userId, hashes) { calls.setRecoveryCodes.push([userId, hashes]); recovery = { codes: hashes.map((h) => ({ hash: h, used_at: null })) }; },
    consumeRecoveryCode(userId, hash) {
      calls.consumeRecoveryCode.push([userId, hash]);
      const c = recovery?.codes.find((x) => x.hash === hash && !x.used_at);
      if (!c) return false;
      c.used_at = 'now';
      return true;
    },
  };
}

test('off 门面：TOTP 不可用、密封拒绝、拆封回 null（不降级成明文）', async () => {
  await useOffVaultPort();
  assert.equal(totpAvailable(), false);
  assert.throws(() => sealTotpSecret('JBSWY3DPEHPK3PXP'), { code: 'secrets_unavailable' });
  const { result, lines } = await captureWarn(() => openTotpSecret({ secret: 'sb1:whatever' }));
  assert.equal(result, null);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[mfa\] totp secret unreadable/);
  assert.equal((await captureWarn(() => openTotpSecret(null))).result, null);
});

test('mfaState / mfaMethods：验证器或短信算开启；恢复码只是兜底；低水位提示', () => {
  const none = fakeStore();
  assert.deepEqual(mfaState(none, { id: 'u1' }), { enabled: false, totp: false, sms: false, recovery_left: 0, recovery_total: 0, recovery_low: false });
  assert.deepEqual(mfaState(none, null), { enabled: false, totp: false, sms: false, recovery_left: 0, recovery_total: 0, recovery_low: false });
  assert.deepEqual(mfaMethods(none, { id: 'u1' }), []);

  const unconfirmed = fakeStore({ totp: { id: 'f1', confirmed_at: null } });
  assert.equal(mfaState(unconfirmed, { id: 'u1' }).totp, false, '没确认的验证器不算');

  const hashes = ['h1', 'h2', 'h3', 'h4'];
  const both = fakeStore({ totp: { id: 'f1', confirmed_at: 'then' }, recoveryHashes: hashes });
  const user = { id: 'u1', mfa_sms: true, phone_e164: '+6591234567' };
  assert.deepEqual(mfaState(both, user), { enabled: true, totp: true, sms: true, recovery_left: 4, recovery_total: 4, recovery_low: false });
  assert.deepEqual(mfaMethods(both, user), ['totp', 'sms', 'recovery']);
  both.consumeRecoveryCode('u1', 'h1');
  assert.equal(mfaState(both, user).recovery_left, 3);
  assert.equal(mfaState(both, user).recovery_low, 3 <= RECOVERY_CODE_LOW);

  // 只开短信、没绑号码 → 不算；只有恢复码 → 不算开启、方式里也不给恢复码
  assert.equal(mfaState(fakeStore(), { id: 'u1', mfa_sms: true }).enabled, false);
  const onlyRecovery = fakeStore({ recoveryHashes: hashes });
  assert.equal(mfaState(onlyRecovery, { id: 'u1' }).enabled, false);
  assert.deepEqual(mfaMethods(onlyRecovery, { id: 'u1' }), []);
  assert.deepEqual(mfaMethods(fakeStore({ recoveryHashes: hashes }), user), ['sms', 'recovery']);
});

test('issueRecoveryCodes：存哈希、回明码（只给这一次）', () => {
  const store = fakeStore();
  const codes = issueRecoveryCodes(store, 'u1');
  assert.equal(codes.length, RECOVERY_CODE_COUNT);
  assert.equal(store.calls.setRecoveryCodes.length, 1);
  const [userId, hashes] = store.calls.setRecoveryCodes[0];
  assert.equal(userId, 'u1');
  assert.deepEqual(hashes, codes.map(hashRecoveryCode));
  assert.ok(hashes.every((h) => !codes.includes(h)), '库里没有明码');
});

test('verifySecondFactor：空码 / 未知方式 / 没开的方式；恢复码消费（哈希、不认大小写）；短信分支；off 门面下验证器回 503', async () => {
  const user = { id: 'u1' };
  const store = fakeStore({ totp: { id: 'f1', confirmed_at: 'then', secret: 'sb1:x', last_counter: -1 }, recoveryHashes: [hashRecoveryCode('abcde-fghjk')] });
  assert.deepEqual(await verifySecondFactor(store, user, { method: 'totp', code: '  ' }), { ok: false, status: 400, error: 'code_required' });
  assert.deepEqual(await verifySecondFactor(store, user, { method: 'email', code: '1' }), { ok: false, status: 400, error: 'invalid_method' });
  assert.deepEqual(await verifySecondFactor(store, user, { method: 'sms', code: '123456' }), { ok: false, status: 400, error: 'method_unavailable' }, '没绑号码');
  // 二次验证的短信只要绑了号码；没发过码 → expired_code（phone-otp 那层）
  assert.deepEqual(await verifySecondFactor(store, { id: 'u1', phone_e164: '+6591234567' }, { method: 'sms', code: '123456', smsPurpose: 'step_up' }), { ok: false, status: 400, error: 'expired_code' });
  assert.deepEqual(await verifySecondFactor(store, { id: 'u1', phone_e164: '+6591234567' }, { method: 'sms', code: '123456' }), { ok: false, status: 400, error: 'method_unavailable' }, '登录第二步要开着短信两步验证');
  // 恢复码
  assert.deepEqual(await verifySecondFactor(store, user, { method: 'recovery', code: 'ABCDE FGHJK' }), { ok: true, method: 'recovery' });
  assert.deepEqual(store.calls.consumeRecoveryCode, [['u1', hashRecoveryCode('abcde-fghjk')]]);
  assert.deepEqual(await verifySecondFactor(store, user, { method: 'recovery', code: 'abcde-fghjk' }), { ok: false, status: 400, error: 'invalid_code' }, '一次性');
  assert.deepEqual(await verifySecondFactor(fakeStore({ recoveryHashes: ['h'] }), user, { method: 'recovery', code: 'x' }), { ok: false, status: 400, error: 'method_unavailable' }, '两步验证没开，恢复码也不收');
  // 验证器：off 门面拆不开密钥 → 503 mfa_unavailable，而不是放行或 400
  const { result } = await captureWarn(() => verifySecondFactor(store, user, { method: 'totp', code: '123456' }));
  assert.deepEqual(result, { ok: false, status: 503, error: 'mfa_unavailable' });
  assert.deepEqual(await verifySecondFactor(fakeStore(), user, { method: 'totp', code: '123456' }), { ok: false, status: 400, error: 'method_unavailable' });
});

test('登记会密封的实现（模拟 sovereignty）后：seal → open → 校验 → 记时间片，重放不认', async () => {
  const off = await createOffVaultPort();
  const sealed = new Map();
  registerVaultPort({
    ...off,
    secrets: {
      ...off.secrets,
      isConfigured: () => true,
      seal: (payload) => { const id = `sb1:${sealed.size + 1}`; sealed.set(id, structuredClone(payload)); return id; },
      open: (boxed) => { if (!sealed.has(boxed)) throw new Error('not sealed here'); return structuredClone(sealed.get(boxed)); },
    },
  }, { by: 'sovereignty' });

  assert.equal(totpAvailable(), true);
  const secret = generateTotpSecret();
  const boxed = sealTotpSecret(secret);
  assert.match(boxed, /^sb1:/);
  assert.notEqual(boxed, secret);
  assert.deepEqual(sealed.get(boxed), { type: 'totp', secret });
  assert.equal(openTotpSecret({ secret: boxed }), secret);
  assert.equal((await captureWarn(() => openTotpSecret({ secret: 'sb1:nope' }))).result, null, '拆不开回 null，不抛');

  const store = fakeStore({ totp: { id: 'f1', confirmed_at: 'then', secret: boxed, last_counter: -1 } });
  const user = { id: 'u1' };
  const nowMs = Date.now();
  const code = totpCode(secret, nowMs);
  assert.deepEqual(await verifySecondFactor(store, user, { method: 'totp', code }), { ok: true, method: 'totp' });
  assert.deepEqual(store.calls.touchTotpFactor, [['f1', totpCounter(nowMs)]], '记的是这枚码的时间片');
  assert.deepEqual(await verifySecondFactor(store, user, { method: 'totp', code }), { ok: false, status: 400, error: 'invalid_code' }, '同一个码不能用第二次');
  assert.deepEqual(await verifySecondFactor(store, user, { method: 'totp', code: '000000' }), { ok: false, status: 400, error: 'invalid_code' });
  assert.equal(store.calls.touchTotpFactor.length, 1);
});
