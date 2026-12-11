// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * identity/registration-gate.mjs：注册闸门——常青码 / 强制邀请开关 / 开放注册容量是 import 期读的 env（子进程里测），
 * inviteRequired 的判定用假 store 在进程内测（只在 cloud 版、达量后才要码；占着名额的邮箱豁免；REQUIRE_INVITE 一律要）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { INVITE_CODES, OPEN_REG_MAX_USERS, REQUIRE_INVITE, createInviteRequired } from '../../identity/registration-gate.mjs';
import { withEnv } from './_support.mjs';

const GATE_URL = pathToFileURL(new URL('../../identity/registration-gate.mjs', import.meta.url).pathname).href;

function loadInChild(env) {
  const script = `
    const m = await import(${JSON.stringify(GATE_URL)});
    const need = m.createInviteRequired({ store: { registrationStats: () => ({ consumed: 0 }), emailHoldsSpot: () => true } });
    console.log(JSON.stringify({ codes: m.INVITE_CODES, req: m.REQUIRE_INVITE, max: m.OPEN_REG_MAX_USERS, forced: need('held@example.com') }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 15_000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim());
}

test('env 解析（子进程）：常青码逗号分隔去空白、强制开关只认 true、容量默认 1000、非法 = 不限量', () => {
  assert.deepEqual(loadInChild({ INVITE_CODES: ' alpha, beta ,,', REQUIRE_INVITE: 'true', OPEN_REG_MAX_USERS: '5', GEDO_EDITION: 'oss' }),
    { codes: ['alpha', 'beta'], req: true, max: 5, forced: true });
  assert.deepEqual(loadInChild({}), { codes: [], req: false, max: 1000, forced: false });
  assert.deepEqual(loadInChild({ REQUIRE_INVITE: 'TRUE', OPEN_REG_MAX_USERS: 'abc' }), { codes: [], req: false, max: 0, forced: false });
  assert.equal(loadInChild({ OPEN_REG_MAX_USERS: '-3' }).max, 0);
});

test('inviteRequired：cloud 版达量才要码；占着名额的邮箱豁免；oss 不限量', async (t) => {
  if (REQUIRE_INVITE) { t.skip('当前进程 REQUIRE_INVITE=true，闸门恒为真'); return; }
  if (OPEN_REG_MAX_USERS <= 0) { t.skip('当前进程 OPEN_REG_MAX_USERS 为不限量'); return; }
  assert.ok(Array.isArray(INVITE_CODES));
  const mk = (consumed, held = []) => createInviteRequired({ store: { registrationStats: () => ({ consumed }), emailHoldsSpot: (e) => held.includes(e) } });
  await withEnv({ GEDO_EDITION: undefined }, () => {
    assert.equal(mk(0)(), false);
    assert.equal(mk(OPEN_REG_MAX_USERS - 1)('x@y.co'), false);
    assert.equal(mk(OPEN_REG_MAX_USERS)(), true);
    assert.equal(mk(OPEN_REG_MAX_USERS)('x@y.co'), true);
    assert.equal(mk(OPEN_REG_MAX_USERS, ['held@y.co'])('held@y.co'), false, '留过邮箱 / 存过档的名额已经计入容量');
    assert.equal(mk(OPEN_REG_MAX_USERS + 50, ['held@y.co'])('held@y.co'), false);
  });
  await withEnv({ GEDO_EDITION: 'oss' }, () => {
    assert.equal(mk(OPEN_REG_MAX_USERS * 10)(), false);
  });
});
