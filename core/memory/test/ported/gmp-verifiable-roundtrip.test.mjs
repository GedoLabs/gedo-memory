// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 可校验的记忆包（第 1 批）：导出带每个文件的 SHA-256，导入逐个核、按清单对账，往返可证明。
 *
 *   - 导出：manifest.extra.integrity 列出除 manifest 之外每个文件的 sha256 / 字节 / 条数；盐是真盐、
 *     uid_hash＝SHA-256(uid ‖ salt)；display_name 不再是邮箱；包里没有目标层就不写 goals_active；
 *     「不让 AI 碰」的不进包，但条数写进 omitted、START-HERE 也说。
 *   - 导入：对得上回 verified，改过一个字节回 mismatch（不拒收，照实说）；声明的条数与文件里的对账；
 *     上限截掉的不再只是一句 warning；同一个包导两次不出双份；包转一圈（A→B→A）也认得出。
 *   - 往返：A 导出 → 导进 B → B 再导出，情节 / 画像 / 人物 / 记录逐层相等。
 *
 * Run: npx vitest run test/ported/gmp-verifiable-roundtrip.test.mjs
 *
 * 生活记录归 records：A 的那条 RecordService.create 换成本文件的 addRecord——按旧 store.createRecord 的行形状
 *（kind 的维度与标题由 records 定，这里直接写好）经 ported.seed.addRecord 种进 context.records，导出照旧从端口读；
 * 导入那一侧要的 records 插件（normalize + service(userId).findDuplicate / create）经 ported.rebind 登记一个替身：
 * 只认 subscription，其余字段原样带过，建出的行同样落进 context.records。kind 的字段校验、标题推导归 records，不在这里测。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { Store, ported } from '../helpers/ported-host.mjs';
import { createFakePorts } from '../../host/fake-ports.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { importPack } from '../../src/gmp/importer.mjs';
import { captureMemory } from '../../src/memory/capture.mjs';
import { listEpisodes, setEpisodeFlag, wipeUserMemory, updateProfile } from '../../src/memory/memory-file.service.mjs';

// ── records 的替身（见文件头）────────────────────────────────────────────
const KNOWN_KINDS = new Set(['subscription']);
let ports = null;
/** 旧 store.createRecord 的行形状，落进假端口的 context.records。 */
function addRecord(userId, data) {
  const now = new Date().toISOString();
  const row = {
    id: crypto.randomUUID(), user_id: userId, kind: data.kind, dimension: data.dimension, context: data.context || 'personal',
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
const users = [];
const mkUser = (tag) => { const u = store.createUser({ email: `gmpv-${tag}-${Math.random().toString(36).slice(2, 8)}@example.com` }); users.push(u.id); return u; };
afterAll(async () => { for (const id of users) { await store.wipeUser(id); wipeUserMemory(id); } });

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const remember = (userId, contentRaw, extra = {}) => captureMemory({
  store, userId, type: 'important_info', contentRaw, tags: ['t'], source: 'text', writeOrigin: 'manual', embed: false, ...extra,
}).episode;

let A;
let packA;

beforeAll(async () => {
  A = mkUser('a');
  remember(A.id, '我在新加坡做产品');
  remember(A.id, '每周二晚上游泳');
  const old = remember(A.id, '我住在大巴窑');
  const fresh = remember(A.id, '我住在武吉知马', { supersedes: [old.id] });
  setEpisodeFlag(A.id, old.id, { status: 'superseded', superseded_by: fresh.id, expired_at: new Date().toISOString() });
  const secret = remember(A.id, '体检血压偏高');
  setEpisodeFlag(A.id, secret.id, { ai_excluded: true });
  updateProfile(A.id, { core_identity: { name: 'Alex', values: { top_priorities: ['家人'] } } });
  store.upsertEntity(A.id, { entity_type: 'person', name: '小林', relation: '同事', source: 'user' });
  addRecord(A.id, { kind: 'subscription', dimension: 'finance', title: 'Spotify', fields: { service: 'Spotify', amount: 10, currency: 'SGD', cycle: 'monthly' } });
  packA = await buildPack(A.id, { includeAdapters: true });
});

async function zipOf(buffer) { return JSZip.loadAsync(buffer); }

describe('导出：每个文件都能核', () => {
  it('integrity 列出除 manifest 外的每个文件，sha256 / 字节 / 条数与包里的一致', async () => {
    const zip = await zipOf(packA.buffer);
    const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
    const files = manifest.extra.integrity.files;
    const inZip = Object.keys(zip.files).filter((p) => !zip.files[p].dir && p !== 'manifest.json').sort();
    expect(files.map((f) => f.path).sort()).toEqual(inZip);
    for (const f of files) {
      const bytes = await zip.file(f.path).async('uint8array');
      expect(sha(bytes), f.path).toBe(f.sha256);
      expect(bytes.length, f.path).toBe(f.bytes);
    }
    const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
    expect(byPath['episodes.jsonl'].items).toBe(4);           // 两条普通 + 新旧两个版本；「不让 AI 碰」的不在
    expect(byPath['entities.json'].items).toBe(1);
    expect(byPath['records.json'].items).toBe(1);
    expect(manifest.extra.integrity.counts).toMatchObject({ episodes: 4, entities: 1, records: 1 });
    expect(manifest.extra.integrity.omitted).toEqual({ episodes_excluded_by_owner: 1 });
  });

  it('真盐 + 哈希带盐；display_name 没给就不写（不再是邮箱）；没有目标层就不写 goals_active', async () => {
    const m = packA.manifest;
    expect(m.owner.uid_salt).toMatch(/^[0-9a-f]{32}$/);
    expect(m.owner.uid_salt).not.toBe('0'.repeat(32));
    expect(m.owner.uid_hash).toBe(sha(Buffer.from(`${A.id}${m.owner.uid_salt}`)));
    expect(m.owner.display_name).toBeUndefined();
    expect('goals_active' in m.stats).toBe(false);
    const again = await buildPack(A.id, { includeAdapters: false });
    expect(again.manifest.owner.uid_hash).not.toBe(m.owner.uid_hash);   // 两次导出不再印同一个可关联的号
  });

  it('START-HERE 说怎么核，也说没放进包的是什么', async () => {
    const text = await (await zipOf(packA.buffer)).file('START-HERE.md').async('string');
    expect(text).toContain('extra.integrity');
    expect(text).toContain('shasum -a 256');
    expect(text).toMatch(/1 memories the owner marked/);
  });
});

describe('导入：核对与对账', () => {
  it('原样的包：verified，各层对账都对得上', async () => {
    const B = mkUser('b-dry');
    const r = await importPack(B.id, packA.buffer, { dryRun: true });
    expect(r.integrity.status).toBe('verified');
    expect(r.integrity.checked).toBe(packA.manifest.extra.integrity.files.length);
    expect(r.reconciliation.episodes).toMatchObject({ declared: 4, in_file: 4, matches: true, valid: 4, invalid: 0 });
    expect(r.reconciliation.entities).toMatchObject({ declared: 1, in_file: 1, matches: true, over_limit: 0 });
    expect(r.reconciliation.records).toMatchObject({ declared: 1, in_file: 1, matches: true });
    expect(r.reconciliation.omitted_by_exporter).toEqual({ episodes_excluded_by_owner: 1 });
  });

  it('改过一个字节：mismatch 点名是哪个文件；不拒收，照实说', async () => {
    const zip = await zipOf(packA.buffer);
    const text = await zip.file('episodes.jsonl').async('string');
    zip.file('episodes.jsonl', text.replace('游泳', '跑步'));
    zip.file('notes.txt', 'added later');
    const tampered = await zip.generateAsync({ type: 'nodebuffer' });
    const B = mkUser('b-tamper');
    const r = await importPack(B.id, tampered);
    expect(r.integrity.status).toBe('mismatch');
    expect(r.integrity.mismatched).toEqual(['episodes.jsonl']);
    expect(r.integrity.unlisted).toEqual(['notes.txt']);
    expect(r.warnings.join('\n')).toContain('episodes.jsonl');
    expect(r.episodes_added).toBe(4);
  });

  it('没有清单的包（旧包、别家导出的）：unverified，不是失败', async () => {
    const zip = await zipOf(packA.buffer);
    const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
    delete manifest.extra;
    zip.file('manifest.json', JSON.stringify(manifest));
    const B = mkUser('b-old');
    const r = await importPack(B.id, await zip.generateAsync({ type: 'nodebuffer' }), { dryRun: true });
    expect(r.integrity.status).toBe('unverified');
    expect(r.reconciliation.entities.declared).toBeNull();
  });

  it('上限截掉的人物卡说出来：over_limit + warning', async () => {
    const zip = await zipOf(packA.buffer);
    const items = Array.from({ length: 503 }, (_, i) => ({ entity_type: 'person', name: `人${i}` }));
    const body = JSON.stringify({ version: '0.1.0', items });
    zip.file('entities.json', body);
    const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
    const f = manifest.extra.integrity.files.find((x) => x.path === 'entities.json');
    Object.assign(f, { sha256: sha(Buffer.from(body)), bytes: Buffer.byteLength(body), items: 503 });
    manifest.extra.integrity.counts.entities = 503;
    zip.file('manifest.json', JSON.stringify(manifest));
    const B = mkUser('b-cap');
    const r = await importPack(B.id, await zip.generateAsync({ type: 'nodebuffer' }), { dryRun: true });
    expect(r.integrity.status).toBe('verified');
    expect(r.reconciliation.entities).toMatchObject({ declared: 503, in_file: 503, matches: true, over_limit: 3 });
    expect(r.warnings.join('\n')).toMatch(/3 of 503 not imported/);
  });

  it('不是记忆包的 zip：明确的错误码（路由回 400，不是 500）', async () => {
    const zip = new JSZip();
    zip.file('hello.txt', 'hi');
    await expect(importPack(mkUser('b-notgmp').id, await zip.generateAsync({ type: 'nodebuffer' })))
      .rejects.toMatchObject({ code: 'GMP_MISSING_ENTRY' });
    const fs = await import('node:fs');
    const routes = fs.readFileSync(new URL('../../src/domains/memory/routes.mjs', import.meta.url), 'utf8');
    expect(routes).toMatch(/\['GMP_NOT_ZIP', 'GMP_BAD_JSON', 'GMP_SCHEMA_INVALID', 'GMP_MISSING_ENTRY'/);
  });
});

describe('往返', () => {
  const layer = async (buffer, name) => {
    const t = await (await zipOf(buffer)).file(name)?.async('string');
    return t;
  };
  const episodesOf = async (buffer) => (await layer(buffer, 'episodes.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const essence = (ep) => [ep.type, ep.content_raw, ep.created_at, ep.event_time || null, (ep.tags || []).join(',')].join('|');

  it('A 导出 → 导进 B → B 再导出：情节、画像、人物、记录逐层相等', async () => {
    const B = mkUser('b-rt');
    const r = await importPack(B.id, packA.buffer);
    expect(r.episodes_added).toBe(4);
    expect(r.episodes_history).toBe(1);
    // 旧说法在 B 里也是历史：不在活着的那几条里，也没有为它出待确认卡
    expect(listEpisodes(B.id, { limit: 50 }).map((e) => e.content_raw)).not.toContain('我住在大巴窑');
    const packB = await buildPack(B.id, { includeAdapters: false });
    const byText = Object.fromEntries((await episodesOf(packB.buffer)).map((e) => [e.content_raw, e]));
    expect(byText['我住在大巴窑'].extra.status).toBe('superseded');
    expect(byText['我住在大巴窑'].superseded_by).toBe(byText['我住在武吉知马'].id);
    expect(byText['我住在武吉知马'].extra.supersedes).toEqual([byText['我住在大巴窑'].id]);

    expect((await episodesOf(packB.buffer)).map(essence).sort()).toEqual((await episodesOf(packA.buffer)).map(essence).sort());
    const idA = JSON.parse(await layer(packA.buffer, 'identity.json'));
    const idB = JSON.parse(await layer(packB.buffer, 'identity.json'));
    expect(idB.name).toBe(idA.name);
    expect(idB.values).toEqual(idA.values);
    expect(JSON.parse(await layer(packB.buffer, 'semantic.json'))).toEqual(JSON.parse(await layer(packA.buffer, 'semantic.json')));
    const names = async (buf) => JSON.parse(await layer(buf, 'entities.json')).items.map((e) => e.name).sort();
    expect(await names(packB.buffer)).toEqual(await names(packA.buffer));
    const titles = async (buf) => JSON.parse(await layer(buf, 'records.json')).items.map((x) => `${x.kind}:${x.title}`).sort();
    expect(await titles(packB.buffer)).toEqual(await titles(packA.buffer));
  });

  it('同一个包导第二次：一条情节都不再加（认导入时记下的来源 id）', async () => {
    const B = mkUser('b-twice');
    expect((await importPack(B.id, packA.buffer)).episodes_added).toBe(4);
    const second = await importPack(B.id, packA.buffer);
    expect(second.episodes_added).toBe(0);
    expect(second.episodes_skipped_duplicate).toBe(4);
  });

  it('包转一圈（A → B → 回到 A）：B 导出的包里每条带 origin_id，导回 A 一条都不重复', async () => {
    const B = mkUser('b-loop');
    await importPack(B.id, packA.buffer);
    const packB = await buildPack(B.id, { includeAdapters: false });
    const eps = await episodesOf(packB.buffer);
    expect(eps.every((e) => typeof e.extra?.origin_id === 'string')).toBe(true);
    const back = await importPack(A.id, packB.buffer, { dryRun: true });
    expect(back.episodes_added).toBe(0);
    expect(back.episodes_skipped_duplicate).toBe(4);
  });
});
