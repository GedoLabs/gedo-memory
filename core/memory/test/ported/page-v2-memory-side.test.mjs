// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 分身页 v2 与 App 改版在旧树记忆文件上的改动（差异账 7afbe51c..HEAD 的 7 条，11-15 移植）：
 *   · 来源只因出现过电话邮箱而判私密时，对外分身逐条判，不再连坐整份（source-privacy）；
 *   · 文档抽取认模型给的 "when" 与 "life_event"（source-pipeline.service）；
 *   · 谁算对外发布过（source-store isPublishedOrigin）；
 *   · LinkedIn 导出包：日期写法、各表 → 履历条目、从压缩包取要读的那几张表（source-parsers）；
 *   · 图鉴卡「来自哪儿、用在了哪儿」（entity-usage）。
 *
 * Run: npx vitest run test/ported/page-v2-memory-side.test.mjs
 *
 * persona-page-sources（「谁算对外发布过」）、persona-page-ingest（「LinkedIn 的日期与各表映射」）、redesign-backend-support（entityUsage）。
 * 改动：import 路径；Store 换成 ../helpers/ported-host.mjs。断言不改。没搬的块归别的模块：对话附件的类型（runtime）、
 * 导出包 → 页面稿 / 文档直读 / page_ingest 工具 / 博客 → 文章 / X → 观点、
 * previewSourceOf 与办完提醒（chat）。
 * 新加（旧树没有直接测的）：linkedInTextsFromZip 三条；文档抽取把 when / life_event 落进候选、对话类不认（提取模型是桩）。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import JSZip from 'jszip';

/** 提取桩：按正文里的记号回不同的条目（文档 / 对话各一份）。 */
vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    runTask: async () => {
      const items = [
        { kind: 'memory', type: 'key_event', content: '2021 年 3 月入职星图科技，任产品负责人', when: '2021-03', life_event: { kind: 'career', level: 'major', place: '新加坡' }, confidence: 0.9 },
        { kind: 'memory', type: 'important_info', content: '平时用 Figma 做原型', when: '去年', confidence: 0.9 },
      ];
      return { json: items, content: JSON.stringify(items) };
    },
  }),
}));

const { Store } = await import('../helpers/ported-host.mjs');
const { detectPrivacyLevel, mayLeaveToPersona, isContactOnlyPrivate, hasContactInfo } = await import('../../src/memory/source-privacy.mjs');
const { eventTimeFromWhen, runSourceIngest } = await import('../../src/services/source-pipeline.service.mjs');
const Sources = await import('../../src/memory/source-store.mjs');
const { isPublishedOrigin } = Sources;
const { linkedInResume, ymOfLinkedIn } = await import('../../src/services/source-parsers/social/linkedin-archive.mjs');
const { linkedInTextsFromZip } = await import('../../src/services/source-parsers/index.mjs');
const { entityUsage } = await import('../../src/memory/entity-usage.mjs');
const { wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const store = Store();
const users = [];
const U = (tag) => { const u = store.createUser({ email: `pagev2-${tag}-${Date.now()}@example.com` }); users.push(u.id); return u.id; };
afterAll(async () => { for (const id of users) { try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ } } });

describe('来源私密判定逐条化', () => {
  const resume = '林夏\n电话 13800138000 · linxia@example.com\n2021-03 至今 星图科技 产品负责人';
  const p = detectPrivacyLevel(resume, '简历.docx');
  const meta = { privacy_level: p.level, privacy_reasons: p.reasons };

  it('履历页眉的电话邮箱仍把来源判成 private，理由只有 contact', () => {
    expect(p).toEqual({ level: 'private', reasons: ['contact'] });
    expect(isContactOnlyPrivate(meta)).toBe(true);
  });
  it('不带联系方式的那一条放行，带的那一条照旧挡下', () => {
    expect(mayLeaveToPersona(meta, '2021 年 3 月入职星图科技，任产品负责人')).toBe(true);
    expect(mayLeaveToPersona(meta, '邮箱是 linxia@example.com')).toBe(false);
    expect(mayLeaveToPersona(meta, '手机 13800138000')).toBe(false);
  });
  it('不给条目正文的调用方不变：整份不放', () => {
    expect(mayLeaveToPersona(meta)).toBe(false);
    expect(mayLeaveToPersona(meta, '')).toBe(false);
  });
  it('别的私密理由不逐条放', () => {
    const mixed = { privacy_level: 'private', privacy_reasons: ['contact', 'finance'] };
    expect(mayLeaveToPersona(mixed, '入职星图科技')).toBe(false);
    expect(mayLeaveToPersona({ privacy_level: 'private', privacy_reasons: ['health'] }, '入职星图科技')).toBe(false);
    // 没有理由的 private＝不是规则判的（用户标的 / 旧数据）：不放
    expect(mayLeaveToPersona({ privacy_level: 'private', privacy_reasons: [] }, '入职星图科技')).toBe(false);
  });
  it('用户亲手标的私密不逐条放，sensitive 永远不放', () => {
    expect(mayLeaveToPersona({ ...meta, privacy_set_by: 'user' }, '入职星图科技')).toBe(false);
    expect(mayLeaveToPersona({ privacy_level: 'sensitive', privacy_reasons: ['contact'] }, '入职星图科技')).toBe(false);
  });
  it('normal 与没有来源照旧放行', () => {
    expect(mayLeaveToPersona({ privacy_level: 'normal' })).toBe(true);
    expect(mayLeaveToPersona(null)).toBe(true);
  });
  it('hasContactInfo 连续调用结果稳定', () => {
    expect(hasContactInfo('a@b.co')).toBe(true);
    expect(hasContactInfo('a@b.co')).toBe(true);
    expect(hasContactInfo('没有联系方式')).toBe(false);
  });
});

describe('文档抽取的 when', () => {
  const now = new Date('2026-11-13T00:00:00Z');
  it('年 / 年月 / 年月日', () => {
    expect(eventTimeFromWhen('2018', { now })).toEqual({ value: '2018', precision: 'year', label: null, approximate: true });
    expect(eventTimeFromWhen('2021-3', { now })).toEqual({ value: '2021-03', precision: 'month', label: null, approximate: true });
    expect(eventTimeFromWhen('2021-03-15', { now })).toEqual({ value: '2021-03-15', precision: 'day', label: null, approximate: false });
  });
  it('形状不对、未来年份、离谱的月日都不要', () => {
    for (const bad of ['', null, undefined, '去年', '2030', '1850', '2021-13', '2021-02-40', '2021/03', { y: 2021 }]) {
      expect(eventTimeFromWhen(bad, { now })).toBeNull();
    }
  });
});

describe('文档抽取把时间与人生节点落进候选（提取模型是桩）', () => {
  const run = (userId, sourceId) => runSourceIngest({ id: `job-${sourceId}`, user_id: userId, source_id: sourceId }, { isCanceled: () => false });
  const payloads = (userId, sourceId) => store.listCaptures(userId, { status: 'pending', limit: 50, sourceId }).map((c) => c.payload);

  it('文档类：认 when（形状不对的不要）与 life_event', async () => {
    const u = U('doc');
    const text = '林夏的履历。2021 年 3 月入职星图科技，任产品负责人，常驻新加坡。平时用 Figma 做原型。';
    const id = Sources.createSource(u, { type: 'text', title: '履历', origin: { chars: text.length } }, Buffer.from(text, 'utf8')).id;
    await run(u, id);
    const got = payloads(u, id);
    const job = got.find((x) => x.content.includes('星图科技'));
    expect(job.event_time).toEqual({ value: '2021-03', precision: 'month', label: null, approximate: true });
    expect(job.life_event).toMatchObject({ kind: 'career' });
    const tool = got.find((x) => x.content.includes('Figma'));
    expect(tool.event_time).toBeUndefined();
    expect(tool.life_event).toBeUndefined();
  });
});

describe('谁算对外发布过', () => {
  it('我们抓回来的博客、明确公开的 X 同步算；上传的文件、不知道是否受保护的 X、归集进来的博客不算', () => {
    const userId = U('pub');
    const mk = (fields, text) => { const m = Sources.createSource(userId, fields, Buffer.from(text)); Sources.saveText(userId, m.id, text); return m.id; };
    const blogId = mk({ type: 'url', title: 'blog', platform: 'blog', origin: { channel: 'manual', url: 'https://blog.example.com', final_url: 'https://blog.example.com/feed.xml' } }, 'blog');
    const xId = mk({ type: 'text', title: 'X', origin: { channel: 'sync', connection_id: 'c1', external: { kind: 'note', id: 'x:4' }, x: { username: 'me', protected: false } } }, 'x');
    const xProtectedId = mk({ type: 'text', title: 'X', origin: { channel: 'sync', connection_id: 'c1', external: { kind: 'note', id: 'x:9' }, x: { username: 'me', protected: null } } }, 'x');
    const uploadId = mk({ type: 'file', title: 'notes.txt', origin: { channel: 'manual' } }, 'notes');
    const m = (id) => Sources.getSource(userId, id);
    expect(isPublishedOrigin(m(blogId))).toBe(true);
    expect(isPublishedOrigin(m(xId))).toBe(true);
    expect(isPublishedOrigin(m(xProtectedId))).toBe(false);
    expect(isPublishedOrigin(m(uploadId))).toBe(false);
    expect(isPublishedOrigin({ platform: 'blog', origin: { channel: 'forward', final_url: 'https://a.example' } })).toBe(false);
    expect(isPublishedOrigin({ origin: { channel: 'sync', x: { protected: true } } })).toBe(false);
    expect(isPublishedOrigin(null)).toBe(false);
  });
});

const LINKEDIN = {
  profile: 'First Name,Last Name,Headline,Summary,Geo Location\nXia,Lin,Product lead,I build collaboration tools.,"Singapore, Singapore"\n',
  positions: 'Company Name,Title,Description,Location,Started On,Finished On\nStarmap,Product Lead,Grew the team from 3 to 12 people,"Singapore, SG",Mar 2021,\nOldCo,Designer,,Shanghai,Jul 2018,Feb 2021\n',
  education: 'School Name,Start Date,End Date,Notes,Degree Name,Activities\nNTU,2016,2018,,MSc,\n',
  skills: 'Name\nProduct design\nUser research\n',
  languages: 'Name,Proficiency\nEnglish,Full professional proficiency\nJapanese,\n',
  honors: 'Title,Description,Issued On\nDesign award,,Jun 2020\nTop 10 of 2019,,2019\n',
  certifications: 'Name,Url,Authority,Started On,Finished On,License Number\nScrum Master,,Scrum Alliance,Jan 2022,,12345\n',
};

describe('LinkedIn 的日期与各表映射（纯函数）', () => {
  it('日期写法', () => {
    expect(ymOfLinkedIn('Mar 2021')).toBe('2021-03');
    expect(ymOfLinkedIn('2018')).toBe('2018');
    expect(ymOfLinkedIn('2021-3-01')).toBe('2021-03');
    expect(ymOfLinkedIn('')).toBeNull();
    expect(ymOfLinkedIn('last spring')).toBeNull();
  });
  it('只出结构化字段，不带描述', () => {
    const r = linkedInResume(LINKEDIN);
    expect(r.profile).toMatchObject({ headline: 'Product lead', location: 'Singapore, Singapore' });
    expect(r.entries.filter((e) => e.section === 'work')).toEqual([
      { section: 'work', fields: { org: 'Starmap', title: 'Product Lead', from: '2021-03', to: null, city: 'Singapore' } },
      { section: 'work', fields: { org: 'OldCo', title: 'Designer', from: '2018-07', to: '2021-02', city: 'Shanghai' } },
    ]);
    expect(JSON.stringify(r.entries)).not.toMatch(/Grew the team|12345/);
    expect(r.entries.find((e) => e.section === 'language' && e.fields.lang === 'English').fields.level).toBe('fluent');
  });
});

describe('从压缩包取 LinkedIn 要读的那几张表（linkedInTextsFromZip）', () => {
  const zipOf = async (files) => { const zip = new JSZip(); for (const [n, c] of Object.entries(files)) zip.file(n, c); return zip.generateAsync({ type: 'nodebuffer' }); };
  it('是导出包：回 { key → CSV }，接着能直出条目', async () => {
    const texts = await linkedInTextsFromZip(await zipOf({ 'Basic_LinkedInDataExport_11-13-2026/Profile.csv': LINKEDIN.profile, 'Basic_LinkedInDataExport_11-13-2026/Positions.csv': LINKEDIN.positions }));
    expect(texts.positions).toContain('Starmap');
    expect(linkedInResume(texts).entries.map((e) => e.fields.org)).toEqual(['Starmap', 'OldCo']);
  });
  it('不是压缩包、空值：null', async () => {
    expect(await linkedInTextsFromZip(Buffer.from('just text'))).toBeNull();
    expect(await linkedInTextsFromZip(null)).toBeNull();
  });
  it('是压缩包但不是 LinkedIn 导出、或压缩包坏了：null', async () => {
    expect(await linkedInTextsFromZip(await zipOf({ 'notes/a.md': '# 笔记\n一些字' }))).toBeNull();
    expect(await linkedInTextsFromZip(Buffer.from('PK\u0003\u0004broken'))).toBeNull();
  });
});

describe('entityUsage', () => {
  const episodes = [
    { id: 'e1', entity_ids: ['chen'], source: 'chat' },
    { id: 'e2', entity_ids: ['chen'], source: 'auto_extract' },
    { id: 'e3', entity_ids: ['chen', 'mom'], source: 'image' },
    { id: 'e4', entity_ids: ['mom'], source: 'import' },
    { id: 'e5', entity_ids: ['chen'], source: 'text' },
  ];
  const conversations = [
    { id: 'c1', title: '周三东京晚饭', updated_at: '2026-11-10T00:00:00Z' },
    { id: 'c2', title: '别的', updated_at: '2026-11-12T00:00:00Z' },
    { id: 'c3', title: '旧标题', record_title: '报价', updated_at: '2026-11-11T00:00:00Z' },
  ];
  const messages = {
    c1: [
      { role: 'user', created_at: '2026-11-10T00:00:00Z', metadata: {} },
      { role: 'assistant', created_at: '2026-11-10T00:00:05Z', metadata: { memory_used: { entities: [{ id: 'chen' }], items: [] } } },
    ],
    c2: [{ role: 'assistant', created_at: '2026-11-12T00:00:00Z', metadata: { memory_used: { entities: [{ id: 'mom' }], items: [{ id: 'e4' }] } } }],
    c3: [{ role: 'assistant', created_at: '2026-11-11T00:00:00Z', metadata: { memory_used: { entities: [], items: [{ id: 'e3' }] } } }],
  };
  const messagesOf = (id) => messages[id] || [];

  it('来自：按五类数', () => {
    const u = entityUsage({ card: { id: 'chen' }, episodes, conversations, messagesOf });
    expect(u.total).toBe(4);
    expect(u.sources).toEqual({ chat: 2, photo: 1, import: 0, voice: 0, manual: 1, other: 0 });
  });
  it('用在了：卡被带进去，或它名下的记忆被带进去；新的在前，记录标题优先', () => {
    const u = entityUsage({ card: { id: 'chen' }, episodes, conversations, messagesOf });
    expect(u.used).toEqual([
      { conversation_id: 'c3', title: '报价', at: '2026-11-11T00:00:00Z' },
      { conversation_id: 'c1', title: '周三东京晚饭', at: '2026-11-10T00:00:05Z' },
    ]);
  });
  it('没有记忆、没被用过：全零、空表', () => {
    const u = entityUsage({ card: { id: 'nobody' }, episodes, conversations, messagesOf });
    expect(u.total).toBe(0);
    expect(u.used).toEqual([]);
  });
});
