// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * GMP v0.2 契约：R1/R2 字段的往返 + v0.1 包的向后兼容
 *
 * 守三件事：
 *   ① 新字段（valid_at/invalid_at/expired_at/provenance）导得出、导得回、
 *      语义不变 —— 这是「加法字段一次定型」的验收面；
 *   ② **v0.1 的旧包仍然导得进**。这是本文件真正的存在理由：schema 各层都是
 *      additionalProperties:false，版本一 bump，「用新 schema 验旧包」和
 *      「用旧 schema 验新包」两个方向都会静默把整包判成 invalid。用户三个月前
 *      导出的包今天导不回来，是 Dot 教训里最不能犯的那种；
 *   ③ 「失效不删除」的形状：invalid_at/expired_at 是标记，条目仍在包里。
 *
 * Run: npx vitest run test/ported/gmp-r1r2-fields.test.mjs
 *
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import JSZip from 'jszip';
import fs from 'node:fs';
import { Store } from '../helpers/ported-host.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { importPack } from '../../src/gmp/importer.mjs';
import { addEpisode, listEpisodes } from '../../src/memory/memory-file.service.mjs';
import {
  GMP_SCHEMA_ID, GMP_SCHEMA_VERSION, GMP_SUPPORTED_VERSIONS,
  validate, versionOfSchemaId,
} from '../../src/gmp/schemas.mjs';

const store = Store();
let source, target, legacyTarget;

beforeAll(() => {
  const tag = Math.random().toString(36).slice(2, 8);
  source = store.createUser({ email: `gmp-r2-src-${tag}@example.com` });
  target = store.createUser({ email: `gmp-r2-dst-${tag}@example.com` });
  legacyTarget = store.createUser({ email: `gmp-r2-old-${tag}@example.com` });
});

afterAll(async () => {
  for (const u of [source, target, legacyTarget]) if (u) await store.wipeUser(u.id);
});

/** 取包里的一个条目文本。 */
async function entry(buffer, name) {
  const zip = await JSZip.loadAsync(buffer);
  const f = zip.file(name);
  return f ? f.async('string') : null;
}

describe('① 版本声明', () => {
  it('导出写 v0.2，导入认 v0.2 与 v0.1', () => {
    expect(GMP_SCHEMA_VERSION).toBe('0.2');
    expect(GMP_SCHEMA_ID).toBe('gedo-memory-pack/v0.2');
    expect(GMP_SUPPORTED_VERSIONS).toEqual(['0.2', '0.1']);
    expect(versionOfSchemaId('gedo-memory-pack/v0.1')).toBe('0.1');
    expect(versionOfSchemaId('gedo-memory-pack/v0.2')).toBe('0.2');
    expect(versionOfSchemaId('gedo-memory-pack/v9.9')).toBeNull();
    expect(versionOfSchemaId('something-else')).toBeNull();
  });

  it('新字段在 v0.2 下合法、在 v0.1 下非法 —— 这正是必须 bump 的原因', () => {
    const withR2 = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'important_info',
      content_raw: '在 Acme 工作',
      created_at: '2026-01-01T00:00:00.000Z',
      valid_at: '2022-03-01T00:00:00.000Z',
      invalid_at: '2024-06-01T00:00:00.000Z',
      provenance: { kind: 'user_stated', source: null },
    };
    expect(validate('episode', withR2, '0.2').valid).toBe(true);
    // v0.1 的 additionalProperties:false 会把它整条判掉 —— 如果没 bump 版本，
    // 我们自己导出的包会被自己的校验器拒绝。
    expect(validate('episode', withR2, '0.1').valid).toBe(false);
  });

  it('provenance.kind 只认三种，源标注有长度上限', () => {
    const base = {
      id: '22222222-2222-4222-8222-222222222222',
      type: 'important_info', content_raw: 'x', created_at: '2026-01-01T00:00:00.000Z',
    };
    expect(validate('episode', { ...base, provenance: { kind: 'inferred' } }, '0.2').valid).toBe(true);
    expect(validate('episode', { ...base, provenance: { kind: 'guessed' } }, '0.2').valid).toBe(false);
    expect(validate('episode', { ...base, provenance: { source: 'x' } }, '0.2').valid).toBe(false); // kind 必填
    expect(validate('episode', { ...base, provenance: { kind: 'extracted', source: 'y'.repeat(257) } }, '0.2').valid).toBe(false);
  });
});

describe('①b spec 目录里的样例包自证', () => {
  // specs/gmp/v0.2/examples/sample.gmp 是给外部实现看的参照物。它跟 schema 漂移
  // 的失效方式很难看：别人照着样例写，我们的校验器却拒收。
  it('v0.2 样例包对 v0.2 schema 全过，且 manifest 声明的就是 v0.2', () => {
    const dir = new URL('../../../../specs/gmp/v0.2/examples/sample.gmp/', import.meta.url);
    const read = (f) => JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));

    const manifest = read('manifest.json');
    expect(manifest.schema).toBe('gedo-memory-pack/v0.2');
    for (const [kind, file] of [
      ['manifest', 'manifest.json'], ['identity', 'identity.json'],
      ['semantic', 'semantic.json'], ['procedural', 'procedural.json'],
    ]) {
      expect(validate(kind, read(file), '0.2')).toMatchObject({ valid: true });
    }
    const lines = fs.readFileSync(new URL('episodes.jsonl', dir), 'utf8').split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(validate('episode', JSON.parse(l), '0.2')).toMatchObject({ valid: true });
    // 样例得真的示范新字段，否则「加了 v0.2」对照着抄的人看不出差别
    expect(lines.some((l) => JSON.parse(l).provenance)).toBe(true);
    expect(lines.some((l) => JSON.parse(l).valid_at)).toBe(true);
  });
});

describe('② 往返：R1/R2 字段导得出、导得回', () => {
  it('bi-temporal 四字段与 provenance 原样往返', async () => {
    addEpisode(source.id, {
      type: 'important_info',
      contentRaw: '在 Acme 工作（已离职）',
      source: 'text',
      validAt: '2022-03-01T00:00:00.000Z',
      invalidAt: '2024-06-01T00:00:00.000Z',
      expiredAt: '2024-06-02T00:00:00.000Z',
      provenance: { kind: 'user_stated', source: 'chat:2024-06-02' },
    });

    const { buffer } = await buildPack(source.id);
    const jsonl = await entry(buffer, 'episodes.jsonl');
    const line = jsonl.split('\n').filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((e) => e.content_raw.includes('Acme'));

    expect(line).toMatchObject({
      valid_at: '2022-03-01T00:00:00.000Z',
      invalid_at: '2024-06-01T00:00:00.000Z',
      expired_at: '2024-06-02T00:00:00.000Z',
      provenance: { kind: 'user_stated', source: 'chat:2024-06-02' },
    });

    // 失效不删除：标了 invalid_at 的条目仍然在包里（历史可查）
    const res = await importPack(target.id, buffer);
    expect(res.ok).toBe(true);
    // ⟨信任面 V4 §9⟩ `invalid_at` 从「存着但没人用」变成了**读取时真的生效**：
    // 过了期限的条目退出 AI 检索面。所以这里读的是**浏览面**（includeSuperseded），
    // 与看一条 superseded 记忆是同一条路——「失效不删除」说的正是它还在、
    // 只是不再被主动提起。断言的是往返完整性，不是默认检索该返回什么。
    const landed = listEpisodes(target.id, { limit: 100, includeExcluded: true, includeSuperseded: true })
      .find((e) => e.content_raw.includes('Acme'));
    expect(landed).toMatchObject({
      valid_at: '2022-03-01T00:00:00.000Z',
      invalid_at: '2024-06-01T00:00:00.000Z',
      expired_at: '2024-06-02T00:00:00.000Z',
      provenance: { kind: 'user_stated', source: 'chat:2024-06-02' },
    });
  });

  it('没标过的条目不白背四个键，落地时是「没标过」而不是别的值', async () => {
    const plain = addEpisode(source.id, {
      type: 'key_event', contentRaw: '一条没有时间标注的记忆', source: 'text',
    });
    expect(plain.valid_at).toBeNull();
    expect(plain.invalid_at).toBeNull();
    expect(plain.expired_at).toBeNull();
    expect(plain.provenance).toEqual({ kind: 'extracted', source: null });

    const { buffer } = await buildPack(source.id);
    const line = (await entry(buffer, 'episodes.jsonl')).split('\n').filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((e) => e.content_raw === '一条没有时间标注的记忆');
    // 缺省值不写进包（v0.2 允许缺省；一律写 null 只是给每条记忆白加四个键）
    expect('valid_at' in line).toBe(false);
    expect('provenance' in line).toBe(false);
  });

  it('脏 provenance 与读不懂的时间戳被钳制，不原样带走', () => {
    const ep = addEpisode(source.id, {
      type: 'important_info', contentRaw: '脏输入', source: 'text',
      provenance: { kind: '编的', source: 'x' },
      validAt: '不是时间',
    });
    expect(ep.provenance.kind).toBe('extracted');   // 白名单外落缺省
    expect(ep.provenance.source).toBe('x');
    expect(ep.valid_at).toBeNull();
  });
});

describe('③ v0.1 旧包向后兼容（本文件的主要理由）', () => {
  it('三个月前导出的 v0.1 包今天仍然导得进', async () => {
    // 手工造一个货真价实的 v0.1 包：没有任何 v0.2 字段。
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({
      schema: 'gedo-memory-pack/v0.1',
      exporter: 'gedo.ai/0.9',
      owner: { uid_hash: 'a'.repeat(64), display_name: '旧包用户' },
      created_at: '2026-06-01T00:00:00.000Z',
      stats: { episodes: 1 },
    }));
    zip.file('episodes.jsonl', `${JSON.stringify({
      id: '33333333-3333-4333-8333-333333333333',
      type: 'important_info',
      content_raw: '来自 v0.1 旧包的一条记忆',
      created_at: '2026-06-01T00:00:00.000Z',
      confidence: 0.9,
    })}\n`);
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const res = await importPack(legacyTarget.id, buffer);
    expect(res.ok).toBe(true);
    expect(res.episodes_added).toBe(1);
    expect(res.episodes_invalid).toEqual([]);   // 旧包不该有一条被判非法

    const landed = listEpisodes(legacyTarget.id, { limit: 50, includeExcluded: true })
      .find((e) => e.content_raw.includes('v0.1 旧包'));
    expect(landed).toBeTruthy();
    // 旧包没标过 → 落成「没标过」，而不是被塞上假的时间
    expect(landed.valid_at).toBeNull();
    expect(landed.invalid_at).toBeNull();
    // 导入来源有痕：三个月后能看出这批是导进来的
    expect(landed.provenance.kind).toBe('extracted');
    expect(landed.provenance.source).toBe('gmp:gedo.ai/0.9');
  });

  it('未知版本被明确拒绝（而不是当成最新版硬导）', async () => {
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({
      schema: 'gedo-memory-pack/v0.9',
      exporter: 'someone-else/1.0',
      owner: { uid_hash: 'b'.repeat(64), display_name: 'x' },
      created_at: '2026-06-01T00:00:00.000Z',
      stats: { episodes: 0 },
    }));
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    await expect(importPack(legacyTarget.id, buffer)).rejects.toMatchObject({
      code: 'GMP_VERSION_TOO_NEW',
    });
  });
});
