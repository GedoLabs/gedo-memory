// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * GMP 往返：生活记录（records）必须可导出可导入。
 *
 * 数据可携带是信任底线。
 * 新表只要漏进 GMP，用户导出的包就是残缺的 —— 而且这类缺失不会报错，只能靠本测试守。
 *
 * Run: npx vitest run test/ported/gmp-records.test.mjs
 *
 * 生活记录归 records：源账号的两条 RecordService.create 换成本文件的 addRecord——按旧 store.createRecord 的行形状
 *（kind 的维度与标题由 records 定，这里直接写好）经 ported.seed.addRecord 种进 context.records，导出照旧从端口读；
 * 导入那一侧要的 records 插件（normalize + service(userId).findDuplicate / create）经 ported.rebind 登记一个替身：
 * 只认本文件用到的三种 kind，其余字段原样带过，建出的行同样落进 context.records。kind 的字段校验、标题推导归 records，不在这里测。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import JSZip from 'jszip';
import { randomUUID } from 'node:crypto';
import { Store, ported } from '../helpers/ported-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { importPack } from '../../src/gmp/importer.mjs';

// ── records 的替身（见文件头）────────────────────────────────────────────
const KNOWN_KINDS = new Set(['subscription', 'win_log', 'bill']);
let ports = null;
/** 旧 store.createRecord 的行形状，落进假端口的 context.records。 */
function addRecord(userId, data) {
  const now = new Date().toISOString();
  const row = {
    id: randomUUID(), user_id: userId, kind: data.kind, dimension: data.dimension, context: data.context || 'personal',
    title: data.title, fields: data.fields || {}, links: data.links || {}, remind_policy: data.remind_policy || null,
    status: data.status || 'active', ai_excluded: data.ai_excluded === true, origin: data.origin || null, created_at: now, updated_at: now,
  };
  ports.seed.addRecord(userId, row);
  return row;
}
const recordsPlugin = {
  normalize: (kind, input = {}) => (KNOWN_KINDS.has(kind)
    ? { ok: true, value: { kind, dimension: input.dimension, title: input.title, fields: input.fields || {}, links: input.links || {}, origin: input.origin || null } }
    : { ok: false, error: 'unknown_kind', details: `kind must be one of: ${[...KNOWN_KINDS].join(', ')}` }),
  service: (userId) => ({
    findDuplicate: async (kind, title) => ports.context.records(userId).find((r) => r.kind === kind && r.title === title) ?? null,
    create: async (input) => addRecord(userId, input),
  }),
};
ports = createFakePorts({ plugins: { records: recordsPlugin } });
await ported.rebind({ ports });

const store = Store();
let source, target;

beforeAll(() => {
  source = store.createUser({ email: `gmp-rec-src-${Math.random().toString(36).slice(2, 8)}@example.com` });
  target = store.createUser({ email: `gmp-rec-dst-${Math.random().toString(36).slice(2, 8)}@example.com` });
});

afterAll(async () => {
  await store.wipeUser(source.id);
  await store.wipeUser(target.id);
});

describe('records 的 GMP 往返', () => {
  it('导出的包里带 records.json', async () => {
    addRecord(source.id, {
      kind: 'subscription', dimension: 'finance', title: 'Netflix',
      fields: { service: 'Netflix', amount: 68, currency: 'CNY', cycle: 'monthly' },
    });
    addRecord(source.id, {
      kind: 'win_log', dimension: 'career', title: '上线技能层',
      fields: { summary: '上线技能层', impact: '新用户当日留存 +12%' },
    });

    const { buffer } = await buildPack(source.id, { includeAdapters: false });
    const zip = await JSZip.loadAsync(buffer);
    const entry = zip.file('records.json');
    expect(entry).toBeTruthy();

    const parsed = JSON.parse(await entry.async('string'));
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items.map(r => r.kind).sort()).toEqual(['subscription', 'win_log']);
  });

  it('导入到另一个账号后记录完整还原（含 fields）', async () => {
    const { buffer } = await buildPack(source.id, { includeAdapters: false });
    const summary = await importPack(target.id, buffer);

    expect(summary.records_added).toBe(2);
    const rows = await store.listRecords(target.id);
    expect(rows).toHaveLength(2);

    const sub = rows.find(r => r.kind === 'subscription');
    expect(sub.title).toBe('Netflix');
    expect(sub.fields.amount).toBe(68);
    expect(sub.dimension).toBe('finance');
  });

  it('同一份包导第二次不产生重复（按 kind+title 去重）', async () => {
    const { buffer } = await buildPack(source.id, { includeAdapters: false });
    const summary = await importPack(target.id, buffer);

    expect(summary.records_added).toBe(0);
    expect(await store.listRecords(target.id)).toHaveLength(2);
  });

  it('非法记录跳过并留 warning，不让整包导入失败', async () => {
    const zip = new JSZip();
    const { buffer } = await buildPack(source.id, { includeAdapters: false });
    const base = await JSZip.loadAsync(buffer);
    for (const name of Object.keys(base.files)) {
      if (name === 'records.json') continue;
      zip.file(name, await base.file(name).async('string'));
    }
    zip.file('records.json', JSON.stringify({
      version: '0.1.0',
      items: [
        { kind: 'not_a_kind', title: '来自未来版本', fields: {} },
        { kind: 'bill', title: '水费', fields: { payee: '水务局', amount: 88 } },
      ],
    }));
    const tampered = await zip.generateAsync({ type: 'nodebuffer' });

    const victim = store.createUser({ email: `gmp-rec-bad-${Math.random().toString(36).slice(2, 8)}@example.com` });
    const summary = await importPack(victim.id, tampered);

    expect(summary.ok).toBe(true);
    expect(summary.records_added).toBe(1);
    expect(summary.warnings.some(w => w.includes('未来版本'))).toBe(true);
    await store.wipeUser(victim.id);
  });
});
