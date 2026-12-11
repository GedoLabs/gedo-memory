// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 上传件回发（kernel.http.serveUpload / createUploadRoutes）。
 * 老家：旧树 domains/public/routes.mjs 的 serveUpload 闭包与 GET /public/v1/uploads/:file；旧测试 test/storage-serving.test.mjs、
 * test/uploads-access-control.test.mjs 钉的行为在这里按注入的假依赖复钉（本地卷用真文件，对象存储 / 密封用假）。
 * UPLOADS_DIR 在 import 期按 store/data-dir 定死，所以先设 GEDO_DATA_DIR 再 import。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-serve-upload-'));
process.env.GEDO_DATA_DIR = dataDir;
const { UPLOADS_DIR, ensureUploadsDir } = await import('../../http/uploads.mjs');
const { createServeUpload, createUploadRoutes, registerPageWrap, PAGE_WRAP_MAX_BYTES, uploadDisplayName } = await import('../../http/serve-upload.mjs');
const { useOffVaultPort, vaultPort } = await import('../../contract/vault-port.mjs');
const platform = await import('../../platform/index.mjs');
after(() => { registerPageWrap(null); fs.rmSync(dataDir, { recursive: true, force: true }); });
await useOffVaultPort();
ensureUploadsDir();

/** 够 pipe 用的响应替身：真 Writable，记状态、头、正文。 */
function captureRes() {
  const chunks = [];
  const res = new Writable({ write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
  res.status = null; res.headers = null; res.destroyed2 = false;
  res.writeHead = (status, headers) => { res.status = status; res.headers = { ...headers }; return res; };
  res.done = new Promise((resolve) => res.on('finish', resolve));
  Object.defineProperty(res, 'text', { get: () => Buffer.concat(chunks).toString('utf8') });
  return res;
}
const jsonOf = (res) => JSON.parse(res.text);

const sendJson = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
const corsHeaders = () => ({ 'access-control-allow-origin': '*' });

const baseDeps = (over = {}) => ({
  sendJson, corsHeaders,
  resolveUploadForServe: platform.resolveUploadForServe, readUploadBuffer: platform.readUploadBuffer, getObject: async () => null, parseRange: platform.parseRange,
  vault: vaultPort, warn: () => {},
  ...over,
});

const put = (name, body) => { fs.writeFileSync(path.join(UPLOADS_DIR, name), body); return name; };

test('本地公开件：200 + 内容 + 公共缓存头；私有件：private 缓存、不带 Referer、不让索引', async () => {
  const serve = createServeUpload(baseDeps());
  const pub = put('avatar_1.png', Buffer.from('PNGDATA-0123456789'));
  const r1 = captureRes();
  await serve({ headers: {} }, r1, pub, { private_: false });
  await r1.done;
  assert.equal(r1.status, 200);
  assert.equal(r1.text, 'PNGDATA-0123456789');
  assert.equal(r1.headers['content-type'], 'image/png');
  assert.equal(r1.headers['cache-control'], 'public, max-age=86400');
  assert.equal(r1.headers['content-length'], String(18));
  assert.equal(r1.headers['accept-ranges'], 'bytes');

  const priv = put('chat_u1_shot.png', Buffer.from('SECRET'));
  const r2 = captureRes();
  await serve({ headers: {} }, r2, priv, { private_: true });
  await r2.done;
  assert.equal(r2.headers['cache-control'], 'private, max-age=300');
  assert.equal(r2.headers['referrer-policy'], 'no-referrer');
  assert.equal(r2.headers['x-robots-tag'], 'noindex, nofollow');
});

test('分段请求：单段 206 + content-range；越界 416；多段 / 写错回整文件', async () => {
  const serve = createServeUpload(baseDeps());
  const name = put('clip_1.mp4', Buffer.from('0123456789'));
  const r1 = captureRes();
  await serve({ headers: { range: 'bytes=2-5' } }, r1, name, {});
  await r1.done;
  assert.equal(r1.status, 206);
  assert.equal(r1.text, '2345');
  assert.equal(r1.headers['content-range'], 'bytes 2-5/10');
  assert.equal(r1.headers['content-length'], '4');

  const r2 = captureRes();
  await serve({ headers: { range: 'bytes=50-60' } }, r2, name, {});
  assert.equal(r2.status, 416);
  assert.equal(r2.headers['content-range'], 'bytes */10');

  const r3 = captureRes();
  await serve({ headers: { range: 'bytes=0-1,4-5' } }, r3, name, {});
  await r3.done;
  assert.equal(r3.status, 200);
  assert.equal(r3.text, '0123456789');
});

test('文件不存在：404；分享链接给的名字进 content-disposition，缓存策略可盖掉', async () => {
  const serve = createServeUpload(baseDeps());
  const r0 = captureRes();
  await serve({ headers: {} }, r0, 'nope.png', {});
  assert.equal(r0.status, 404);
  assert.deepEqual(jsonOf(r0), { error: 'not_found' });

  const name = put('sbx_u1_ab12_report.pdf', Buffer.from('%PDF-1.4'));
  const r1 = captureRes();
  await serve({ headers: {} }, r1, name, { private_: true, downloadName: '季度 报告.pdf', cacheControl: 'no-store' });
  await r1.done;
  assert.match(r1.headers['content-disposition'], /^inline; filename\*=UTF-8''%E5%AD%A3%E5%BA%A6%20%E6%8A%A5%E5%91%8A\.pdf$/);
  assert.equal(r1.headers['cache-control'], 'no-store');
});

test('对象存储：视频 302 预签名（不缓存）；其余经我们取来回发并带我们自己的头；取不到 404 / 查不通 502', async () => {
  const redirect = captureRes();
  await createServeUpload(baseDeps({ resolveUploadForServe: () => ({ redirect: 'https://r2.example/x?sig=1' }) }))({ headers: {} }, redirect, 'v.mp4', { private_: true });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, 'https://r2.example/x?sig=1');
  assert.equal(redirect.headers['cache-control'], 'private, no-store');

  const body = new Response('OBJECT-BYTES', { status: 200, headers: { 'content-length': '12', etag: '"e1"' } });
  const ok = captureRes();
  await createServeUpload(baseDeps({ resolveUploadForServe: () => ({ object: 'uploads/doc.pdf' }), getObject: async () => ({ status: 200, headers: body.headers, body: body.body }) }))({ headers: {} }, ok, 'doc.pdf', {});
  await ok.done;
  assert.equal(ok.status, 200);
  assert.equal(ok.text, 'OBJECT-BYTES');
  assert.equal(ok.headers.etag, '"e1"');
  assert.equal(ok.headers['content-type'], 'application/pdf');

  const miss = captureRes();
  await createServeUpload(baseDeps({ resolveUploadForServe: () => ({ object: 'uploads/x.pdf' }), getObject: async () => null }))({ headers: {} }, miss, 'x.pdf', {});
  assert.equal(miss.status, 404);

  const warned = [];
  const bad = captureRes();
  await createServeUpload(baseDeps({ resolveUploadForServe: () => ({ object: 'uploads/x.pdf' }), getObject: async () => { throw Object.assign(new Error('boom'), { code: 'ETIMEDOUT' }); }, warn: (e, f) => warned.push([e, f]) }))({ headers: {} }, bad, 'x.pdf', {});
  assert.equal(bad.status, 502);
  assert.deepEqual(jsonOf(bad), { error: 'storage_unavailable' });
  // 事件名要过内核 log 的口径（否则变成 invalid_event 丢原因）
  assert.match(warned[0][0], /^[A-Za-z0-9][A-Za-z0-9_.:/#+-]{0,79}$/);
  assert.deepEqual(warned[0][1], { file: 'x.pdf', reason: 'ETIMEDOUT' });
});

test('密封件：属主钥匙要不到就停（调用方已经回过包，这里什么都不再写）；要到了按块解密流出', async () => {
  const sealed = { owner: 'u1', size: 6 };
  const calls = [];
  const denied = captureRes();
  const r = await createServeUpload(baseDeps({
    resolveUploadForServe: () => ({ local: path.join(UPLOADS_DIR, 'chat_u1_a.png'), size: 6, sealed }),
    vault: () => ({ seal: {}, unlock: { ensureSession: async (_req, _res, owner, opts) => { calls.push([owner, opts]); return false; } } }),
  }))({ headers: {} }, denied, 'chat_u1_a.png', { private_: true });
  assert.equal(r, undefined);
  assert.equal(denied.status, null);
  assert.deepEqual(calls, [['u1', { purpose: 'share' }]]);

  const { Readable } = await import('node:stream');
  const ok = captureRes();
  await createServeUpload(baseDeps({
    resolveUploadForServe: () => ({ local: path.join(UPLOADS_DIR, 'chat_u1_a.png'), size: 6, sealed }),
    vault: () => ({ seal: { createUploadReadStream: (_fp, _file, o) => Readable.from([Buffer.from('PLAIN!').subarray(o.start ?? 0, (o.end ?? 5) + 1)]) }, unlock: { ensureSession: async () => true } }),
  }))({ headers: { range: 'bytes=1-3' } }, ok, 'chat_u1_a.png', { private_: true });
  await ok.done;
  assert.equal(ok.status, 206);
  assert.equal(ok.text, 'LAI');
});

test('对象存储里可能是密文的私有件：整份取来、解开、内存里按 Range 切；开头认出属主就先要钥匙', async () => {
  const cipher = Buffer.from('CIPHER');
  const stream = () => new Response(cipher).body;
  let ensured = null;
  const vault = () => ({
    seal: { parseUploadHeader: (b) => (b.toString() === 'CIPHER' ? { owner: 'u9' } : null), openUpload: () => Buffer.from('0123456789') },
    unlock: { ensureSession: async (_q, _s, owner) => { ensured = owner; return true; } },
  });
  const res = captureRes();
  await createServeUpload(baseDeps({ resolveUploadForServe: () => ({ object: 'uploads/chat_u9_b.png', mayBeSealed: true }), getObject: async () => ({ status: 200, headers: new Headers(), body: stream() }), vault }))({ headers: { range: 'bytes=3-6' } }, res, 'chat_u9_b.png', { private_: true });
  assert.equal(ensured, 'u9');
  assert.equal(res.status, 206);
  assert.equal(res.headers['content-range'], 'bytes 3-6/10');
  assert.equal(res.text, '3456');
});

test('html 直开：挂了壳页就回壳页（头用壳页的）；没挂 / 下载 / 不是文档请求 / 太大都照原样回发（头里带 sandbox 策略）', async () => {
  const name = put('sbx_u1_ab12_page.html', Buffer.from('<h1>hi</h1><script>alert(1)</script>'));
  const serve = createServeUpload(baseDeps());

  const raw = captureRes();
  await serve({ headers: { 'sec-fetch-dest': 'document' } }, raw, name, { private_: true });
  await raw.done;
  assert.equal(raw.text, '<h1>hi</h1><script>alert(1)</script>');
  assert.match(raw.headers['content-security-policy'] || '', /^sandbox;/);
  assert.equal(raw.headers['cache-control'], 'private, max-age=300, no-transform');
  assert.equal(raw.headers.vary, 'sec-fetch-dest, accept');

  const seen = [];
  registerPageWrap({
    wants: (h) => h['sec-fetch-dest'] === 'document',
    build: ({ page, title }) => { seen.push({ page, title }); return `<shell>${title}</shell>`; },
    headers: () => ({ 'content-type': 'text/html; charset=utf-8', 'x-shell': '1' }),
  });
  const shell = captureRes();
  await serve({ headers: { 'sec-fetch-dest': 'document' } }, shell, name, { private_: true });
  assert.equal(shell.status, 200);
  assert.equal(shell.headers['x-shell'], '1');
  assert.equal(shell.headers['content-length'], String(Buffer.byteLength('<shell>page.html</shell>')));
  assert.equal(seen[0].title, 'page.html');           // 落盘名里的属主前缀不进壳页标题
  assert.equal(seen[0].page, '<h1>hi</h1><script>alert(1)</script>');

  const dl = captureRes();
  await serve({ headers: { 'sec-fetch-dest': 'document' } }, dl, name, { private_: true, download: true });
  await dl.done;
  assert.equal(dl.text, '<h1>hi</h1><script>alert(1)</script>');   // 下载拿原文
  const fetched = captureRes();
  await serve({ headers: { 'sec-fetch-dest': 'empty' } }, fetched, name, { private_: true });
  await fetched.done;
  assert.equal(fetched.text, '<h1>hi</h1><script>alert(1)</script>');

  const big = captureRes();
  await createServeUpload(baseDeps({ readUploadBuffer: async () => 'too_large' }))({ headers: { 'sec-fetch-dest': 'document' } }, big, name, { private_: true });
  await big.done;
  assert.equal(big.text, '<h1>hi</h1><script>alert(1)</script>');

  assert.equal(PAGE_WRAP_MAX_BYTES, 5 * 1024 * 1024);
  assert.throws(() => registerPageWrap({ wants() {} }), /needs wants \/ build \/ headers/);
  registerPageWrap(null);
});

test('uploadDisplayName：沙箱产物去掉属主与随机段；别的原样', () => {
  assert.equal(uploadDisplayName('sbx_u1_ab12-cd_报告.docx'), '报告.docx');
  assert.equal(uploadDisplayName('avatar_1.png'), 'avatar_1.png');
});

test('GET /public/v1/uploads/:file：私有件先验签（没签名 / 签错一律 404，不替人探测存不存在）；公开件直接回；?download=1 传下去', async () => {
  const served = [];
  const [route] = createUploadRoutes({
    sendJson, corsHeaders,
    serveUpload: async (_req, _res, file, opts) => { served.push({ file, opts }); },
    isPrivateUploadName: platform.isPrivateUploadName, verifyUploadSignature: platform.verifyUploadSignature,
  });
  assert.deepEqual([route.method, route.path, route.auth], ['GET', '/public/v1/uploads/:file', 'public']);

  const unsigned = captureRes();
  await route.handler({ headers: {} }, unsigned, { u: new URL('http://x/public/v1/uploads/chat_u1_a.png'), params: { file: 'chat_u1_a.png' } });
  assert.equal(unsigned.status, 404);
  assert.equal(served.length, 0);

  const forged = captureRes();
  await route.handler({ headers: {} }, forged, { u: new URL('http://x/public/v1/uploads/chat_u1_a.png?exp=9999999999&sig=deadbeef'), params: { file: 'chat_u1_a.png' } });
  assert.equal(forged.status, 404);

  // 路径穿越只留最后一段
  await route.handler({ headers: {} }, captureRes(), { u: new URL('http://x/?download=1'), params: { file: '../../avatar_1.png' } });
  assert.deepEqual(served, [{ file: 'avatar_1.png', opts: { private_: false, download: true } }]);

  // 带了有效签名：放行，并告诉回发函数这是私有件
  const url = new URL(platform.signUploadUrl('/public/v1/uploads/chat_u1_a.png'), 'http://x');
  assert.ok(url.searchParams.get('sig'), 'signUploadUrl 应给私有件签名');
  await route.handler({ headers: {} }, captureRes(), { u: url, params: { file: 'chat_u1_a.png' } });
  assert.deepEqual(served.at(-1), { file: 'chat_u1_a.png', opts: { private_: true, download: false } });
});
