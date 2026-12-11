// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 列上传件（platform/upload-blobs.mjs 的 listUploads + object-store.mjs 的 listObjects）：本地卷与对象存储两边都列、去重；
 * 前缀只许文件名字符；对象存储翻页到完、查不通就抛（列不了不等于没有）。对象存储用假 fetch，没有对真的 R2 发过请求。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-list-uploads-'));
process.env.GEDO_DATA_DIR = dir;
for (const k of ['R2_ACCOUNT_ID', 'R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME', 'R2_PROXY_URL']) delete process.env[k];

let listUploads; let listObjects;
const realFetch = globalThis.fetch;
before(async () => {
  ({ listUploads } = await import('../../platform/upload-blobs.mjs'));
  ({ listObjects } = await import('../../platform/object-store.mjs'));
});
after(() => { globalThis.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true }); });

const put = (name) => { fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true }); fs.writeFileSync(path.join(dir, 'uploads', name), 'x'); };
const r2On = () => Object.assign(process.env, { R2_ENDPOINT: 'https://r2.test', R2_ACCESS_KEY_ID: 'ak', R2_SECRET_ACCESS_KEY: 'sk', R2_BUCKET_NAME: 'bkt' });
const r2Off = () => { for (const k of ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME']) delete process.env[k]; };
const xml = (keys, next = null) => `<?xml version="1.0"?><ListBucketResult><IsTruncated>${next ? 'true' : 'false'}</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('')}${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ''}</ListBucketResult>`;

test('只有本地卷：上传目录还没有 → []；有了按名字排序、按前缀过滤', async () => {
  assert.deepEqual(await listUploads(), []);
  for (const n of ['me_aaaaaaaa_2.png', 'me_aaaaaaaa_1.png', 'me_bbbbbbbb_1.png', 'chat_aaaaaaaa_x.txt']) put(n);
  assert.deepEqual(await listUploads(), ['chat_aaaaaaaa_x.txt', 'me_aaaaaaaa_1.png', 'me_aaaaaaaa_2.png', 'me_bbbbbbbb_1.png']);
  assert.deepEqual(await listUploads({ prefix: 'me_aaaaaaaa_' }), ['me_aaaaaaaa_1.png', 'me_aaaaaaaa_2.png']);
  assert.deepEqual(await listUploads({ prefix: 'nope_' }), []);
});

test('前缀只许文件名里会出现的字符：带斜杠、通配、空格的直接抛', async () => {
  for (const bad of ['../', 'a/b', 'me_*', 'a b', '%2e']) await assert.rejects(listUploads({ prefix: bad }), /invalid prefix/, bad);
});

test('配了对象存储：两边都列、去重；请求打到桶上、带 list-type=2 与 uploads/ 前缀、带签名；翻页到完', async () => {
  r2On();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(url); calls.push({ u, init });
    const token = u.searchParams.get('continuation-token');
    const body = token ? xml(['uploads/me_aaaaaaaa_9.png', 'uploads/sub/dir.png', 'other/me_aaaaaaaa_x.png']) : xml(['uploads/me_aaaaaaaa_1.png', 'uploads/me_aaaaaaaa_3 &amp; 4.png'], 'tok+/=');
    return new Response(body, { status: 200 });
  };
  try {
    assert.deepEqual(await listUploads({ prefix: 'me_aaaaaaaa_' }), ['me_aaaaaaaa_1.png', 'me_aaaaaaaa_2.png', 'me_aaaaaaaa_3 & 4.png', 'me_aaaaaaaa_9.png']);
    assert.equal(calls.length, 2);
    assert.deepEqual([calls[0].u.origin, calls[0].u.pathname, calls[0].init.method], ['https://r2.test', '/bkt', 'GET']);
    assert.deepEqual([calls[0].u.searchParams.get('list-type'), calls[0].u.searchParams.get('prefix'), calls[0].u.searchParams.get('max-keys')], ['2', 'uploads/me_aaaaaaaa_', '1000']);
    assert.match(calls[0].init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=ak\/.*SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.equal(calls[1].u.searchParams.get('continuation-token'), 'tok+/=', '续页令牌里的 + / = 原样送到');
    assert.deepEqual(await listObjects('uploads/zzz'), ['uploads/me_aaaaaaaa_1.png', 'uploads/me_aaaaaaaa_3 & 4.png', 'uploads/me_aaaaaaaa_9.png', 'uploads/sub/dir.png', 'other/me_aaaaaaaa_x.png']);
  } finally { r2Off(); }
});

test('对象存储查不通：抛，不当成「没有」；一直说还有下一页：到上限抛', async () => {
  r2On();
  try {
    globalThis.fetch = async () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    await assert.rejects(listUploads({ prefix: 'me_aaaaaaaa_' }), (e) => e.code === 'http_403');
    let n = 0;
    globalThis.fetch = async () => new Response(xml([`uploads/k${n++}`], 'more'), { status: 200 });
    await assert.rejects(listObjects('uploads/'), (e) => e.code === 'list_too_large');
    assert.equal(n, 200);
  } finally { r2Off(); }
});
