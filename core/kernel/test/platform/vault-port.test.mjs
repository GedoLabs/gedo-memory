// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 两处反向引用切到 vault 门面之后的最小用例：credential-compensator（secrets 组）与 upload-blobs（seal 组）
 * 在 `await useOffVaultPort()` 之后能工作，且行为与旧代码 off 模式一致；再装一份假实现证明调用真的走门面。
 * 这两个文件 import 期要解析数据目录（store/data-dir.mjs），所以 GEDO_DATA_DIR 先于 import 设好、再动态 import。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-platform-vault-'));
process.env.GEDO_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.GEDO_DATA_DIR, { recursive: true });
for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME', 'R2_ENDPOINT', 'REDIS_HOST', 'VAULT_MODE',
  'CREDENTIAL_COMPENSATE_INTERVAL_MS', 'CREDENTIAL_COMPENSATE_MAX_RETRY']) delete process.env[k];

const VP = await import('../../contract/vault-port.mjs');
await VP.useOffVaultPort();
const Blobs = await import('../../platform/upload-blobs.mjs');
const Comp = await import('../../platform/credential-compensator.mjs');
const { hashPassword } = await import('../../identity/crypto.mjs');
const { dataPath } = await import('../../store/data-dir.mjs');

const QUEUE_FILE = dataPath('credential-compensation.json');
const UPLOADS_DIR = dataPath('uploads');
const HASH = hashPassword('correct-horse-battery');
const RECORD = { user_id: 'user-1', email: 'alice@x.com', password_hash: HASH };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 装一份带覆盖的门面实现；用完 useOffVaultPort() 恢复。 */
async function withPort(patch, fn) {
  const off = await VP.createOffVaultPort();
  VP.registerVaultPort({ ...off, ...Object.fromEntries(Object.entries(patch).map(([g, fns]) => [g, { ...off[g], ...fns }])) }, { by: 'sovereignty' });
  try { return await fn(); } finally { await VP.useOffVaultPort(); }
}
const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };

// ── credential-compensator ──────────────────────────────────────────────────

test('compensator（off 门面）：入队、校验、落盘是明文数组——与旧代码没配 SECRETS_MASTER_KEY 一致', () => {
  Comp.__resetCompensatorForTest();
  Comp.enqueueCompensation(RECORD);
  Comp.enqueueCompensation({ ...RECORD, user_id: 'user-2' });
  Comp.enqueueCompensation(null);
  Comp.enqueueCompensation({ email: 'a@x.com', password_hash: HASH });     // 缺 user_id
  Comp.enqueueCompensation({ user_id: 'u3', password_hash: HASH });        // 缺 email
  assert.equal(Comp.getCompensationQueueSize(), 2);
  const raw = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
  assert.ok(Array.isArray(raw), 'off port: secrets.isConfigured() is false → plain array, never a {sb} box');
  assert.equal(raw.length, 2);
  assert.deepEqual(raw[0].password_hash, HASH); assert.equal(raw[0].operation, 'create'); assert.equal(raw[0].retry_count, 0);
  Comp.__resetCompensatorForTest();
  assert.equal(Comp.getCompensationQueueSize(), 0); assert.equal(fs.existsSync(QUEUE_FILE), false);
});

test('compensator（off 门面）：start / stop 生命周期；Redis 不可用时 sweep 与重建都安静跳过', async () => {
  Comp.__resetCompensatorForTest();
  Comp.enqueueCompensation(RECORD);
  process.env.CREDENTIAL_COMPENSATE_INTERVAL_MS = '5';
  try {
    Comp.startCompensator();
    Comp.startCompensator();           // 重复调用不叠装、不炸
    await sleep(40);
    Comp.stopCompensator();
  } finally { delete process.env.CREDENTIAL_COMPENSATE_INTERVAL_MS; }
  assert.equal(Comp.getCompensationQueueSize(), 1, 'nothing swept: redis unavailable, record stays queued');
  Comp.__resetCompensatorForTest();
});

test('compensator：机器凭据封装走门面 secrets.{isConfigured,seal,open}——配了就整份封了落盘，起动时开回来', async () => {
  const box = (p) => `sb1:${Buffer.from(JSON.stringify(p)).toString('base64')}`;
  const unbox = (s) => JSON.parse(Buffer.from(String(s).slice(4), 'base64').toString('utf8'));
  await withPort({ secrets: { isConfigured: () => true, seal: box, open: unbox, isSealed: (v) => typeof v === 'string' && v.startsWith('sb1:') } }, async () => {
    Comp.__resetCompensatorForTest();
    Comp.enqueueCompensation(RECORD);
    const raw = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
    assert.equal(typeof raw.sb, 'string'); assert.ok(raw.sb.startsWith('sb1:'));
    assert.equal(unbox(raw.sb).rows[0].email, 'alice@x.com');
    assert.ok(!fs.readFileSync(QUEUE_FILE, 'utf8').includes(HASH.hash), 'the hash never lands in plaintext');
    // 进程重启的样子：内存空了、文件还在 → startCompensator 开回来
    Comp.__resetCompensatorForTest();
    fs.writeFileSync(QUEUE_FILE, JSON.stringify({ sb: box({ rows: [{ ...RECORD, operation: 'create', retry_count: 0, created_at: '2026-01-01T00:00:00.000Z' }] }) }));
    Comp.startCompensator(); Comp.stopCompensator();
    assert.equal(Comp.getCompensationQueueSize(), 1);
    Comp.__resetCompensatorForTest();
  });
});

test('compensator（off 门面）：盘上留着一份封过的队列而没有实现能开 → 警告、不装载、不崩', async () => {
  Comp.__resetCompensatorForTest();
  fs.writeFileSync(QUEUE_FILE, JSON.stringify({ sb: 'sb1:not-openable' }));
  await quiet(async () => { Comp.startCompensator(); Comp.stopCompensator(); });
  assert.equal(Comp.getCompensationQueueSize(), 0);
  Comp.__resetCompensatorForTest();
});

// ── upload-blobs ────────────────────────────────────────────────────────────

test('parseRange：单段、后缀、开区间、不满足、多段不支持', () => {
  assert.deepEqual(Blobs.parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(Blobs.parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(Blobs.parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(Blobs.parseRange('bytes=0-500', 100), { start: 0, end: 99 });
  assert.equal(Blobs.parseRange('bytes=200-300', 100), 'unsatisfiable');
  assert.equal(Blobs.parseRange('bytes=5-2', 100), 'unsatisfiable');
  assert.equal(Blobs.parseRange('bytes=-0', 100), 'unsatisfiable');
  assert.equal(Blobs.parseRange('bytes=0-9,20-29', 100), null);
  assert.equal(Blobs.parseRange('bytes=-', 100), null); assert.equal(Blobs.parseRange('', 100), null); assert.equal(Blobs.parseRange(undefined, 100), null);
});

test('upload-blobs（off 门面，无对象存储）：写本地 → stat → 回发解析 → 整读 → 删，字节一字不变', async () => {
  const name = 'chat_abcdef12_1700000000000.txt';
  const body = Buffer.from('hello upload 上传件');
  assert.deepEqual(Blobs.writeLocalUpload(name, body, { ownerId: 'user-1' }), { path: `/public/v1/uploads/${name}`, bytes: body.length });
  assert.ok(fs.readFileSync(path.join(UPLOADS_DIR, name)).equals(body), 'off mode: bytes on disk are the plaintext');
  assert.deepEqual(await Blobs.statUploadBlob(name), { stored: 'local', bytes: body.length });
  const serve = Blobs.resolveUploadForServe(name);
  assert.deepEqual(serve, { local: path.join(UPLOADS_DIR, name), size: body.length, sealed: null });
  assert.ok((await Blobs.readUploadBuffer(name)).equals(body));
  assert.equal(await Blobs.readUploadBuffer(name, { maxBytes: 4 }), 'too_large');
  const r2 = await Blobs.writeUploadBlob('dlv_abcdef12_2.bin', Buffer.from([1, 2, 3]), { ownerId: 'user-1' });
  assert.deepEqual(r2, { path: '/public/v1/uploads/dlv_abcdef12_2.bin', stored: 'local', bytes: 3 });
  assert.equal(await Blobs.deleteUploadBlob(name), 1);
  assert.equal(await Blobs.deleteUploadBlob('dlv_abcdef12_2.bin'), 1);
  assert.equal(await Blobs.statUploadBlob(name), false);
  assert.equal(Blobs.resolveUploadForServe(name), null);
  assert.equal(await Blobs.readUploadBuffer(name), null);
  assert.equal(await Blobs.deleteUploadBlob(name), 0, 'idempotent');
});

test('upload-blobs：名字只许一段', async () => {
  for (const bad of ['../x', 'a/b', '.', '..', '', null]) {
    assert.throws(() => Blobs.writeLocalUpload(bad, Buffer.from('x')), /invalid upload name/);
    await assert.rejects(Blobs.writeUploadBlob(bad, Buffer.from('x')), /invalid upload name/);
    assert.equal(await Blobs.deleteUploadBlob(bad), 0);
    assert.equal(await Blobs.statUploadBlob(bad), false);
    assert.equal(Blobs.resolveUploadForServe(bad), null);
    assert.equal(await Blobs.readUploadBuffer(bad), null);
  }
  assert.equal(Blobs.objectKeyOf('x.png'), 'uploads/x.png');
});

test('upload-blobs：密封真的走门面 seal.{prepareUploadBytes,openUpload,readUploadHeader,uploadPlainSize,isSealableUploadName,mode}', async () => {
  const MAGIC = Buffer.from('SEAL');
  const sealed = (buf) => buf.length >= 4 && buf.subarray(0, 4).equals(MAGIC);
  await withPort({
    seal: {
      mode: () => 'enforce',
      isSealableUploadName: (n) => String(n).startsWith('chat_'),
      prepareUploadBytes: (name, bytes) => (String(name).startsWith('chat_') ? Buffer.concat([MAGIC, bytes]) : bytes),
      openUpload: (_name, buf) => (sealed(buf) ? buf.subarray(4) : buf),
      readUploadHeader: (fp) => { const b = fs.readFileSync(fp); return sealed(b) ? { owner: 'user-1', version: 1, size: b.length - 4 } : null; },
      uploadPlainSize: (fp) => { const b = fs.readFileSync(fp); return sealed(b) ? b.length - 4 : b.length; },
    },
  }, async () => {
    const body = Buffer.from('private attachment');
    Blobs.writeLocalUpload('chat_sealme_1.txt', body, { ownerId: 'user-1' });
    const onDisk = fs.readFileSync(path.join(UPLOADS_DIR, 'chat_sealme_1.txt'));
    assert.ok(sealed(onDisk) && !onDisk.equals(body), 'bytes on disk went through prepareUploadBytes');
    assert.deepEqual(await Blobs.statUploadBlob('chat_sealme_1.txt'), { stored: 'local', bytes: body.length });
    const serve = Blobs.resolveUploadForServe('chat_sealme_1.txt');
    assert.equal(serve.size, body.length); assert.deepEqual(serve.sealed, { owner: 'user-1', version: 1, size: body.length });
    assert.ok((await Blobs.readUploadBuffer('chat_sealme_1.txt')).equals(body), 'readUploadBuffer opens through the facade');
    assert.equal(await Blobs.readUploadBuffer('chat_sealme_1.txt', { maxBytes: body.length - 1 }), 'too_large', 'limit compares the plaintext size from the header');
    // 公开件不封：prepareUploadBytes 原样
    Blobs.writeLocalUpload('me_avatar_1.png', body);
    assert.ok(fs.readFileSync(path.join(UPLOADS_DIR, 'me_avatar_1.png')).equals(body));
    await Blobs.deleteUploadBlob('chat_sealme_1.txt'); await Blobs.deleteUploadBlob('me_avatar_1.png');
  });
});
