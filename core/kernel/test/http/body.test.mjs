// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 请求体读取：上限与错误约定一字不改（readJsonBody 超限 / 流错误一律不抛；readBodyBuffer / readBodyToTempFile 超限抛 PAYLOAD_TOO_LARGE）。
 * 老家：test/gmp-import-limits.test.mjs 的 readBodyToTempFile 两条；其余旧树没单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

delete process.env.GMP_PACK_MAX_BYTES;   // 钉缺省值
const { readJsonBody, readFormOrJsonBody, readBodyBuffer, readBodyToTempFile, MAX_JSON_BODY_BYTES, MAX_GMP_BYTES, GMP_PACK_MAX_BYTES } = await import('../../http/body.mjs');

const req = (chunks, headers = {}) => Object.assign(Readable.from(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))), { headers });
/** 客户端中途 RST：第一次 read 就带错误销毁。 */
const broken = () => Object.assign(new Readable({ read() { this.destroy(new Error('ECONNRESET')); } }), { headers: {} });

test('readJsonBody：JSON → 对象；分块也拼得起来；空 body → null；坏 JSON / 只有空白 → { __parse_error }', async () => {
  assert.deepEqual(await readJsonBody(req(['{"a":1,"b":"中"}'])), { a: 1, b: '中' });
  assert.deepEqual(await readJsonBody(req(['{"a":', '1}'])), { a: 1 });
  assert.equal(await readJsonBody(req([])), null);
  assert.deepEqual(await readJsonBody(req(['{oops'])), { __parse_error: true });
  assert.deepEqual(await readJsonBody(req(['   '])), { __parse_error: true });
});

test('readJsonBody 上限：缺省 1 MiB；恰好到上限放行；超限不抛，回 { __parse_error, __too_large } 并销毁请求流', async () => {
  assert.equal(MAX_JSON_BODY_BYTES, 1024 * 1024);
  const big = req([Buffer.alloc(6, 0x61), Buffer.alloc(6, 0x61)]);
  assert.deepEqual(await readJsonBody(big, { limit: 10 }), { __parse_error: true, __too_large: true });
  assert.equal(big.destroyed, true, '超限要把请求流销毁，别让剩下的字节继续进来');
  assert.equal(await readJsonBody(req(['"abcdef"']), { limit: 8 }), 'abcdef');
  assert.deepEqual(await readJsonBody(req(['"abcdefg"']), { limit: 8 }), { __parse_error: true, __too_large: true });
  const exactlyOneMeg = Buffer.from(`"${'x'.repeat(1024 * 1024 - 2)}"`);
  assert.equal((await readJsonBody(req([exactlyOneMeg]))).length, 1024 * 1024 - 2);
  assert.deepEqual(await readJsonBody(req([Buffer.alloc(1024 * 1024 + 1, 0x78)])), { __parse_error: true, __too_large: true });
});

test('readJsonBody：客户端中途 RST → null，绝不向上抛（113 处裸 await 的调用点没有全局兜底）', async () => {
  assert.equal(await readJsonBody(broken()), null);
});

test('readFormOrJsonBody：form 与 JSON 都收；按 content-type 或首字符判 JSON；坏 JSON / 空 / 超限都回 {}', async () => {
  assert.deepEqual(await readFormOrJsonBody(req(['grant_type=refresh_token&code=a%20b'])), { grant_type: 'refresh_token', code: 'a b' });
  assert.deepEqual(await readFormOrJsonBody(req(['{"grant_type":"x"}'], { 'content-type': 'application/json' })), { grant_type: 'x' });
  assert.deepEqual(await readFormOrJsonBody(req(['  {"a":1}'])), { a: 1 });
  assert.deepEqual(await readFormOrJsonBody(req(['[1,2]'])), [1, 2]);
  assert.deepEqual(await readFormOrJsonBody(req(['{bad'], { 'content-type': 'application/json' })), {});
  assert.deepEqual(await readFormOrJsonBody(req([])), {});
  assert.deepEqual(await readFormOrJsonBody(req(['a=1&b=2&'.repeat(10)]), { limit: 16 }), {});
});

test('readBodyBuffer：原始字节拼接；缺省上限 32 MB；恰好到上限放行；超限抛 PAYLOAD_TOO_LARGE', async () => {
  assert.equal(MAX_GMP_BYTES, 32 * 1024 * 1024);
  const buf = await readBodyBuffer(req([Buffer.from([1, 2]), Buffer.from([3])]));
  assert.deepEqual([...buf], [1, 2, 3]);
  assert.equal((await readBodyBuffer(req([Buffer.alloc(1000)]), { limit: 1000 })).length, 1000);
  await assert.rejects(
    readBodyBuffer(req([Buffer.alloc(600), Buffer.alloc(600)]), { limit: 1000 }),
    (e) => e.code === 'PAYLOAD_TOO_LARGE' && e.message === 'payload_too_large',
  );
});

test('readBodyToTempFile：落临时文件、读得出、cleanup 后目录不留且幂等；缺省上限 200 MB（GMP_PACK_MAX_BYTES 可覆盖）', async () => {
  assert.equal(GMP_PACK_MAX_BYTES, 200 * 1024 * 1024);
  const body = Buffer.from('hello-gmp');
  const up = await readBodyToTempFile(req([body]), { limit: 1024, prefix: 'kernel-http-body-' });
  assert.equal(up.bytes, body.length);
  assert.equal(fs.readFileSync(up.path, 'utf8'), 'hello-gmp');
  assert.ok(path.basename(path.dirname(up.path)).startsWith('kernel-http-body-'));
  up.cleanup();
  assert.equal(fs.existsSync(path.dirname(up.path)), false);
  assert.doesNotThrow(() => up.cleanup());
});

test('readBodyToTempFile 超限：抛 PAYLOAD_TOO_LARGE，且不留临时目录（哪怕前几块已经落盘）', async () => {
  const prefix = `kernel-http-body-over-${process.pid}-`;
  await assert.rejects(readBodyToTempFile(req([Buffer.alloc(600), Buffer.alloc(600)]), { limit: 1000, prefix }), (e) => e.code === 'PAYLOAD_TOO_LARGE');
  const leftovers = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(prefix));
  assert.deepEqual(leftovers, []);
});
