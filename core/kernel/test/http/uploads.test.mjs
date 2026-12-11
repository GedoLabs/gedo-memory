// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 上传件：回发头、扩展名 → mime、html / svg 的 sandbox 策略（③ 下沉的 RAW_PAGE_CSP）、图片类型嗅探、本地上传目录。
 * 老家：test/upload-mime.test.mjs、test/page-sandbox.test.mjs 的 RAW_PAGE_CSP 一条。
 * 文件名的「私有件 / 签名」校验不在这里，在 platform/file-access（路由层调）；这里只有名字 → 类型与回发头。
 * UPLOADS_DIR 在 import 期按 store/data-dir 定死，所以先设 GEDO_DATA_DIR 再 import。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-http-uploads-'));
process.env.GEDO_DATA_DIR = dataDir;
const {
  UPLOADS_DIR, ensureUploadsDir, sniffImageExt, uploadMimeOf, isHtmlUpload, isActiveUpload, redirectsToObjectStore, uploadResponseHeaders,
} = await import('../../http/uploads.mjs');
const { RAW_PAGE_CSP } = await import('../../http/csp.mjs');
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('RAW_PAGE_CSP：与旧树 lib/page-sandbox.mjs 一字不差（③ 下沉的常量，这里钉死原文）；脚本不跑、外部资源不加载', () => {
  assert.equal(
    RAW_PAGE_CSP,
    "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; frame-src 'none'; form-action 'none'; base-uri 'none'",
  );
  assert.ok(RAW_PAGE_CSP.startsWith('sandbox;'));
  assert.equal(RAW_PAGE_CSP.includes('allow-'), false, 'sandbox 不带任何 allow-*（尤其 allow-scripts）');
  assert.equal(RAW_PAGE_CSP.includes('script-src'), false);
  assert.ok(RAW_PAGE_CSP.includes("default-src 'none'"));
  assert.ok(RAW_PAGE_CSP.includes("frame-src 'none'"));
});

test('uploadMimeOf：交付物常见扩展名各有其 mime（大小写不敏感）；认不出 → null（不再冒充 image/jpeg）', () => {
  assert.equal(uploadMimeOf('a.pdf'), 'application/pdf');
  assert.equal(uploadMimeOf('a.PNG'), 'image/png');
  assert.equal(uploadMimeOf('a.jpg'), 'image/jpeg');
  assert.equal(uploadMimeOf('a.jpeg'), 'image/jpeg');
  assert.equal(uploadMimeOf('a.html'), 'text/html; charset=utf-8');
  assert.equal(uploadMimeOf('a.htm'), 'text/html; charset=utf-8');
  assert.equal(uploadMimeOf('a.svg'), 'image/svg+xml');
  assert.equal(uploadMimeOf('a.md'), 'text/markdown; charset=utf-8');
  assert.equal(uploadMimeOf('a.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(uploadMimeOf('a.pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  assert.equal(uploadMimeOf('a.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(uploadMimeOf('a.csv'), 'text/csv; charset=utf-8');
  assert.equal(uploadMimeOf('a.mp4'), 'video/mp4');
  assert.equal(uploadMimeOf('a.m4a'), 'audio/mp4');
  assert.equal(uploadMimeOf('a.lottie'), 'application/zip+dotlottie');
  assert.equal(uploadMimeOf('a.bin'), null);
  assert.equal(uploadMimeOf('a.tar.gz'), null);
  assert.equal(uploadMimeOf('noext'), null);
  assert.equal(uploadMimeOf('trailing.'), null);
  assert.equal(uploadMimeOf('a.html?x=1'), null, '扩展名只认结尾');
  assert.equal(uploadMimeOf(''), null);
  assert.equal(uploadMimeOf(null), null);
});

test('uploadResponseHeaders：认得的只给 content-type、inline；认不出的 octet-stream + attachment（文件名 RFC 5987 编码）', () => {
  assert.deepEqual(uploadResponseHeaders('sbx_u_r_out.pdf'), { 'content-type': 'application/pdf' });
  assert.deepEqual(uploadResponseHeaders('chat_u_r.png'), { 'content-type': 'image/png' });
  const h = uploadResponseHeaders('sbx_u_r_model.bin');
  assert.equal(h['content-type'], 'application/octet-stream');
  assert.equal(h['content-disposition'], "attachment; filename*=UTF-8''sbx_u_r_model.bin");
  assert.equal(uploadResponseHeaders('报告 v2.bin')['content-disposition'], `attachment; filename*=UTF-8''${encodeURIComponent('报告 v2.bin')}`);
  assert.equal(uploadResponseHeaders('a\r\nx-injected: 1.bin')['content-disposition'].includes('\n'), false, '换行被百分号编码，塞不进第二个头');
});

test('html / htm / svg：一律带 sandbox 与断网策略（去掉这一行当场红）；别的类型没有这个头', () => {
  for (const name of ['sbx_u_r_report.html', 'x.HTM', 'x.svg', 'X.SVG']) {
    const csp = uploadResponseHeaders(name)['content-security-policy'];
    assert.equal(csp, RAW_PAGE_CSP, name);
  }
  for (const name of ['x.pdf', 'x.md', 'x.png', 'x.bin', 'x.json', 'x.xml']) {
    assert.equal(uploadResponseHeaders(name)['content-security-policy'], undefined, name);
  }
});

test('明说是下载（download）：attachment，文件名交给页面的 download 属性；html 下载也仍带策略；认不出的本来就是下载', () => {
  assert.equal(uploadResponseHeaders('sbx_u_r_report.html', { download: true })['content-disposition'], 'attachment');
  assert.equal(uploadResponseHeaders('sbx_u_r_report.html', { download: true })['content-security-policy'], RAW_PAGE_CSP);
  assert.equal(uploadResponseHeaders('a.pdf', { download: true })['content-disposition'], 'attachment');
  assert.match(uploadResponseHeaders('a.bin', { download: true })['content-disposition'], /^attachment; filename\*=/);
});

test('只有视频与音频 302 到对象存储；图片、PDF、文本、html、svg 都经我们自己回发', () => {
  for (const name of ['a.mp4', 'a.webm', 'a.mov', 'a.mp3', 'a.m4a', 'a.wav', 'a.ogg']) assert.equal(redirectsToObjectStore(uploadMimeOf(name)), true, name);
  for (const name of ['a.png', 'a.pdf', 'a.html', 'a.svg', 'a.md', 'a.txt', 'a.docx', 'a.zip', 'a.bin', 'a.lottie']) assert.equal(redirectsToObjectStore(uploadMimeOf(name)), false, name);
  assert.equal(redirectsToObjectStore(null), false);
  assert.equal(redirectsToObjectStore(''), false);
});

test('html 与「会被当成文档执行的」各是哪些', () => {
  assert.equal(isHtmlUpload('a.html') && isHtmlUpload('A.HTM'), true);
  assert.equal(isHtmlUpload('a.svg') || isHtmlUpload('a.xhtml.txt') || isHtmlUpload('html') || isHtmlUpload(''), false);
  assert.equal(isActiveUpload('a.svg') && isActiveUpload('a.html') && isActiveUpload('a.htm'), true);
  assert.equal(isActiveUpload('a.png') || isActiveUpload('a.svgz') || isActiveUpload(null), false);
});

test('sniffImageExt：按文件头判类型，不信客户端自报的 content-type；太短 / 认不出 → null', () => {
  const pad = (bytes) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(16)]);
  assert.equal(sniffImageExt(pad([0xff, 0xd8, 0xff, 0xe0])), '.jpg');
  assert.equal(sniffImageExt(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), '.png');
  assert.equal(sniffImageExt(Buffer.from('GIF89a' + '\0'.repeat(10), 'latin1')), '.gif');
  assert.equal(sniffImageExt(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')), '.webp');
  assert.equal(sniffImageExt(Buffer.from('RIFF\0\0\0\0WAVEfmt ', 'latin1')), null, 'RIFF 不一定是 webp');
  assert.equal(sniffImageExt(Buffer.from([0xff, 0xd8, 0xff])), null, '不足 12 字节');
  assert.equal(sniffImageExt(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(sniffImageExt(Buffer.from('hello world!')), null);
  assert.equal(sniffImageExt(null), null);
  assert.equal(sniffImageExt(Buffer.alloc(0)), null);
});

test('UPLOADS_DIR 在数据根下；ensureUploadsDir 建目录且幂等', () => {
  assert.equal(UPLOADS_DIR, path.join(dataDir, 'uploads'));
  assert.equal(fs.existsSync(UPLOADS_DIR), false, 'import 不建目录');
  ensureUploadsDir();
  assert.ok(fs.statSync(UPLOADS_DIR).isDirectory());
  assert.doesNotThrow(() => ensureUploadsDir());
});
