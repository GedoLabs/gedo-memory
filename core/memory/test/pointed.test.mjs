// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 用户这一句指着的一份资料、一条笔记、一条记忆，给得了智伴什么（../ops/pointed.mjs，真引擎）。
 *   ① 资料：是本人的才给；短的整份给，长的挑得出段落、写得出第几页、不超预算；没归主题的也行；敏感的、编程会话、没读出来的不带正文；
 *   ② 笔记：过了有效期的照样给，删掉的没有；是他自己写的还是智伴从资料里归纳的，分得开；
 *   ③ 记忆：旧的一版换成现在在用的；忘掉的、不让提起的、平行人生和世界里的，和「没有这一条」分不出来。
 */
import { describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 这份不测向量：钉成没配置，别去连本机的 Ollama
process.env.EMBEDDING_PROVIDER = 'openai-compatible';
delete process.env.EMBEDDING_API_KEY;

const { ported } = await import('./helpers/ported-host.mjs');
const { createApi } = await import('../api.mjs');
const SourceStore = await import('../src/memory/source-store.mjs');
const { chunkDocument } = await import('../src/memory/chunking.mjs');
const { createNote, updateNote, archiveNote, migrateMindmaps, migratePkmNotes } = await import('../src/memory/knowledge-store.mjs');
const { dataPath } = await import('../src/lib/data-dir.mjs');
const { addEpisode, setEpisodeFlag, deleteEpisode } = await import('../src/memory/memory-file.service.mjs');
const { applySupersede } = await import('../src/memory/supersede.mjs');

const api = createApi(ported.host);
const newUser = () => `pointed-${randomUUID().slice(0, 8)}`;
const read = (userId, type, id, opts) => api['pointed.read'](userId, { type, id }, opts);

function source(userId, text, fields = {}, { status = 'done' } = {}) {
  const meta = SourceStore.createSource(userId, { type: 'file', title: '滨江路租房合同', origin: { channel: 'manual', filename: 'lease.pdf' }, ...fields });
  if (text) {
    SourceStore.saveText(userId, meta.id, text);
    SourceStore.saveChunks(userId, meta.id, chunkDocument(text));
  }
  SourceStore.updateSource(userId, meta.id, { status, ...(fields.privacy_level ? { privacy_level: fields.privacy_level } : {}), ...('ai_processing_allowed' in fields ? { ai_processing_allowed: fields.ai_processing_allowed } : {}) });
  return meta.id;
}
const total = (got) => got.parts.reduce((n, p) => n + p.text.length, 0);

/** 一份很长的合同：每页一段套话，第 37 页写着押金怎么退。 */
const filler = (n) => `第 ${n} 条 双方确认本合同各项内容均已知悉，合同一式两份，双方各执一份，具有同等效力。${'本条未尽事宜由双方另行协商解决，协商不成的按照合同约定的方式处理。'.repeat(60)}`;
const DEPOSIT = '押金：乙方退租并结清水电费以后，甲方在七日内把押金四千元整原路退回；逾期每天按百分之五计。';
const longLease = Array.from({ length: 90 }, (_, i) => `=== page ${i + 1} ===\n\n${i === 36 ? `${DEPOSIT}\n\n${filler(i + 1)}` : filler(i + 1)}`).join('\n\n');

describe('一份资料', () => {
  it('短的整份给，名字用库里的；没归主题的也行', async () => {
    const u = newUser();
    const id = source(u, '房租每月 4,000 元，押一付三。');
    expect(await read(u, 'source', id, { q: '房租多少' })).toEqual({
      type: 'source', id, title: '滨江路租房合同', kind: 'file', collection_id: null, no_text: null,
      chars: 18, pages: null, whole: true, parts: [{ where: null, text: '房租每月 4,000 元，押一付三。' }],
    });
  });

  it('二十万字的：开头一段，加上对得上这句话的，写明第几页，一共不超过 6,000 字', async () => {
    const u = newUser();
    const id = source(u, longLease);
    expect(longLease.length).toBeGreaterThan(170_000);
    const got = await read(u, 'source', id, { q: '这份合同里押金怎么退？' });
    expect(got).toMatchObject({ whole: false, chars: longLease.length, pages: { kind: 'page', n: 90 }, no_text: null });
    expect(got.parts[0]).toMatchObject({ where: 'start' });
    expect(got.parts[0].text).toBe(longLease.slice(0, 800));
    const hit = got.parts.find((p) => p.text.includes(DEPOSIT));
    expect(hit.where).toMatch(/^pp?\. 3[67]/);
    expect(total(got)).toBeLessThanOrEqual(6000);
    expect(got.parts.length).toBeLessThanOrEqual(6);
    // 按在文中的先后排
    const at = got.parts.slice(1).map((p) => Number(/\d+/.exec(p.where)[0]));
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it('一段都对不上的（「这份讲了什么」），从开头往下给满', async () => {
    const u = newUser();
    const id = source(u, longLease);
    const got = await read(u, 'source', id, { q: 'zzz' });
    expect(got.parts).toEqual([{ where: 'start', text: longLease.slice(0, 6000) }]);
    expect((await read(u, 'source', id, {})).parts).toEqual(got.parts);
  });

  it('一次带好几份，每份给得少一些；开头和第一块不重着给', async () => {
    const u = newUser();
    const text = `${'开场白。'.repeat(100)}\n\n${'押金的规矩写在这里。'.repeat(20)}\n\n${'别的。'.repeat(3000)}`;
    const id = source(u, text);
    const got = await read(u, 'source', id, { q: '押金的规矩', max: 2400 });
    expect(total(got)).toBeLessThanOrEqual(2400);
    expect(got.parts.map((p) => p.text).join('\n').split('开场白。'.repeat(100)).length).toBe(2);
  });

  it('半个表情不留在末尾', async () => {
    const u = newUser();
    const id = source(u, `${'字'.repeat(5999)}😀${'后'.repeat(100)}`);
    expect((await read(u, 'source', id, {})).parts[0].text).toBe('字'.repeat(5999));
  });

  it('不带正文的几种，各说各的原因', async () => {
    const u = newUser();
    const why = async (text, fields, opts) => {
      const got = await read(u, 'source', source(u, text, fields, opts), { q: '押金' });
      expect(got.parts).toEqual([]);
      expect(JSON.stringify(got)).not.toContain('押金四千');
      return got.no_text;
    };
    expect(await why('押金四千', { privacy_level: 'sensitive' })).toBe('sensitive');
    expect(await why('押金四千', { ai_processing_allowed: false })).toBe('off');
    expect(await why('押金四千', { type: 'chat_export', platform: 'claude_code' })).toBe('coding');
    expect(await why('', {}, { status: 'parsing' })).toBe('unread');
    expect(await why('', {}, { status: 'failed' })).toBe('failed');
    // 敏感、但用户放行了的，照给
    const ok = await read(u, 'source', source(u, '押金四千', { privacy_level: 'sensitive', ai_processing_allowed: true }), {});
    expect(ok).toMatchObject({ no_text: null, parts: [{ text: '押金四千' }] });
  });

  it('别人的、删掉的、没有的、乱写的编号，回的一样', async () => {
    const [u, other] = [newUser(), newUser()];
    const theirs = source(other, '别人的合同');
    const gone = source(u, '删掉的合同');
    SourceStore.deleteSource(u, gone);
    for (const id of [theirs, gone, 'src_nope', `../../${other}/sources/${theirs}`, '', null, 42]) expect(await read(u, 'source', id, {}), String(id)).toBeNull();
    expect(await read(u, 'goal', gone, {})).toBeNull();
  });
});

describe('一条笔记', () => {
  it('标题、类型、正文；长的写明后面还有；过了有效期的照样给', async () => {
    const u = newUser();
    const n = createNote(u, { title: '微服务拆分', body: '先按业务边界拆。', type: 'method' });
    expect(await read(u, 'note', n.id)).toEqual({ type: 'note', id: n.id, title: '微服务拆分', kind: 'method', written_by: 'user', text: '先按业务边界拆。', chars: 8, expired: false });
    const old = createNote(u, { title: '汇率', body: '7.1', valid_until: '2020-01-01' });
    expect(await read(u, 'note', old.id)).toMatchObject({ text: '7.1', expired: true });
    const long = createNote(u, { title: '长', body: '字'.repeat(6200) });
    const got = await read(u, 'note', long.id);
    expect([got.text.length, got.chars]).toEqual([4000, 6200]);
  });

  it('谁写的：智伴从资料里归纳的、从旧综述搬来的是 gedo，后来他改过正文也还是；他自己写的、从资料上搬来的手写提炼、账上查不到的，算他的', async () => {
    const u = newUser();
    const by = async (id) => (await read(u, 'note', id)).written_by;
    const own = createNote(u, { title: '复利', body: '本金连着利息一起滚' });
    const digest = createNote(u, { title: 'AI 综述', body: '你的资料多半在讲租房。' }, { actor: 'system' });
    for (let i = 0; i < 205; i += 1) updateNote(u, digest.id, { body: `我自己改写的第 ${i} 版` });
    const [moved] = migrateMindmaps(u, { list: () => [{ id: 'mm_1', title: '旧综述', content: '讲了三件事' }] }).noteIds;
    const row = { id: 'src_1', title: '穷查理宝典', pkm_note: '多元思维模型' };
    const [byHand] = migratePkmNotes(u, { listSources: () => [row], getSource: () => row, updateSource: (_u, _id, patch) => Object.assign(row, patch) }).noteIds;
    expect([await by(own.id), await by(digest.id), await by(moved), await by(byHand)]).toEqual(['user', 'gedo', 'gedo', 'user']);
    expect((await read(u, 'note', digest.id)).text).toBe('我自己改写的第 204 版');
    fs.rmSync(path.join(dataPath('memories'), u, 'knowledge', 'events.jsonl'));
    expect([await by(own.id), await by(digest.id)]).toEqual(['user', 'user']);
  });

  it('智伴在对话里替他存的：那一轮读过外面的内容，新建的、改了正文的是 gedo，后来他自己重写也还是；只改标题的、正文没变的，还是他的', async () => {
    const u = newUser();
    const by = async (id) => (await read(u, 'note', id)).written_by;
    const saved = createNote(u, { title: '退租要点', body: '押金四千，七日内退' }, { writtenBy: 'gedo' });
    const own = createNote(u, { title: '复利', body: '本金连着利息一起滚' });
    updateNote(u, own.id, { title: '复利是什么', type: 'concept' }, { writtenBy: 'gedo' });
    updateNote(u, own.id, { body: '本金连着利息一起滚' }, { writtenBy: 'gedo' });
    expect([await by(saved.id), await by(own.id)]).toEqual(['gedo', 'user']);
    updateNote(u, own.id, { body: '文章里说，年化按百分之七算' }, { writtenBy: 'gedo' });
    for (const id of [saved.id, own.id]) updateNote(u, id, { body: '我自己重写的' });
    expect([await by(saved.id), await by(own.id)]).toEqual(['gedo', 'gedo']);
  });

  it('删掉的、别人的，没有', async () => {
    const [u, other] = [newUser(), newUser()];
    const mine = createNote(u, { title: 'a', body: 'b' });
    archiveNote(u, mine.id);
    const theirs = createNote(other, { title: 'a', body: 'b' });
    for (const id of [mine.id, theirs.id, 'kn_nope']) expect(await read(u, 'note', id), id).toBeNull();
  });
});

describe('一条记忆', () => {
  const add = (u, contentRaw, more = {}) => addEpisode(u, { type: 'key_event', contentRaw, ...more });

  it('哪天的、正文、归哪几面；说不准日子的不编', async () => {
    const u = newUser();
    const ep = add(u, '一口气跑完 10 公里', { eventTime: { value: '2026-12-21', precision: 'day' }, dimensions: ['health'] });
    expect(await read(u, 'memory', ep.id)).toEqual({
      type: 'memory', id: ep.id, date: '2026-12-21', said: null, noted: false, today: new Date().toISOString().slice(0, 10), text: '一口气跑完 10 公里', chars: 11, dimensions: ['health'], expired: false,
    });
    const vague = add(u, '在成都读书', { eventTime: { label: '大学时期' } });
    expect(await read(u, 'memory', vague.id)).toMatchObject({ date: null, said: '大学时期', noted: false });
    // 没写日子的：算记下的那天，说明白是「记下」
    const noted = add(u, '喜欢爵士乐');
    expect(await read(u, 'memory', noted.id)).toMatchObject({ date: noted.created_at.slice(0, 10), noted: true });
  });

  it('今天是账号时区的今天：元旦前后几个小时，上海已经是新的一年，洛杉矶还没到', async () => {
    const [sh, la] = [newUser(), newUser()];
    ported.seed.setSettings(sh, { timezone: 'Asia/Shanghai' });
    ported.seed.setSettings(la, { timezone: 'America/Los_Angeles' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T20:00:00Z'));
      expect(await read(sh, 'memory', add(sh, '新年第一件事').id)).toMatchObject({ date: '2027-01-01', today: '2027-01-01' });
      vi.setSystemTime(new Date('2027-01-01T03:00:00Z'));
      expect(await read(la, 'memory', add(la, '跨年那天晚上').id)).toMatchObject({ date: '2026-12-31', today: '2026-12-31' });
    } finally { vi.useRealTimers(); }
  });

  it('指着旧的一版，换成现在在用的那一版', async () => {
    const u = newUser();
    const v1 = add(u, '住在杭州');
    const v2 = add(u, '搬到上海');
    const v3 = add(u, '搬到新加坡');
    applySupersede(u, { newEpisodeId: v2.id, targetIds: [v1.id] });
    applySupersede(u, { newEpisodeId: v3.id, targetIds: [v2.id] });
    expect(await read(u, 'memory', v1.id)).toMatchObject({ id: v3.id, text: '搬到新加坡' });
    // 现在这一版不让提起：旧的那版也不给
    setEpisodeFlag(u, v3.id, { ai_excluded: true }, { actor: 'user' });
    expect(await read(u, 'memory', v1.id)).toBeNull();
  });

  it('不让 AI 提起的、忘掉的、平行人生和世界里的、别人的，回的一样，一个字都不带', async () => {
    const [u, other] = [newUser(), newUser()];
    const hidden = add(u, '不想再提的事');
    setEpisodeFlag(u, hidden.id, { ai_excluded: true }, { actor: 'user' });
    const forgotten = add(u, '忘掉的事');
    await deleteEpisode(u, forgotten.id);
    const sims = [add(u, '搬去里斯本的那条路', { tags: ['parallel_life'] }), add(u, '带回来的洞察', { tags: ['parallel_world'] }), add(u, '推演里的事', { annotations: { nature: 'sim' } })];
    for (const id of [hidden.id, forgotten.id, ...sims.map((s) => s.id), add(other, '别人的事').id, 'ep_nope']) expect(await read(u, 'memory', id), id).toBeNull();
  });
});
