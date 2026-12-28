// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * email.service 里不碰 store、不出网的部分：退订 token（HKDF 派生密钥签 + 带 scope；验签两种签名都认、scope 必须是 email_unsub）
 * 与 sendFeedbackReward 没邮箱时的早退。
 *
 * email.service 经 store/index.mjs 间接 import data-dir.mjs，后者在 import 期要 GEDO_DATA_DIR（store 车道有意为之）——
 * 这里给一个空的临时目录再动态 import；JWT_SECRET 也要在 import 前定下（模块顶上派生退订密钥）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signJwt, verifyJwt, deriveTokenSecret } from '../../identity/crypto.mjs';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-comms-tokens-'));
process.env.GEDO_DATA_DIR = dataDir;
const ROOT_SECRET = 'kernel-comms-test-root-secret';
process.env.JWT_SECRET = ROOT_SECRET;
const svc = await import('../../comms/email.service.mjs');
test.after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

test('unsubscribeToken：派生密钥签的长效 JWT，带 scope=email_unsub；verify 还原 userId', () => {
  const tok = svc.unsubscribeToken('user_123');
  assert.equal(svc.verifyUnsubscribeToken(tok), 'user_123');
  // 不是会话密钥直签：用根密钥验不过，用派生密钥验得过
  assert.equal(verifyJwt(tok, ROOT_SECRET).ok, false);
  const derived = deriveTokenSecret(ROOT_SECRET, 'gedo-email-unsubscribe-token-v1');
  const v = verifyJwt(tok, derived);
  assert.equal(v.ok, true);
  assert.equal(v.payload.scope, 'email_unsub');
  assert.equal(v.payload.sub, 'user_123');
  assert.ok(v.payload.exp - v.payload.iat >= 60 * 60 * 24 * 365 * 5 - 5, '五年有效');
});

test('verifyUnsubscribeToken：2026-09-30 之前根密钥直签的旧 token 仍认（要带 scope）；会话 token 当不了退订 token', () => {
  const legacy = signJwt({ sub: 'user_old', scope: 'email_unsub' }, ROOT_SECRET, { expiresInSec: 3600 });
  assert.equal(svc.verifyUnsubscribeToken(legacy), 'user_old');
  const session = signJwt({ sub: 'user_old' }, ROOT_SECRET, { expiresInSec: 3600 });
  assert.equal(svc.verifyUnsubscribeToken(session), null, '没有 scope 的会话 token');
  const wrongScope = signJwt({ sub: 'user_old', scope: 'session' }, ROOT_SECRET, { expiresInSec: 3600 });
  assert.equal(svc.verifyUnsubscribeToken(wrongScope), null);
  const derived = deriveTokenSecret(ROOT_SECRET, 'gedo-email-unsubscribe-token-v1');
  const noSub = signJwt({ scope: 'email_unsub' }, derived, { expiresInSec: 3600 });
  assert.equal(svc.verifyUnsubscribeToken(noSub), null, 'sub 缺失');
});

test('verifyUnsubscribeToken：过期、乱串、别的密钥 → null，不抛', () => {
  const expired = signJwt({ sub: 'u', scope: 'email_unsub' }, ROOT_SECRET, { expiresInSec: -10 });
  assert.equal(svc.verifyUnsubscribeToken(expired), null);
  const other = signJwt({ sub: 'u', scope: 'email_unsub' }, 'some-other-secret', { expiresInSec: 3600 });
  assert.equal(svc.verifyUnsubscribeToken(other), null);
  for (const junk of ['', 'a.b', 'a.b.c', undefined, null, 42]) assert.equal(svc.verifyUnsubscribeToken(junk), null, String(junk));
});

test('sendFeedbackReward：没有邮箱直接 skipped（不碰 store、不渲染、不发）', async () => {
  assert.deepEqual(await svc.sendFeedbackReward({ id: 'u1' }, { ref: 'FB-1', rewardText: 'x' }), { ok: false, skipped: true, reason: 'no_email' });
  assert.deepEqual(await svc.sendFeedbackReward(null, {}), { ok: false, skipped: true, reason: 'no_email' });
});

test('公开面形状：20 个 send*（12-13 加 sendDataExportReady；12-04 加 sendAccountSuspended / sendAccountRestored；12-02 加 sendInboundForm） + 2 个退订 token，全是函数', () => {
  const names = Object.keys(svc).sort();
  assert.equal(names.filter((n) => n.startsWith('send')).length, 20);
  assert.ok(names.includes('unsubscribeToken') && names.includes('verifyUnsubscribeToken'));
  for (const n of names) assert.equal(typeof svc[n], 'function', n);
});
