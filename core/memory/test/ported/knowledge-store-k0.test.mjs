// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 学习层 K0 · 知识笔记与概念。
 *
 * 守四件事：
 *   ① 掌握度**只升不降**——这条单调性必须从第一天就有，晚一步就意味着存量数据里
 *      已经有降级过的记录，再加约束得先做数据修复；
 *   ② 关系是**类型化**的，自引用与未知关系一律丢（无类型的「相关」等于没说）；
 *   ③ 检索**只回卡片不回正文**，过期条目默认排除（C25 的 staleHitRate 要求为 0）；
 *   ④ `pkm_note` 迁移**幂等且不删原字段**（现有 UI 还在读它）。
 *
 * Run: npx vitest run test/ported/knowledge-store-k0.test.mjs
 *
 */
import '../helpers/ported-host.mjs';
import { describe, it, expect, afterAll } from 'vitest';
import {
  NOTE_TYPES, MASTERY_STATES, CONCEPT_STATES, RELATIONS, MAX_BODY_CHARS,
  createNote, listNotes, getNote, updateNote, archiveNote, restoreNote,
  createConcept, listConcepts, getConcept, updateConcept, archiveConcept,
  searchKnowledge, listEvents, migratePkmNotes, knowledgeUsage,
} from '../../src/memory/knowledge-store.mjs';
import { wipeUserMemory } from '../../src/memory/memory-file.service.mjs';

const users = [];
function user(tag) {
  const id = `k0-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  users.push(id);
  return id;
}
afterAll(() => { for (const u of users) { try { wipeUserMemory(u); } catch { /* best effort */ } } });

describe('K0 · 词表', () => {
  it('七种笔记类型、四级掌握度、三级生长、五种关系，都冻结', () => {
    expect(NOTE_TYPES).toEqual(['concept', 'method', 'fact', 'claim', 'summary', 'person', 'work']);
    expect(MASTERY_STATES).toEqual(['draft', 'review', 'revised', 'mastered']);
    expect(CONCEPT_STATES).toEqual(['seedling', 'budding', 'evergreen']);
    expect(RELATIONS).toEqual(['supports', 'contradicts', 'extends', 'part-of', 'derived-from']);
    for (const v of [NOTE_TYPES, MASTERY_STATES, CONCEPT_STATES, RELATIONS]) expect(Object.isFrozen(v)).toBe(true);
  });

  it('K1 才有的字段现在不造——不留没有消费方的空位', () => {
    const u = user('nofield');
    const n = createNote(u, { title: 'x' });
    // project_id / chapter 属于 LearningProject（K1）。EverOS 的 foresight 就是
    // 「写了没人读、一年后默认关闭」，本文档自己记过这条教训。
    expect(n.project_id).toBeUndefined();
    expect(n.chapter).toBeUndefined();
  });
});

describe('K0 · 笔记生命周期', () => {
  it('新笔记一律 draft，掌握度不能由创建者自称', () => {
    const u = user('create');
    const n = createNote(u, { title: '复利', body: '本金滚利息', type: 'concept', mastery: 'mastered' });
    expect(n.mastery).toBe('draft');
    expect(n.type).toBe('concept');
    expect(n.status).toBe('active');
    expect(n.content_hash).toMatch(/^[0-9a-f]{32}$/);
  });

  it('未知类型回落 summary，不是抛错也不是原样存进去', () => {
    const u = user('badtype');
    expect(createNote(u, { title: 'x', type: 'nonsense' }).type).toBe('summary');
  });

  it('掌握度可以往上走，每一步记一条 mastery_changed 事件', () => {
    const u = user('up');
    const n = createNote(u, { title: 'x' });
    expect(updateNote(u, n.id, { mastery: 'review' }).mastery).toBe('review');
    expect(updateNote(u, n.id, { mastery: 'mastered' }).mastery).toBe('mastered');
    const events = listEvents(u, { entityId: n.id });
    expect(events.filter(e => e.event === 'mastery_changed')).toHaveLength(2);
  });

  it('替他存的正文是谁写的，只有服务端说得了：账上那一条多一格，笔记行不变；字段里自己报的不认', () => {
    const u = user('author');
    const claims = { written_by: 'gedo', writtenBy: 'gedo', actor: 'system' };
    const own = createNote(u, { title: '复利', body: 'a', ...claims });
    updateNote(u, own.id, { body: 'b', ...claims });
    const saved = createNote(u, { title: '退租要点', body: 'a' }, { writtenBy: 'gedo' });
    expect(Object.keys(saved)).toEqual(Object.keys(own));
    expect(listEvents(u, { entityId: saved.id })).toMatchObject([{ event: 'created', actor: 'user', written_by: 'gedo' }]);
    const ledger = listEvents(u, { entityId: own.id });
    expect(ledger.map(e => e.actor)).toEqual(['user', 'user']);
    expect(ledger.some(e => 'written_by' in e)).toBe(false);
  });

  it('掌握度往下走 → 抛错，不静默忽略', () => {
    const u = user('down');
    const n = createNote(u, { title: 'x' });
    updateNote(u, n.id, { mastery: 'revised' });
    expect(() => updateNote(u, n.id, { mastery: 'draft' })).toThrow(/must not go backwards/);
    expect(() => updateNote(u, n.id, { mastery: 'review' })).toThrow(/must not go backwards/);
    // 抛了之后状态没被改坏
    expect(getNote(u, n.id).mastery).toBe('revised');
  });

  it('未知掌握度 → 抛错', () => {
    const u = user('unknown-mastery');
    const n = createNote(u, { title: 'x' });
    expect(() => updateNote(u, n.id, { mastery: 'expert' })).toThrow(/unknown mastery/);
  });

  it('正文改了 content_hash 跟着变（K1 的「改过就重出题」靠它）', () => {
    const u = user('hash');
    const n = createNote(u, { title: 'x', body: '第一版' });
    const after = updateNote(u, n.id, { body: '第二版' });
    expect(after.content_hash).not.toBe(n.content_hash);
    // 改标题不动正文 → hash 不变
    expect(updateNote(u, n.id, { title: 'y' }).content_hash).toBe(after.content_hash);
  });

  it('正文超上限被截断而不是拒收', () => {
    const u = user('long');
    const n = createNote(u, { title: 'x', body: '字'.repeat(MAX_BODY_CHARS + 500) });
    expect(n.body.length).toBe(MAX_BODY_CHARS);
  });

  it('软删只置 archived，正文与事件都留着；可恢复', () => {
    const u = user('archive');
    const n = createNote(u, { title: '要归档的', body: '正文还在' });
    archiveNote(u, n.id);
    expect(getNote(u, n.id).status).toBe('archived');
    expect(getNote(u, n.id).body).toBe('正文还在');
    expect(listNotes(u).map(x => x.id)).not.toContain(n.id);
    restoreNote(u, n.id);
    expect(getNote(u, n.id).status).toBe('active');
    const kinds = listEvents(u, { entityId: n.id }).map(e => e.event);
    expect(kinds).toContain('archived');
    expect(kinds).toContain('restored');
  });
});

describe('K0 · 类型化关系', () => {
  it('保留合法关系，丢掉未知关系与自引用', () => {
    const u = user('rel');
    const a = createNote(u, { title: 'A' });
    const n = createNote(u, {
      title: 'B',
      related: [
        { id: a.id, relation: 'supports' },
        { id: a.id, relation: '相关' },        // 未知关系 → 丢
        { id: a.id, relation: 'supports' },    // 重复 → 去重
      ],
    });
    expect(n.related).toEqual([{ id: a.id, relation: 'supports' }]);
    // 自引用丢
    const withSelf = updateNote(u, n.id, { related: [{ id: n.id, relation: 'extends' }] });
    expect(withSelf.related).toEqual([]);
  });

  it('contradicts 是矛盾检测的抓手，必须存得下', () => {
    const u = user('contra');
    const a = createNote(u, { title: '旧说法' });
    const b = createNote(u, { title: '新说法', related: [{ id: a.id, relation: 'contradicts' }] });
    expect(b.related[0].relation).toBe('contradicts');
  });
});

describe('K0 · 有效期', () => {
  it('非法日期当没给，不猜', () => {
    const u = user('date');
    const n = createNote(u, { title: 'x', valid_until: 'not-a-date' });
    expect(n.valid_until).toBeNull();
  });

  it('过期条目默认不进检索结果（staleHitRate 必须为 0）', () => {
    const u = user('expire');
    createNote(u, { title: '过期的复利笔记', body: '复利', valid_until: '2020-01-01T00:00:00.000Z' });
    createNote(u, { title: '在用的复利笔记', body: '复利' });
    const { cards } = searchKnowledge(u, '复利');
    expect(cards).toHaveLength(1);
    expect(cards[0].title).toBe('在用的复利笔记');
    // 显式要才给
    expect(searchKnowledge(u, '复利', { includeExpired: true }).cards).toHaveLength(2);
  });

  it('只给日期＝账号时区的那一天：起落在当天 00:00:00、止落在当天 23:59:59', () => {
    const u = user('day-write');
    const fields = { title: 'x', valid_from: '2026-12-20', valid_until: '2026-12-23' };
    const at = (timezone) => { const n = createNote(u, fields, { timezone }); return [n.valid_from, n.valid_until]; };
    expect(at('Asia/Singapore')).toEqual(['2026-12-19T16:00:00.000Z', '2026-12-23T15:59:59.000Z']);
    expect(at('America/Los_Angeles')).toEqual(['2026-12-20T08:00:00.000Z', '2026-12-24T07:59:59.000Z']);
    // 账号没设时区或设了认不出的：按 UTC 的那一天
    for (const tz of [undefined, 'Mars/Base']) expect(at(tz)).toEqual(['2026-12-20T00:00:00.000Z', '2026-12-23T23:59:59.000Z']);
  });

  it('改的时候同一条规则；带时刻的原样，认不出的日期当没给', () => {
    const u = user('day-patch');
    const opts = { timezone: 'America/Los_Angeles' };
    const n = createNote(u, { title: 'x' }, opts);
    // 夏令时那一侧
    expect(updateNote(u, n.id, { valid_until: '2027-07-01' }, opts).valid_until).toBe('2027-07-02T06:59:59.000Z');
    expect(updateNote(u, n.id, { title: 'y' }, opts).valid_until).toBe('2027-07-02T06:59:59.000Z');
    expect(updateNote(u, n.id, { valid_until: '2026-12-24T07:59:59.000Z' }, opts).valid_until).toBe('2026-12-24T07:59:59.000Z');
    expect(updateNote(u, n.id, { valid_until: '2026-13-01' }, opts).valid_until).toBeNull();
    expect(updateNote(u, n.id, { valid_until: null }, opts).valid_until).toBeNull();
  });

  // 有效期写 12-23：账号那里 12-23 的最后一刻还搜得到，过了零点搜不到。
  // 早 / 晚两个时刻各是以前出错的地方：新加坡 12-23 早上 8 点、洛杉矶 12-22 下午 4 点起就搜不到了。
  for (const [timezone, wasGoneAt, lastMinute, nextDay] of [
    ['Asia/Singapore', '2026-12-23T00:00:01.000Z', '2026-12-23T15:59:30.000Z', '2026-12-23T16:00:00.000Z'],
    ['America/Los_Angeles', '2026-12-23T00:00:01.000Z', '2026-12-24T07:59:30.000Z', '2026-12-24T08:00:00.000Z'],
  ]) {
    it(`到账号时区的那天结束才过期，新建的与旧数据一样（${timezone}）`, () => {
      const fresh = user('day-new');
      createNote(fresh, { title: '签证', valid_until: '2026-12-23' }, { timezone });
      const legacy = user('day-old');
      // 旧数据：只给日期的存成了 UTC 零点
      expect(createNote(legacy, { title: '签证', valid_until: '2026-12-23T00:00:00.000Z' }, { timezone }).valid_until).toBe('2026-12-23T00:00:00.000Z');
      for (const u of [fresh, legacy]) {
        const found = (iso) => searchKnowledge(u, '签证', { timezone, now: Date.parse(iso) }).total;
        expect(found(wasGoneAt)).toBe(1);
        expect(found(lastMinute)).toBe(1);
        expect(found(nextDay)).toBe(0);
      }
    });
  }
});

describe('K0 · 卡片式检索', () => {
  it('只回卡片，不回正文', () => {
    const u = user('card');
    createNote(u, { title: '复利', body: '这段正文不该出现在卡片里，只该出现在片段里' });
    const { cards } = searchKnowledge(u, '复利');
    expect(cards[0].body).toBeUndefined();
    expect(cards[0].title).toBe('复利');
    expect(cards[0].snippet).toBeTruthy();
    // 正文按需取
    expect(getNote(u, cards[0].id).body).toContain('不该出现在卡片里');
  });

  it('标题命中排在正文命中之前，且带排名解释', () => {
    const u = user('rank');
    createNote(u, { title: '别的笔记', body: '里面提到复利这个词' });
    createNote(u, { title: '复利', body: '标题就是它' });
    const { cards } = searchKnowledge(u, '复利');
    expect(cards[0].title).toBe('复利');
    expect(cards[0].match).toBe('title');
    expect(cards[1].match).toBe('body');
    expect(cards[0].score).toBeGreaterThan(cards[1].score);
  });

  it('概念的别名也能命中', () => {
    const u = user('alias');
    createConcept(u, { title: '复利', aliases: ['compound interest'], definition: '本金滚利息' });
    const { cards } = searchKnowledge(u, 'compound');
    expect(cards).toHaveLength(1);
    expect(cards[0].kind).toBe('concept');
  });

  it('笔记与概念在同一个结果集里，各带各的状态字段', () => {
    const u = user('mixed');
    createNote(u, { title: '复利笔记', body: '复利' });
    createConcept(u, { title: '复利概念', definition: '复利' });
    const { cards, total } = searchKnowledge(u, '复利');
    expect(total).toBe(2);
    expect(cards.find(c => c.kind === 'note').mastery).toBe('draft');
    expect(cards.find(c => c.kind === 'concept').status_growth).toBe('seedling');
  });

  it('空查询返回全部卡片（用作列表）', () => {
    const u = user('empty-q');
    createNote(u, { title: 'A' });
    createNote(u, { title: 'B' });
    expect(searchKnowledge(u, '').total).toBe(2);
  });
});

describe('K0 · 概念', () => {
  it('新概念一律 seedling；生长状态可显式改', () => {
    const u = user('concept');
    const c = createConcept(u, { title: '复利', status_growth: 'evergreen' });
    expect(c.status_growth).toBe('seedling');
    expect(updateConcept(u, c.id, { status_growth: 'budding' }).status_growth).toBe('budding');
  });

  it('概念可归档，归档后不在列表里', () => {
    const u = user('concept-archive');
    const c = createConcept(u, { title: 'x' });
    archiveConcept(u, c.id);
    expect(listConcepts(u)).toHaveLength(0);
    expect(getConcept(u, c.id).status).toBe('archived');
  });
});

describe('K0 · 事件流', () => {
  it('append-only：每次写入追加一条，最新在前', () => {
    const u = user('events');
    const n = createNote(u, { title: 'x' });
    updateNote(u, n.id, { title: 'y' });
    const events = listEvents(u, { entityId: n.id });
    expect(events.map(e => e.event)).toEqual(['updated', 'created']);
    expect(events[0].before.title).toBe('x');
    expect(events[0].after.title).toBe('y');
  });

  it('事件只存投影，不抄正文——否则事件流随编辑次数线性膨胀', () => {
    const u = user('projection');
    const n = createNote(u, { title: 'x', body: '一段很长的正文'.repeat(50) });
    const [ev] = listEvents(u, { entityId: n.id });
    expect(JSON.stringify(ev)).not.toContain('一段很长的正文');
  });
});

describe('K0 · pkm_note 迁移', () => {
  /** 最小 source store 替身：迁移函数按依赖注入设计，正是为了能这样单测。 */
  function fakeSourceStore(rows) {
    const byId = new Map(rows.map(r => [r.id, { ...r }]));
    return {
      listSources: () => [...byId.values()],
      getSource: (_u, id) => byId.get(id) || null,
      updateSource: (_u, id, patch) => { Object.assign(byId.get(id), patch); return byId.get(id); },
      _rows: byId,
    };
  }

  it('把 pkm_note 升为实体，回链来源，且不删原字段', () => {
    const u = user('migrate');
    const ss = fakeSourceStore([
      { id: 's1', title: '《穷查理宝典》', pkm_note: '多元思维模型', dimensions: ['growth'] },
      { id: 's2', title: '没有笔记的资料' },
    ]);
    const out = migratePkmNotes(u, ss);
    expect(out.migrated).toBe(1);
    const note = getNote(u, out.noteIds[0]);
    expect(note.body).toBe('多元思维模型');
    expect(note.title).toBe('《穷查理宝典》');
    expect(note.source_refs).toEqual(['s1']);
    expect(note.dimension).toBe('growth');
    // 原字段还在——现有 UI 仍在读它，删掉等于当场砸掉一个在用的界面。
    expect(ss._rows.get('s1').pkm_note).toBe('多元思维模型');
    expect(ss._rows.get('s1').pkm_note_note_id).toBe(note.id);
  });

  it('幂等：重复跑不会造第二条', () => {
    const u = user('idempotent');
    const ss = fakeSourceStore([{ id: 's1', title: 'A', pkm_note: '笔记' }]);
    expect(migratePkmNotes(u, ss).migrated).toBe(1);
    const second = migratePkmNotes(u, ss);
    expect(second.migrated).toBe(0);
    expect(second.skipped).toBe(1);
    expect(listNotes(u)).toHaveLength(1);
  });

  it('迁移事件标 migrated + system，与用户手写区分得开', () => {
    const u = user('migrate-event');
    const ss = fakeSourceStore([{ id: 's1', title: 'A', pkm_note: '笔记' }]);
    const out = migratePkmNotes(u, ss);
    const [ev] = listEvents(u, { entityId: out.noteIds[0] });
    expect(ev.event).toBe('migrated');
    expect(ev.actor).toBe('system');
  });

  it('来源列表取不到时返回零，不抛', () => {
    const u = user('migrate-fail');
    const out = migratePkmNotes(u, { listSources: () => { throw new Error('boom'); } });
    expect(out).toEqual({ migrated: 0, skipped: 0, noteIds: [] });
  });
});

describe('K0 · 统计', () => {
  it('按掌握度分组，归档的不计入', () => {
    const u = user('usage');
    const a = createNote(u, { title: 'A' });
    createNote(u, { title: 'B' });
    updateNote(u, a.id, { mastery: 'review' });
    const gone = createNote(u, { title: 'C' });
    archiveNote(u, gone.id);
    createConcept(u, { title: '概念' });
    const usage = knowledgeUsage(u);
    expect(usage.notes).toBe(2);
    expect(usage.concepts).toBe(1);
    expect(usage.by_mastery).toEqual({ draft: 1, review: 1, revised: 0, mastered: 0 });
  });
});

describe('K0 · 隔离与清除', () => {
  it('数据落在 memories/{user}/knowledge/ 下——账号硬删/GMP 导出天然覆盖', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { dataPath } = await import('../../src/lib/data-dir.mjs');
    const u = user('layout');
    createNote(u, { title: 'x' });
    const dir = path.join(dataPath('memories'), u, 'knowledge');
    expect(fs.existsSync(path.join(dir, 'notes.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'events.jsonl'))).toBe(true);
    wipeUserMemory(u);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('用户之间互不可见', () => {
    const a = user('iso-a');
    const b = user('iso-b');
    createNote(a, { title: 'A 的笔记' });
    expect(listNotes(b)).toHaveLength(0);
    expect(searchKnowledge(b, 'A').total).toBe(0);
  });
});
