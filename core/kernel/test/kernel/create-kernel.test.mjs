// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 孤立起动（§10.2 ③）：真内核在干净环境里装得起来、形状与假内核一致、几条机制能走通。
 * DATA_DIR 在 import 期定死，所以先设 GEDO_DATA_DIR 再动态 import。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fakeRes } from '../http/_helpers.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-boot-'));
process.env.GEDO_DATA_DIR = tmp;
process.env.STORE_BACKEND = 'json';
delete process.env.VAULT_MODE;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { createKernel } = await import('../../index.mjs');
const { KERNEL_KEYS } = await import('../../contract/host.mjs');
const { createFakeKernel } = await import('../../../testkit/fake-kernel.mjs');

test('createKernel：KERNEL_KEYS 齐、与假内核同形的入口都在', async () => {
  const k = await createKernel({ config: { edition: 'test' } });
  for (const key of KERNEL_KEYS) assert.ok(key in k, key);
  const fake = createFakeKernel();
  for (const key of ['store', 'llm', 'events', 'jobs', 'http', 'notify', 'comms', 'identity', 'platform', 'log']) assert.equal(typeof k[key], typeof fake[key], key);
  for (const f of ['scoped']) assert.equal(typeof k.store[f], 'function', `store.${f}`);
  for (const f of ['complete', 'stream', 'embed', 'registerKeyProvider']) assert.equal(typeof k.llm[f], 'function', `llm.${f}`);
  for (const f of ['emit', 'on']) assert.equal(typeof k.events[f], 'function', `events.${f}`);
  assert.equal(typeof k.jobs.enqueue, 'function');
  for (const f of ['sendJson', 'sendError', 'readBody']) assert.equal(typeof k.http[f], 'function', `http.${f}`);
  assert.equal(typeof k.notify.send, 'function');
  assert.equal(typeof k.comms.email, 'function');
  for (const f of ['userOf', 'tierOf', 'langOf', 'tzOf']) assert.equal(typeof k.identity[f], 'function', `identity.${f}`);
  for (const f of ['flags', 'metrics', 'clock', 'rng']) assert.ok(k.platform[f], `platform.${f}`);
  for (const f of ['info', 'warn', 'error', 'child']) assert.equal(typeof k.log[f], 'function', `log.${f}`);
  assert.equal(typeof k.log.child({ module: 'x' }).info, 'function');
});

test('createKernel：off 模式自动装缺省门面；vault 是惰性代理', async () => {
  const k = await createKernel();
  assert.equal(k.vault.seal.mode(), 'off');
  assert.equal(typeof k.vault.seal.fs.readFileSync, 'function');
  assert.equal(await k.vault.unlock.ensureSession(), true);
  assert.ok('seal' in k.vault);
});

test('createKernel：store.scoped 在真引擎上走通（写进 GEDO_DATA_DIR/store.json）', async () => {
  const k = await createKernel();
  const s = k.store.scoped('demo', { demoRows: { ownerKey: 'user_id' } });
  const row = s.col('demoRows').insert({ user_id: 'u1', n: 1 });
  assert.ok(row.id);
  assert.equal(s.col('demoRows').count({ user_id: 'u1' }), 1);
  assert.ok(JSON.parse(fs.readFileSync(path.join(tmp, 'store.json'), 'utf8')).demoRows.length >= 1);
  assert.throws(() => k.store.scoped('other', { demoRows: { ownerKey: 'user_id' } }), /owned by both/);
});

test('createKernel：events 总线、http 响应、identity 兜底与 bind、platform 杂项', async () => {
  const k = await createKernel();
  const got = [];
  const off = k.events.on('kernel.test_event', (p) => got.push(p));
  k.events.emit('kernel.test_event', { user_id: 'u' });
  off();
  k.events.emit('kernel.test_event', { user_id: 'u2' });
  assert.deepEqual(got, [{ user_id: 'u' }]);
  const res = { headers: {}, setHeader(k2, v) { this.headers[k2] = v; }, writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); return this; }, end(body) { this.body = body; } };
  k.http.sendError(res, 402, 'quota_exceeded', 'no credits');
  assert.equal(res.statusCode, 402);
  assert.deepEqual(JSON.parse(res.body), { error: 'quota_exceeded', message: 'no credits' });
  assert.equal(k.identity.userOf({ user: { id: 'u' } }).id, 'u');
  assert.equal(k.identity.userOf({}), null);
  assert.equal(k.identity.tierOf('u'), 'free');
  k.identity.bind({ tierOf: () => 'ultra' });
  assert.equal(k.identity.tierOf('u'), 'ultra');
  assert.equal(k.platform.flags.isEnabled('NOPE_FLAG', 'u'), false);
  assert.equal(typeof k.platform.clock.now(), 'number');
  assert.match(k.platform.randomId(), /^[0-9a-f-]{36}$/);
  assert.equal(k.platform.normalizeLang('zh'), 'zh');
  assert.equal(typeof k.llm.IMAGE_COST_USD.high, 'number');
  assert.throws(() => k.comms.email('a@b.c', 'NoSuchTemplate'), /unknown template/);
  assert.equal(typeof k.comms.templates.sendEmailCode, 'function');
});

test('createKernel：干净 env 的子进程里也能起（只给 PATH 与一个空的 GEDO_DATA_DIR）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-boot-child-'));
  const script = `const { createKernel } = await import(${JSON.stringify(path.join(ROOT, 'index.mjs'))});
const k = await createKernel();
console.log(JSON.stringify({ keys: Object.keys(k).length, vault: k.vault.seal.mode(), backend: k.store.backend() }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { PATH: process.env.PATH, NODE_ENV: 'test', GEDO_DATA_DIR: dir }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.vault, 'off');
  assert.equal(out.backend, 'json');
  assert.ok(out.keys >= KERNEL_KEYS.length);
});

test('createKernel：没配数据根拒起', () => {
  const script = `const { createKernel } = await import(${JSON.stringify(path.join(ROOT, 'index.mjs'))});
try { await createKernel(); console.log('started'); } catch (e) { console.log(e.code); }`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { PATH: process.env.PATH, NODE_ENV: 'test' }, cwd: os.tmpdir(), encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'GEDO_DATA_DIR_UNRESOLVED');
});

test('createKernel：配了 jwtSecret 就装会话守卫（requireUser / requireUserOrPatScope / optionalUserId），公开路由没带 token 认成没登录；http 门面有 personaRateAllow / emailCodeRateAllow；identity.emailCodes 能发能验', async () => {
  const k = await createKernel({ config: { edition: 'test', jwtSecret: 'kernel-boot-test-secret' } });
  for (const f of ['requireUser', 'requireUserOrPatScope', 'optionalUserId']) assert.equal(typeof k.identity[f], 'function', `identity.${f}`);
  assert.equal(k.identity.optionalUserId({ headers: {} }), null);
  assert.equal(typeof k.http.personaRateAllow, 'function');
  assert.equal(typeof k.http.emailCodeRateAllow, 'function');
  assert.equal(k.http.emailCodeRateAllow('boot-probe'), true);
  const issued = k.identity.emailCodes.issue({ purpose: 'persona_request', email: 'boot@ex.com', cooldownMs: 0 });
  assert.ok(issued.code);
  const row = k.identity.emailCodes.consume({ purpose: 'persona_request', email: 'boot@ex.com', code: issued.code });
  assert.equal(row.error, undefined);
  assert.ok(row.consumed_at);
  const touched = [];
  k.identity.bind({ touchUser: (id) => touched.push(id) });
  k.identity.touchUser('u1');
  assert.deepEqual(touched, ['u1']);
});

test('createKernel：http 门面有 serveUpload / createUploadRoutes / registerPageWrap（11-10 认领）；路由是 GET /public/v1/uploads/:file、auth public；off 门面下私有件没签名 404、公开件缺文件 404', async () => {
  const k = await createKernel({ config: { edition: 'test' } });
  assert.equal(typeof k.http.serveUpload, 'function');
  assert.equal(typeof k.http.registerPageWrap, 'function');
  const routes = k.http.createUploadRoutes();
  assert.deepEqual(routes.map((r) => [r.method, r.path, r.auth]), [['GET', '/public/v1/uploads/:file', 'public']]);
  const run = async (file, search = '') => {
    const res = fakeRes({});
    await routes[0].handler({ headers: {} }, res, { u: new URL(`http://x/public/v1/uploads/${file}${search}`), params: { file } });
    return res;
  };
  assert.equal((await run('chat_u1_a.png')).status, 404);          // 私有件没签名
  assert.equal((await run('no-such-public-file.png')).status, 404); // 公开件本地也没有
});

test('createKernel：scoped 句柄与门面都有 dropRequestCache；off 门面带可选挂点 parseUploadHeader / isSealedUpload / sealOwnedBlob', async () => {
  const k = await createKernel({ config: { edition: 'test' } });
  assert.equal(typeof k.store.dropRequestCache, 'function');
  assert.equal(typeof k.store.scoped('gap-probe', {}).dropRequestCache, 'function');
  const { createOffVaultPort, VAULT_HOOKS_OPTIONAL } = await import('../../contract/vault-port.mjs');
  const off = await createOffVaultPort();
  for (const f of VAULT_HOOKS_OPTIONAL.seal) assert.equal(typeof off.seal[f], 'function', `seal.${f}`);
  assert.equal(off.seal.isSealedUpload(Buffer.from('x')), false);
  assert.equal(off.seal.sealOwnedBlob('a.bin', Buffer.from('x')).toString(), 'x');
});

test('createKernel：identity.securityEvents 只在有切片给 addSecurityEvent 时出现（没有时 memory 退回自己的进程内记录，而不是交给会丢的空实现）', async () => {
  const k = await createKernel({ config: { edition: 'test' } });
  const E = await import('../../store/engine.mjs');
  const had = typeof k.store.Store().addSecurityEvent === 'function';
  if (!had) {
    assert.equal(k.identity.securityEvents, undefined);
    const rows = [];
    E.registerStoreSlice('secprobe', { collections: { secprobe_rows: { shared: true, why: 'test' } }, methods: () => ({ addSecurityEvent: (r) => { rows.push(r); return { id: 'e1', ...r }; } }) });
    assert.equal(typeof k.identity.securityEvents?.add, 'function');
    assert.deepEqual(k.identity.securityEvents.add({ type: 'data_exported', user_id: 'u1' }), { id: 'e1', type: 'data_exported', user_id: 'u1' });
    assert.equal(rows.length, 1);
  } else assert.equal(typeof k.identity.securityEvents.add, 'function');
});
