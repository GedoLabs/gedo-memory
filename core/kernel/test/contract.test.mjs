// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MODULES, LAYERS, SAME_LAYER_ALLOWED } from '../contract/modules.mjs';
import { assertManifest, assertManifestSet } from '../contract/manifest.mjs';
import { assertRoutes, HOST_KEYS, KERNEL_KEYS } from '../contract/host.mjs';
import { VAULT_HOOKS, assertVaultPort, createOffVaultPort, registerVaultPort, assertVaultReady, useOffVaultPort } from '../contract/vault-port.mjs';
import publicSurface from '../contract/public.json' with { type: 'json' };

test('模块清单与层序一致', () => {
  for (const m of MODULES) assert.ok(Number.isInteger(LAYERS[m]), m);
  for (const pair of SAME_LAYER_ALLOWED) { const [a, b] = pair.split('->'); assert.equal(LAYERS[a], LAYERS[b], pair); }
});

test('manifest：事件前缀、依赖方向、集合声明', () => {
  assert.throws(() => assertManifest({ name: 'tasks', layer: 6, contract: 1, events: ['intake.accepted'] }), /prefixed/);
  assert.throws(() => assertManifest({ name: 'tasks', layer: 6, contract: 1, deps: ['chat'] }), /not below/);
  assert.throws(() => assertManifest({ name: 'connect', layer: 5, contract: 1, collections: { x: { ownerKey: 'u', storage: 'ledger' } } }), /partition/);
  assertManifest({ name: 'avatar', layer: 6, contract: 1, deps: ['tasks'], events: ['avatar.visit'], collections: { oauth_clients: { ownerKey: 'user_id', seal: 'plain', why: 'ids only' } }, ports: ['identity'] });
  const set = assertManifestSet([
    { name: 'account', layer: 1, contract: 1, events: ['account.wiped'] },
    { name: 'tasks', layer: 6, contract: 1, deps: ['account'], subscribes: ['account.wiped'], collections: { tasks: { ownerKey: 'user_id' } } },
  ]);
  assert.equal(set.collectionOwner.get('tasks'), 'tasks');
  // 订的事件要有人发；内核自己发的（kernel.*）不在哪份 manifest 里，放行
  assertManifestSet([{ name: 'chat', layer: 7, contract: 1, subscribes: ['kernel.user_wrote'] }]);
  assert.throws(() => assertManifestSet([{ name: 'chat', layer: 7, contract: 1, subscribes: ['tasks.job_changed'] }]), /nobody publishes/);
  assert.throws(() => assertManifestSet([{ name: 'account', layer: 1, contract: 1, events: ['account.x'] }, { name: 'ops', layer: 8, contract: 1, events: ['account.x'] }]), /prefixed|published by both/);
});

test('路由与 host 形状', () => {
  assertRoutes([{ method: 'HEAD', path: '/mcp', auth: 'public', handler() {} }]);
  assert.throws(() => assertRoutes([{ method: 'GET', path: '/a', auth: 'user', handler() {} }, { method: 'GET', path: '/a', auth: 'user', handler() {} }]), /duplicate/);
  assert.deepEqual([...HOST_KEYS], ['module', 'kernel', 'modules', 'config', 'emit', 'on']);
  assert.ok(KERNEL_KEYS.includes('vault') && KERNEL_KEYS.includes('store'));
});

test('vault 门面：缺省只在 off 可用，enforce 没登记拒起', async () => {
  const off = await createOffVaultPort();
  assertVaultPort(off);
  for (const [g, names] of Object.entries(VAULT_HOOKS)) for (const n of names) assert.equal(typeof (g === 'sealFs' ? off.seal.fs : off[g])[n], 'function', `${g}.${n}`);
  assert.throws(() => assertVaultPort({ ...off, seal: { ...off.seal, fs: undefined } }), /missing seal\.fs/);
  assert.equal(off.seal.mode(), 'off');
  assert.deepEqual(off.seal.sealRow({ collection: 'tasks', row: { a: 1 }, ownerId: 'u', docId: 'd' }).row, { a: 1 });
  assert.throws(() => off.secrets.seal({ token: 'x' }), /refusing to store credentials in plaintext/);
  await useOffVaultPort();
  assert.equal(assertVaultReady('off'), 'off');
  assert.throws(() => assertVaultReady('enforce'), /refusing to start/);
  registerVaultPort({ ...off, seal: { ...off.seal, mode: () => 'enforce' } }, { by: 'sovereignty' });
  assert.equal(assertVaultReady('enforce'), 'enforce');
  assert.throws(() => assertVaultPort({ seal: {} }), /missing group|must be a function/);
});

test('public.json 覆盖内核的 11 个子模块名', () => {
  const subs = Object.keys(publicSurface.submodules);
  for (const s of subs) assert.ok(['http', 'identity', 'store', 'llm', 'jobs', 'events', 'notify', 'comms', 'vault', 'platform', 'db'].includes(s), s);
  assert.ok(publicSurface.totalSymbols > 300);
});
